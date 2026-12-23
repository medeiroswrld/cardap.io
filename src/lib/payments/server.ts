import "server-only";
import { after } from "next/server";
import { errorCode, type ErrorCode } from "@/lib/observability/core";
import { logger } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { restartPayment, sweepPayments, syncOrder, type SyncResult } from "./engine";
import { createPaymentStore } from "./store";
import type { OnlineMethod, PaymentDeps } from "./types";

/** Service-role dependencies of the payments made on the menu. Throws when Supabase is not configured. */
export function paymentDeps(): PaymentDeps {
  return {
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    env: process.env as Record<string, string | undefined>,
    now: () => Date.now(),
    store: createPaymentStore(serviceClient()),
  };
}

// By code only: no amount, account, token or answer of the provider.
const warn = (code: ErrorCode) => logger.warn("dependency.failed", { operation: "payments.sync", errorCode: code });

async function quietly(work: (deps: PaymentDeps) => Promise<SyncResult>): Promise<SyncResult> {
  try {
    const result = await work(paymentDeps());
    if (result === "unavailable") warn("PAYMENT_UNAVAILABLE");
    return result;
  } catch (error) {
    warn(errorCode(error));
    return "unavailable";
  }
}

/**
 * Takes one order's payment a step further (engine.ts). Never throws: whatever fails is stored with the
 * order and tried again by the customer's screen, the board and the one-minute routine.
 */
export const syncPayment = (orderId: string, minAgeSeconds: number): Promise<SyncResult> =>
  quietly((deps) => syncOrder(orderId, minAgeSeconds, deps));

/** Another card, or Pix, in place of a card payment that did not go through (engine.ts). Never throws. */
export const restartCharge = (orderId: string, method: OnlineMethod): Promise<SyncResult> =>
  quietly((deps) => restartPayment(orderId, method, deps));

// The customer's next screen shows the QR or the card's page, so a new charge gets a moment before the answer. Slower than
// that, the screen asks again.
const CREATE_WAIT_MS = 4_000;

/** Creates a new order's charge. Never throws and never holds the order for longer than CREATE_WAIT_MS. */
export async function startCharge(orderId: string): Promise<void> {
  const work = syncPayment(orderId, 0);
  after(() => work);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, CREATE_WAIT_MS)))]);
  clearTimeout(timer);
}

/** Every open payment of a restaurant (its open board), or of all of them (the one-minute routine). Never throws. */
export async function sweepOpenPix(input: { restaurantId?: string; minAgeSeconds: number; budgetMs: number }): Promise<void> {
  try {
    const { failed } = await sweepPayments(input, paymentDeps());
    if (failed > 0) warn("PAYMENT_UNAVAILABLE");
  } catch (error) {
    warn(errorCode(error));
  }
}
