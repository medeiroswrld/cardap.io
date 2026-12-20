import { createHash, timingSafeEqual } from "node:crypto";
import type { MarketplaceAdapter } from "./adapter";
import { processEvent, processingOrder, storeWebhookEvents, type MarketplaceDb, type ReconcileAllResult } from "./process";
import { verifySignature } from "./signature";
import type { Channel } from "./types";

/**
 * Request handlers of the webhook and cron routes, free of Next.js so they run under node --test.
 * Never log or echo the body, the headers or a secret from here.
 */

export type HandlerResult = {
  status: number;
  body: Record<string, unknown>;
  /** Work to run after the response is sent (Next.js `after`); never throws. */
  after?: () => Promise<void>;
};

export type WebhookDeps = {
  db: MarketplaceDb;
  adapterFor: (channel: Channel) => MarketplaceAdapter;
  /** Signing secret of the channel (iFood: IFOOD_CLIENT_SECRET); undefined when not configured. */
  secretFor: (channel: Channel) => string | undefined;
  now?: () => Date;
};

// iFood signs the raw body with the app's client secret in this header. The 99Food header is a
// placeholder until its partner docs are available (Task 11).
const SIGNATURE_HEADER: Record<Channel, string> = { ifood: "x-ifood-signature", "99food": "x-99food-signature" };
const PROCESS_BUDGET_MS = 20_000;
export const MAX_WEBHOOK_BYTES = 256 * 1024;

/** True when the declared Content-Length is over the webhook limit (checked before reading the body). */
export function bodyTooLarge(headers: { get(name: string): string | null }): boolean {
  const declared = Number(headers.get("content-length"));
  return Number.isFinite(declared) && declared > MAX_WEBHOOK_BYTES;
}

/**
 * The platform's own refusal text, for the board to show next to the generic message. Only the
 * text the adapter kept (already scrubbed of credentials), trimmed to one line of at most 300 chars.
 */
export function platformMessageOf(error: unknown): string | undefined {
  const e = error as { code?: unknown; platformMessage?: unknown } | null;
  if (!e || e.code !== "MARKETPLACE_REJECTED" || typeof e.platformMessage !== "string") return undefined;
  const text = e.platformMessage.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300).trim();
  return text || undefined;
}

export function isChannel(value: string): value is Channel {
  return value === "ifood" || value === "99food";
}

/**
 * Verifies the signature on the exact raw body, stores the events once each and answers 200;
 * the new events are processed after the response within a 20 s budget. Whatever is not
 * processed (budget, platform or database failure) stays pending for the reconcile.
 * A failure to store throws, so the route answers 5xx and the platform delivers again.
 */
export async function handleWebhook(
  channel: string,
  rawBody: string,
  headers: { get(name: string): string | null },
  deps: WebhookDeps,
): Promise<HandlerResult> {
  if (!isChannel(channel)) return { status: 404, body: { error: "NOT_FOUND" } };
  // The header may be missing or wrong (chunked bodies), so the read body is checked as well.
  if (bodyTooLarge(headers) || Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BYTES) {
    return { status: 413, body: { error: "PAYLOAD_TOO_LARGE" } };
  }
  const secret = deps.secretFor(channel) ?? "";
  if (!verifySignature(rawBody, headers.get(SIGNATURE_HEADER[channel]), secret, channel)) {
    return { status: 401, body: { error: "UNAUTHORIZED" } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "INVALID_INPUT" } };
  }
  const adapter = deps.adapterFor(channel);
  const events = adapter.parseWebhook(parsed);
  const fresh = await storeWebhookEvents(channel, events, deps);
  const clock = deps.now ?? (() => new Date());
  return {
    status: 200,
    body: { received: events.length, stored: fresh.length },
    after: fresh.length === 0 ? undefined : async () => {
      const deadline = clock().getTime() + PROCESS_BUDGET_MS;
      for (const event of processingOrder(fresh)) {
        if (clock().getTime() >= deadline) break;
        try {
          await processEvent(event, { db: deps.db, adapter });
        } catch {
          // Stays unprocessed in marketplace_events; the reconcile retries it.
        }
      }
    },
  };
}

export type ReconcileDeps = {
  /** CRON_SECRET; undefined when not configured (then every call is refused). */
  secret: string | undefined;
  run: () => Promise<ReconcileAllResult>;
  purge: () => Promise<number>;
};

const digest = (value: string) => createHash("sha256").update(value).digest();

/** Same Bearer CRON_SECRET check as /api/cron/purge-courier-locations, in constant time. */
export function cronAuthorized(authHeader: string | null, secret: string | undefined): boolean {
  if (!secret) return false;
  return timingSafeEqual(digest(authHeader ?? ""), digest(`Bearer ${secret}`));
}

/** Cron entry: auto-accept, outbound queue and reconciles, then the 7-day purge of raw events. */
export async function handleReconcile(authHeader: string | null, deps: ReconcileDeps): Promise<HandlerResult> {
  if (!cronAuthorized(authHeader, deps.secret)) return { status: 401, body: { error: "UNAUTHORIZED" } };
  const out = await deps.run();
  const purged = await deps.purge();
  return {
    status: 200,
    body: {
      autoAccepted: out.autoAccepted,
      sent: out.outbox.sent,
      failed: out.outbox.failed,
      reconciled: out.reconciled,
      purged,
      // Only the count: error texts may carry platform messages.
      errors: out.errors.length,
    },
  };
}
