import { createHash, timingSafeEqual } from "node:crypto";
import type { AdapterScope, MarketplaceAdapter } from "./adapter";
import {
  drainOutbox,
  processEvent,
  processingOrder,
  storeWebhookEvents,
  type MarketplaceDb,
  type PollResult,
  type ProcessResult,
  type ReconcileAllResult,
} from "./process";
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
  /** Without a scope: the app's adapter (parsing). With a store: that store's restaurant's adapter. */
  adapterFor: (channel: Channel, scope?: AdapterScope) => MarketplaceAdapter;
  /**
   * Signing secret(s) of the channel (any one may match); undefined when not configured. iFood
   * signs with the app's IFOOD_CLIENT_SECRET. The Conectar iFood app (distributed) has no webhook:
   * iFood offers it to centralized apps only, so its events come by polling (pollConnected).
   */
  secretFor: (channel: Channel) => string | undefined | (string | undefined)[];
  now?: () => Date;
  /** Waits between fetch retries of a new order (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
};

// iFood signs the raw body with the app's client secret in this header. The 99Food header is a
// placeholder until its partner docs are available (Task 11).
const SIGNATURE_HEADER: Record<Channel, string> = { ifood: "x-ifood-signature", "99food": "x-99food-signature" };
const PROCESS_BUDGET_MS = 20_000;
// A new order the platform does not hand over yet (fetch unavailable) is fetched again after
// these waits, while the 20 s budget lasts; then it stays pending for the cron (every minute).
export const PLACED_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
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
 * Verifies the signature on the exact raw body, stores the events once each and answers 202;
 * the new events are processed after the response within a 20 s budget. A 'placed' event whose
 * order cannot be fetched yet is retried after 2, 5 and 10 s while the budget lasts; a created
 * order has its queued platform call (confirm, with auto-accept on) sent right away; the events
 * settled here are then acknowledged to the platform. Whatever is not processed (budget, platform
 * or database failure) stays pending for the reconcile.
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
  const secrets = [deps.secretFor(channel)].flat().filter((s): s is string => typeof s === "string" && s.length > 0);
  const signature = headers.get(SIGNATURE_HEADER[channel]);
  if (!secrets.some((secret) => verifySignature(rawBody, signature, secret, channel))) {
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
  // iFood wants 202 for every accepted delivery, KEEPALIVE included: any other code marks the
  // stores offline (Events > Presença).
  return {
    status: 202,
    body: { received: events.length, stored: fresh.length },
    after: fresh.length === 0 ? undefined : async () => {
      const deadline = clock().getTime() + PROCESS_BUDGET_MS;
      const sleep = deps.sleep ?? wait;
      const created: string[] = [];
      // Each store's events go through its restaurant's adapter (its own iFood authorization when
      // it connected), one adapter per store for the whole delivery; acknowledged per store too.
      const adapters = new Map<string, MarketplaceAdapter>();
      const adapterOf = (storeId: string) => {
        let a = adapters.get(storeId);
        if (!a) {
          a = deps.adapterFor(channel, { storeId });
          adapters.set(storeId, a);
        }
        return a;
      };
      const settled = new Map<string, string[]>();
      for (const event of processingOrder(fresh)) {
        if (clock().getTime() >= deadline) break;
        const eventDeps = { db: deps.db, adapter: adapterOf(event.storeId), onCreated: (id: string) => created.push(id) };
        let result: ProcessResult | "error";
        try {
          result = await processEvent(event, eventDeps);
        } catch {
          // Stays unprocessed in marketplace_events; the reconcile retries it.
          result = "error";
        }
        if (event.kind === "placed") {
          for (const delay of PLACED_RETRY_DELAYS_MS) {
            if (result !== "pending" || clock().getTime() + delay >= deadline) break;
            await sleep(delay);
            try {
              result = await processEvent(event, eventDeps);
            } catch {
              result = "error";
            }
          }
        }
        if (result !== "pending" && result !== "error") settled.set(event.storeId, [...(settled.get(event.storeId) ?? []), event.id]);
      }
      // Send the confirm queued for each new order now, not on the next cron run.
      for (const orderId of created) {
        if (clock().getTime() >= deadline) break;
        try {
          await drainOutbox({ db: deps.db, adapterFor: deps.adapterFor, now: deps.now, deadline: new Date(deadline) }, 20, orderId);
        } catch {
          // Stays queued (sync_error on the card); the cron retries.
        }
      }
      // iFood criteria: every event is acknowledged, webhook ones included. Only what was
      // settled here; a pending or failed event is acknowledged once the reconcile processes it.
      for (const [storeId, ids] of settled) {
        try {
          await adapterOf(storeId).ackEvents(ids);
        } catch {
          // Best effort: the platform keeps the event in polling, and the reconcile acks it there.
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

export type PollDeps = {
  /** CRON_SECRET; undefined when not configured (then every call is refused). */
  secret: string | undefined;
  run: () => Promise<PollResult>;
};

/** Cron entry every 30 s (029): Conectar iFood polling of the connected restaurants. */
export async function handlePoll(authHeader: string | null, deps: PollDeps): Promise<HandlerResult> {
  if (!cronAuthorized(authHeader, deps.secret)) return { status: 401, body: { error: "UNAUTHORIZED" } };
  const out = await deps.run();
  // Only the count of errors: their texts may carry platform messages.
  return { status: 200, body: { polled: out.polled, processed: out.processed, pending: out.pending, errors: out.errors.length } };
}

/**
 * The daily courier purge also runs the 7-day marketplace purge as a safety net, best effort:
 * a failure (e.g. migration 024 not applied yet) is reported and counts as 0, never an error.
 */
export async function purgeEventsBestEffort(
  run: () => PromiseLike<{ data: unknown; error: unknown }>,
  onError: (error: unknown) => void,
): Promise<number> {
  try {
    const { data, error } = await run();
    if (error) {
      onError(error);
      return 0;
    }
    return Number(data) || 0;
  } catch (error) {
    onError(error);
    return 0;
  }
}
