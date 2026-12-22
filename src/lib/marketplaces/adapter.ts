import { createIfoodAdapter } from "./ifood";
import type { Channel, OutboxAction, PlatformOrder } from "./types";

export type PlatformEventKind =
  | "placed"
  | "confirmed"
  | "preparing"
  | "ready"
  | "dispatched"
  | "concluded"
  | "cancelled"
  | "cancel_requested"
  | "cancel_request_closed"
  | "cancel_request_settled"
  // iFood DELIVERY_DROP_CODE_REQUESTED: the order is concluded only with the customer's code.
  | "delivery_code_requested"
  | "other";

/** A customer's cancellation request the restaurant answers (iFood: a HANDSHAKE_DISPUTE). */
export type PlatformDispute = { id: string; expiresAt: string | null; acceptReason: string | null };

export type PlatformEvent = {
  id: string;
  storeId: string;
  externalOrderId: string;
  kind: PlatformEventKind;
  reason: string | null;
  at: string;
  dispute?: PlatformDispute | null;
};

export interface MarketplaceAdapter {
  channel: Channel;
  fetchOrder(externalId: string): Promise<PlatformOrder>;
  pollEvents(storeIds: string[]): Promise<PlatformEvent[]>;
  ackEvents(ids: string[]): Promise<void>;
  send(action: OutboxAction, externalId: string, payload?: unknown): Promise<void>;
  cancellationReasons(externalId: string): Promise<{ code: string; label: string }[]>;
  requestCancel(externalId: string, code: string, reason: string): Promise<void>;
  answerCancelRequest(externalId: string, accept: boolean, dispute: { id: string; acceptReason: string | null }): Promise<void>;
  checkStoreAccess(storeId: string): Promise<boolean>;
  /**
   * The customer's delivery code for an order of the restaurant's own delivery: true when the
   * platform accepted it (the platform then concludes the order), false when it is wrong.
   */
  verifyDeliveryCode(externalId: string, code: string): Promise<boolean>;
  parseWebhook(body: unknown): PlatformEvent[];
}

export function marketplaceError(code: "MARKETPLACE_REJECTED" | "MARKETPLACE_UNAVAILABLE", platformMessage?: string) {
  const e = new Error(code) as Error & { code: string; platformMessage?: string };
  e.code = code;
  if (platformMessage) e.platformMessage = platformMessage;
  return e;
}

/**
 * Whose platform calls an adapter makes: a restaurant, or the restaurant linked to a store. An iFood
 * restaurant that connected its store itself (Conectar iFood) calls with its own authorization;
 * without a scope, or for a restaurant that did not connect, the app's token is used.
 */
export type AdapterScope = { restaurantId?: string | null; storeId?: string | null };

export const RECONNECT_MESSAGE =
  "A autorização do iFood expirou ou foi revogada. Conecte o iFood de novo em Configurações.";

/**
 * The restaurant's own iFood authorization is gone (revoked by the owner or lapsed): its calls
 * wait, like an outage, until the owner connects again. Other restaurants are not affected.
 */
export function reconnectError() {
  const e = marketplaceError("MARKETPLACE_UNAVAILABLE", RECONNECT_MESSAGE) as ReturnType<typeof marketplaceError> & {
    reconnect: boolean;
  };
  e.reconnect = true;
  return e;
}

export const needsReconnect = (error: unknown) => (error as { reconnect?: unknown } | null)?.reconnect === true;

function unavailableAdapter(channel: Channel): MarketplaceAdapter {
  const fail = (): never => {
    throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  };
  const failAsync = async (): Promise<never> => fail();
  return {
    channel,
    fetchOrder: failAsync,
    pollEvents: failAsync,
    ackEvents: failAsync,
    send: failAsync,
    verifyDeliveryCode: failAsync,
    cancellationReasons: failAsync,
    requestCancel: failAsync,
    answerCancelRequest: failAsync,
    checkStoreAccess: failAsync,
    parseWebhook: fail,
  };
}

let ifood: MarketplaceAdapter | null = null;
let food99: MarketplaceAdapter | null = null;

export function getAdapter(channel: Channel): MarketplaceAdapter {
  if (channel === "ifood") {
    ifood ??= createIfoodAdapter({
      fetch: (url, init) => fetch(url, init),
      env: process.env as Record<string, string | undefined>,
      now: () => Date.now(),
    });
    return ifood;
  }
  // 99Food arrives in Task 11.
  food99 ??= unavailableAdapter("99food");
  return food99;
}
