import type { SupabaseClient } from "@supabase/supabase-js";
import { needsReconnect } from "./adapter";
import type { AdapterScope, MarketplaceAdapter, PlatformEvent } from "./adapter";
import type { Channel, OutboxAction, PlatformOrder } from "./types";

/**
 * Processing services for platform orders: incoming events (webhook and reconcile),
 * the outbound queue, auto-accept and the per-restaurant reconcile.
 *
 * SQL is the source of truth: what goes into the outbox is decided by the SQL functions of
 * migration 024 (apply_order_transition, create_platform_order, platform_auto_accept); this
 * module only sends what was queued. Every dependency is injected so tests run on fakes.
 */

export type ProcessResult = "created" | "applied" | "stale" | "ignored" | "pending";

export type OutboxJob = {
  id: string;
  channel: Channel;
  action: OutboxAction;
  payload: unknown;
  externalId: string | null;
  /** The order's restaurant: its platform calls use that restaurant's authorization. */
  restaurantId?: string;
};

export type StoreLink = { restaurantId: string; channel: Channel; storeId: string };

/** Thin layer over the service-role Supabase client (see createMarketplaceDb). Errors carry the SQL code in `message`. */
export interface MarketplaceDb {
  /** Stores events (`on conflict do nothing`), bumps last_event_at of their stores' links; returns ids newly stored. */
  insertEvents(channel: Channel, events: PlatformEvent[]): Promise<string[]>;
  /** Marks a stored event processed; `error` set means processed with an error (never retried). */
  markEvent(channel: Channel, eventId: string, error: string | null): Promise<void>;
  /**
   * Stored events of these stores still unprocessed, received since `since`. Events stored
   * without a store id (the platform sent none) are included, so they are never lost: their
   * order brings its own store id (create_platform_order falls back to it).
   */
  pendingEvents(channel: Channel, storeIds: string[], since: Date): Promise<PlatformEvent[]>;
  /** Unprocessed 'placed' events of any store received between `since` and `before`, oldest first. */
  pendingPlaced(before: Date, since: Date, limit: number): Promise<{ channel: Channel; event: PlatformEvent }[]>;
  createPlatformOrder(channel: Channel, storeId: string, order: PlatformOrder): Promise<{ id: string; created: boolean }>;
  applyPlatformEvent(
    channel: Channel,
    externalId: string,
    kind: string,
    reason: string | null,
    payload: Record<string, unknown>,
  ): Promise<{ applied: boolean }>;
  /** iFood asked for the customer's delivery code (026); NOT_FOUND while the order is not imported. */
  markDeliveryCodeRequired(channel: Channel, externalId: string): Promise<void>;
  /** `restaurantId` limits the list to one restaurant. */
  dueAutoAccept(limit: number, restaurantId?: string): Promise<string[]>;
  autoAccept(orderId: string): Promise<boolean>;
  /** Due rows, oldest first; `orderId` limits the claim to that order's rows, `restaurantId` to that restaurant's. */
  claimOutbox(limit: number, orderId?: string, restaurantId?: string): Promise<OutboxJob[]>;
  /** Makes an order's failed or given-up rows due now with a fresh attempt count; returns how many. */
  retryOutbox(restaurantId: string, orderId: string): Promise<number>;
  /** Shows an error on the store's link (settings card and board) until the next clean reconcile. */
  noteLinkError(channel: Channel, storeId: string, error: string): Promise<void>;
  /** `rejected`: the platform refused the call (4xx), so SQL gives up after 3 attempts instead of 20. */
  outboxDone(id: string, error: string | null, rejected?: boolean): Promise<void>;
  linksOf(restaurantId: string): Promise<StoreLink[]>;
  /** Restaurants with active links whose last reconcile is 5 minutes old or more, oldest first. */
  reconcileCandidates(limit: number): Promise<string[]>;
  claimReconcile(restaurantId: string): Promise<boolean>;
  finishReconcile(restaurantId: string, error: string | null): Promise<void>;
  /**
   * Conectar iFood (028): restaurants with their own iFood authorization and an iFood link, not
   * polled in the last 20 seconds, least recently polled first; each one is claimed once.
   */
  claimPolls(limit: number): Promise<string[]>;
}

export type EventDeps = {
  db: MarketplaceDb;
  adapter: MarketplaceAdapter;
  /** Receives errors worth showing on the link (reconcile passes them to marketplace_finish_reconcile). */
  report?: (error: string) => void;
  /** Called with the new order's id when a 'placed' event created it. */
  onCreated?: (orderId: string) => void;
  /**
   * Called when the platform could not be reached (fetch failed with anything but a refusal),
   * with the error: a restaurant's lost authorization (needsReconnect) concerns that restaurant only.
   */
  onUnavailable?: (error: unknown) => void;
};
export type JobDeps = {
  db: MarketplaceDb;
  /** The adapter for a restaurant or a store's restaurant (scope); without a scope, the app's. */
  adapterFor: (channel: Channel, scope?: AdapterScope) => MarketplaceAdapter;
  now?: () => Date;
  /** No new restaurant or job is started after this (reconcileAll defaults it to now + 45 s). */
  deadline?: Date;
};

const RETRY_WINDOW_MS = 8 * 60 * 60_000;
// reconcileAll retries young 'placed' events every run (the webhook already retried for ~17 s);
// older ones are left to the 5-minute per-restaurant reconcile, so a lost order is not fetched every minute for hours.
const PLACED_FAST_AFTER_MS = 20_000;
const PLACED_FAST_WINDOW_MS = 30 * 60_000;
const PLACED_FAST_LIMIT = 20;
// Board-triggered sync (workspace route): a short budget, so it never runs long after the response.
const RESTAURANT_SYNC_BUDGET_MS = 20_000;
const RECONCILE_PER_CALL = 10;
const RECONCILE_ALL_BUDGET_MS = 45_000;
// Conectar iFood polling (every 30 s, 029): a budget under the interval, a few restaurants at a time.
const POLL_PER_CALL = 60;
const POLL_CONCURRENCY = 6;
const POLL_BUDGET_MS = 20_000;
const SQL_CODES = ["NOT_FOUND", "STORE_NOT_LINKED", "INVALID_INPUT", "STALE_ORDER"] as const;

const isRejected = (e: unknown) => (e as { code?: unknown } | null)?.code === "MARKETPLACE_REJECTED";
const clock = (deps: { now?: () => Date }) => (deps.now ?? (() => new Date()))();
const pastDeadline = (deps: JobDeps) => deps.deadline !== undefined && clock(deps).getTime() >= deps.deadline.getTime();

function sqlCode(e: unknown): string | null {
  const message = e instanceof Error ? e.message : String(e);
  return SQL_CODES.find((code) => new RegExp(`\\b${code}\\b`).test(message)) ?? null;
}

/** Short, secret-free text for last_error / sync_error: the platform's message, else the error code. */
function errorText(e: unknown): string {
  const err = e as { code?: unknown; platformMessage?: unknown; message?: unknown } | null;
  if (err && typeof err.platformMessage === "string" && err.platformMessage) return err.platformMessage;
  if (err && typeof err.code === "string" && err.code) return err.code;
  return sqlCode(e) ?? (err && typeof err.message === "string" ? err.message : "UNKNOWN_ERROR");
}

/** New orders first, then by event time, so a status event stored before its order applies after it. */
export function processingOrder(events: PlatformEvent[]): PlatformEvent[] {
  return [...events].sort(
    (x, y) => Number(y.kind === "placed") - Number(x.kind === "placed") || String(x.at).localeCompare(String(y.at)),
  );
}

/**
 * Applies one stored event. "pending" leaves it unprocessed for the reconcile to retry: the
 * platform order could not be fetched, or a status event arrived before its order (NOT_FOUND).
 */
export async function processEvent(event: PlatformEvent, deps: EventDeps): Promise<ProcessResult> {
  const { db, adapter } = deps;
  const channel = adapter.channel;
  if (event.kind === "other") {
    await db.markEvent(channel, event.id, null);
    return "ignored";
  }
  if (event.kind === "placed") {
    let order: PlatformOrder;
    try {
      order = await adapter.fetchOrder(event.externalOrderId);
    } catch (e) {
      // Platform unreachable: stays pending for a retry.
      if (!isRejected(e)) {
        deps.onUnavailable?.(e);
        return "pending";
      }
      // A rejected fetch (malformed order) will not get better: record it on the event and,
      // so a lost order never goes unnoticed, on the store's link.
      const text = errorText(e);
      await db.markEvent(channel, event.id, text);
      const note = `Pedido ${event.externalOrderId} não pôde ser importado: ${text}`.slice(0, 500);
      deps.report?.(note);
      try {
        await db.noteLinkError(channel, event.storeId, note);
      } catch {
        // The event already carries the error; the link note is best effort.
      }
      return "ignored";
    }
    let result: { id: string; created: boolean };
    try {
      result = await db.createPlatformOrder(channel, event.storeId, order);
    } catch (e) {
      const code = sqlCode(e);
      if (code === "STORE_NOT_LINKED" || code === "INVALID_INPUT") {
        await db.markEvent(channel, event.id, code);
        return "ignored";
      }
      throw e;
    }
    await db.markEvent(channel, event.id, null);
    if (result.created) deps.onCreated?.(result.id);
    return result.created ? "created" : "stale";
  }
  if (event.kind === "delivery_code_requested") {
    try {
      await db.markDeliveryCodeRequired(channel, event.externalOrderId);
    } catch (e) {
      const code = sqlCode(e);
      if (code === "NOT_FOUND") return "pending";
      if (code === "INVALID_INPUT") {
        await db.markEvent(channel, event.id, code);
        return "ignored";
      }
      throw e;
    }
    await db.markEvent(channel, event.id, null);
    return "applied";
  }
  let applied: boolean;
  try {
    // A customer's dispute (iFood HSD) carries what the board needs to answer it.
    const payload = event.dispute
      ? { at: event.at, disputeId: event.dispute.id, expiresAt: event.dispute.expiresAt, acceptReason: event.dispute.acceptReason }
      : { at: event.at };
    ({ applied } = await db.applyPlatformEvent(channel, event.externalOrderId, event.kind, event.reason, payload));
  } catch (e) {
    const code = sqlCode(e);
    if (code === "NOT_FOUND") return "pending";
    if (code === "INVALID_INPUT") {
      await db.markEvent(channel, event.id, code);
      return "ignored";
    }
    throw e;
  }
  await db.markEvent(channel, event.id, null);
  return applied ? "applied" : "stale";
}

/** Stores raw events once each; returns only the ones not seen before (in input order). */
export async function storeWebhookEvents(
  channel: Channel,
  events: PlatformEvent[],
  deps: { db: MarketplaceDb },
): Promise<PlatformEvent[]> {
  const unique = [...new Map(events.map((e) => [e.id, e])).values()];
  if (unique.length === 0) return [];
  const fresh = new Set(await deps.db.insertEvents(channel, unique));
  return unique.filter((e) => fresh.has(e.id));
}

const DRAIN_ROUNDS = 4;

/**
 * Sends due outbound actions; failures stay queued with backoff and mark the order's sync_error.
 * SQL hands out one order's actions in order (a later one waits for the earlier), so after a
 * clean round the claim runs again to send the actions that were waiting (up to 4 rounds).
 */
export async function drainOutbox(
  deps: JobDeps,
  limit = 20,
  orderId?: string,
  restaurantId?: string,
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (let round = 0; round < DRAIN_ROUNDS; round++) {
    if (pastDeadline(deps)) break;
    const jobs =
      orderId || restaurantId
        ? await deps.db.claimOutbox(limit, orderId, restaurantId)
        : await deps.db.claimOutbox(limit);
    let roundSent = 0;
    let roundFailed = 0;
    for (const job of jobs) {
      // Claimed but unsent rows simply wait for their backoff.
      if (pastDeadline(deps)) break;
      try {
        if (!job.externalId) throw new Error("NOT_FOUND");
        await deps.adapterFor(job.channel, { restaurantId: job.restaurantId }).send(job.action, job.externalId, job.payload);
      } catch (e) {
        roundFailed++;
        await deps.db.outboxDone(job.id, errorText(e), isRejected(e));
        continue;
      }
      roundSent++;
      await deps.db.outboxDone(job.id, null);
    }
    sent += roundSent;
    failed += roundFailed;
    if (roundSent === 0 || roundFailed > 0) break;
  }
  return { sent, failed };
}

/** Accepts platform orders waiting for 6 minutes; SQL re-checks each one under lock. */
export async function autoAcceptDue(
  deps: { db: MarketplaceDb; now?: () => Date; deadline?: Date },
  limit = 20,
  restaurantId?: string,
): Promise<number> {
  let accepted = 0;
  const late = () => pastDeadline(deps as JobDeps);
  if (late()) return 0;
  const due = restaurantId ? await deps.db.dueAutoAccept(limit, restaurantId) : await deps.db.dueAutoAccept(limit);
  for (const id of due) {
    if (late()) break;
    if (await deps.db.autoAccept(id)) accepted++;
  }
  return accepted;
}

export type ReconcileResult = { claimed: boolean; processed: number; pending: number; error: string | null };

const isUnavailable = (e: unknown) => (e as { code?: unknown } | null)?.code === "MARKETPLACE_UNAVAILABLE";

/**
 * Polls the platforms for one restaurant's stores, processes what is missing, acks what was
 * processed and retries stored events still pending (up to 8 hours). Errors end up on the
 * links (marketplace_finish_reconcile); nothing is thrown. The deadline is checked before each
 * event; once a channel's platform is unavailable, no further call is made to it in this run
 * (its 'placed' events and the ack wait; status events only touch the database and still apply).
 */
export async function reconcileRestaurant(restaurantId: string, deps: JobDeps): Promise<ReconcileResult> {
  const out: ReconcileResult = { claimed: false, processed: 0, pending: 0, error: null };
  try {
    out.claimed = await deps.db.claimReconcile(restaurantId);
  } catch (e) {
    out.error = errorText(e);
    return out;
  }
  if (out.claimed) await reconcileClaimed(restaurantId, deps, out);
  return out;
}

/** The reconcile of a restaurant someone already claimed (reconcile or polling claim); never throws. */
async function reconcileClaimed(restaurantId: string, deps: JobDeps, out: ReconcileResult): Promise<void> {
  const errors: string[] = [];
  const since = new Date(clock(deps).getTime() - RETRY_WINDOW_MS);
  let links: StoreLink[] = [];
  try {
    links = await deps.db.linksOf(restaurantId);
  } catch (e) {
    errors.push(errorText(e));
  }
  const byChannel = new Map<Channel, string[]>();
  for (const link of links) byChannel.set(link.channel, [...(byChannel.get(link.channel) ?? []), link.storeId]);

  // Each channel on its own, so one platform's outage never stops the other.
  for (const [channel, storeIds] of byChannel) {
    if (pastDeadline(deps)) break;
    try {
      const adapter = deps.adapterFor(channel, { restaurantId });
      let down = false;
      let polled: PlatformEvent[] = [];
      try {
        polled = await adapter.pollEvents(storeIds);
      } catch (e) {
        errors.push(errorText(e));
        if (isUnavailable(e)) down = true;
      }
      const fresh = await storeWebhookEvents(channel, polled, deps);
      const stored = await deps.db.pendingEvents(channel, storeIds, since);
      // One pass over new and still-pending stored events, so a stored 'placed' runs before
      // a cancel polled in this same run.
      const batch = processingOrder([...new Map([...stored, ...fresh].map((e) => [e.id, e])).values()]);
      const results = new Map<string, ProcessResult | "error">();
      for (const event of batch) {
        let result: ProcessResult | "error";
        if (pastDeadline(deps) || (down && event.kind === "placed")) {
          result = "pending"; // left for the next run
        } else {
          try {
            result = await processEvent(event, {
              db: deps.db,
              adapter,
              report: (text) => errors.push(text),
              onUnavailable: () => {
                down = true;
              },
            });
          } catch (e) {
            errors.push(errorText(e));
            result = "error";
          }
        }
        results.set(event.id, result);
        if (result === "pending" || result === "error") out.pending++;
        else out.processed++;
      }

      // Ack what was processed now (stored webhook events included: iFood wants every event
      // acknowledged), plus polled events stored and processed earlier (e.g. by the webhook):
      // those are neither new nor among the stored pending ones.
      const freshIds = new Set(fresh.map((e) => e.id));
      const pendingIds = new Set(stored.map((e) => e.id));
      const ack = [...new Set([...polled, ...stored].map((e) => e.id))].filter((id) => {
        const r = results.get(id);
        if (r !== undefined) return r !== "pending" && r !== "error";
        return !freshIds.has(id) && !pendingIds.has(id);
      });
      if (ack.length > 0 && !down) await adapter.ackEvents(ack);
    } catch (e) {
      errors.push(errorText(e));
    }
  }
  // A restaurant cancellation the platform never answered is never closed here without the
  // platform's own event: the board shows it as stale after 15 minutes and staff decide.
  out.error = errors.length > 0 ? [...new Set(errors)].join("; ") : null;
  try {
    await deps.db.finishReconcile(restaurantId, out.error);
  } catch {
    // The 2-minute lease expires on its own; the next call retries.
  }
}

/**
 * 'placed' events still pending 20 s after they arrived (the webhook's own retries are over),
 * received in the last 30 minutes, retried on every cron run whatever the restaurant's reconcile
 * claim. Once a channel is unavailable it is skipped for the rest of the run. Returns how many
 * orders were created.
 */
export async function retryPendingPlaced(deps: JobDeps): Promise<number> {
  if (pastDeadline(deps)) return 0;
  const now = clock(deps).getTime();
  const rows = await deps.db.pendingPlaced(
    new Date(now - PLACED_FAST_AFTER_MS),
    new Date(now - PLACED_FAST_WINDOW_MS),
    PLACED_FAST_LIMIT,
  );
  // A channel, or one store whose restaurant lost its own authorization (the others go on).
  const down = new Set<string>();
  let created = 0;
  for (const { channel, event } of rows) {
    if (pastDeadline(deps)) break;
    const store = `${channel}|${event.storeId}`;
    if (down.has(channel) || down.has(store)) continue;
    try {
      const result = await processEvent(event, {
        db: deps.db,
        adapter: deps.adapterFor(channel, { storeId: event.storeId }),
        onUnavailable: (e) => down.add(needsReconnect(e) ? store : channel),
      });
      if (result === "created") created++;
    } catch {
      // Stays pending; the restaurant's reconcile records errors on its link.
    }
  }
  return created;
}

export type ReconcileAllResult = {
  autoAccepted: number;
  outbox: { sent: number; failed: number };
  reconciled: number;
  errors: string[];
};

/** Cron entry point: auto-accept, outbound queue, young pending orders, then up to 10 restaurant reconciles. */
export async function reconcileAll(input: JobDeps): Promise<ReconcileAllResult> {
  const deps: JobDeps = { ...input, deadline: input.deadline ?? new Date(clock(input).getTime() + RECONCILE_ALL_BUDGET_MS) };
  const out: ReconcileAllResult = { autoAccepted: 0, outbox: { sent: 0, failed: 0 }, reconciled: 0, errors: [] };
  try {
    out.autoAccepted = await autoAcceptDue(deps);
  } catch (e) {
    out.errors.push(errorText(e));
  }
  try {
    out.outbox = await drainOutbox(deps);
  } catch (e) {
    out.errors.push(errorText(e));
  }
  try {
    // New orders queue their confirm (auto-accept on): send it in this same run.
    if ((await retryPendingPlaced(deps)) > 0) {
      const more = await drainOutbox(deps);
      out.outbox = { sent: out.outbox.sent + more.sent, failed: out.outbox.failed + more.failed };
    }
  } catch (e) {
    out.errors.push(errorText(e));
  }
  try {
    for (const restaurantId of await deps.db.reconcileCandidates(RECONCILE_PER_CALL * 3)) {
      if (out.reconciled >= RECONCILE_PER_CALL || pastDeadline(deps)) break;
      if ((await reconcileRestaurant(restaurantId, deps)).claimed) out.reconciled++;
    }
  } catch (e) {
    out.errors.push(errorText(e));
  }
  return out;
}

/**
 * Board-triggered sync of one restaurant (workspace route, after the response): its due
 * auto-accepts and outbound actions, then its reconcile. The SQL claims keep this cheap and
 * safe when several boards poll at once: due rows are claimed once (skip locked, with backoff)
 * and the reconcile runs at most every 5 minutes. Never throws; 20 s budget.
 */
export async function syncRestaurant(restaurantId: string, input: JobDeps): Promise<void> {
  const deps: JobDeps = { ...input, deadline: input.deadline ?? new Date(clock(input).getTime() + RESTAURANT_SYNC_BUDGET_MS) };
  try {
    await autoAcceptDue(deps, 20, restaurantId);
  } catch {
    // The cron retries.
  }
  try {
    await drainOutbox(deps, 20, undefined, restaurantId);
  } catch {
    // Failed rows stay queued.
  }
  await reconcileRestaurant(restaurantId, deps);
}

export type PollResult = { polled: number; processed: number; pending: number; errors: string[] };

/**
 * Conectar iFood polling (Supabase Cron every 30 s, 029). iFood gives distributed apps no webhook,
 * so a connected restaurant's events come from polling with its own token, which also keeps its
 * store online in iFood. Each claimed restaurant gets the whole reconcile (poll, process, ack, link
 * status), then the confirm of the orders it just created is sent. Never throws; 20 s budget.
 */
export async function pollConnected(input: JobDeps): Promise<PollResult> {
  const deps: JobDeps = { ...input, deadline: input.deadline ?? new Date(clock(input).getTime() + POLL_BUDGET_MS) };
  const out: PollResult = { polled: 0, processed: 0, pending: 0, errors: [] };
  let ids: string[];
  try {
    ids = await deps.db.claimPolls(POLL_PER_CALL);
  } catch (e) {
    out.errors.push(errorText(e));
    return out;
  }
  let next = 0;
  // A claimed restaurant left out by the deadline is claimed again on the next run.
  const worker = async () => {
    while (next < ids.length && !pastDeadline(deps)) {
      const restaurantId = ids[next++];
      const result: ReconcileResult = { claimed: true, processed: 0, pending: 0, error: null };
      await reconcileClaimed(restaurantId, deps, result);
      out.polled++;
      out.processed += result.processed;
      out.pending += result.pending;
      if (result.error) out.errors.push(result.error);
      if (result.processed === 0 || pastDeadline(deps)) continue;
      try {
        await drainOutbox(deps, 20, undefined, restaurantId);
      } catch (e) {
        out.errors.push(errorText(e)); // Failed rows stay queued for the 1-minute cron.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(POLL_CONCURRENCY, ids.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------
// Supabase implementation (service role).
// ---------------------------------------------------------------------------

function check<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

type EventRow = { external_event_id: string; external_store_id: string | null; kind: string; payload: Record<string, unknown> | null };
const eventOf = (r: EventRow): PlatformEvent => ({
  id: r.external_event_id,
  storeId: r.external_store_id ?? "",
  externalOrderId: String(r.payload?.externalOrderId ?? ""),
  kind: r.kind as PlatformEvent["kind"],
  reason: typeof r.payload?.reason === "string" ? r.payload.reason : null,
  at: String(r.payload?.at ?? ""),
  dispute: disputeOf(r.payload?.dispute),
});
function disputeOf(v: unknown): PlatformEvent["dispute"] {
  if (!v || typeof v !== "object") return null;
  const d = v as Record<string, unknown>;
  if (typeof d.id !== "string" || !d.id) return null;
  return {
    id: d.id,
    expiresAt: typeof d.expiresAt === "string" ? d.expiresAt : null,
    acceptReason: typeof d.acceptReason === "string" ? d.acceptReason : null,
  };
}

export function createMarketplaceDb(client: SupabaseClient): MarketplaceDb {
  const rpc = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => check(await client.rpc(fn, args)) as T;
  return {
    async insertEvents(channel, events) {
      const stores = [...new Set(events.map((e) => e.storeId).filter(Boolean))];
      const links = stores.length
        ? (check(
            await client
              .from("marketplace_links")
              .select("restaurant_id,external_store_id")
              .eq("channel", channel)
              .in("external_store_id", stores)
              .neq("status", "desvinculado"),
          ) as { restaurant_id: string; external_store_id: string }[])
        : [];
      const restaurantOf = new Map(links.map((l) => [l.external_store_id, l.restaurant_id]));
      const rows = events.map((e) => ({
        channel,
        external_event_id: e.id,
        external_store_id: e.storeId || null,
        restaurant_id: restaurantOf.get(e.storeId) ?? null,
        kind: e.kind,
        // marketplace_status reads payload.externalOrderId and payload.at.
        payload: { externalOrderId: e.externalOrderId, at: e.at, reason: e.reason, ...(e.dispute ? { dispute: e.dispute } : {}) },
      }));
      const inserted = check(
        await client
          .from("marketplace_events")
          .upsert(rows, { onConflict: "channel,external_event_id", ignoreDuplicates: true })
          .select("external_event_id,external_store_id"),
      ) as { external_event_id: string; external_store_id: string | null }[];
      const touched = [...new Set(inserted.map((r) => r.external_store_id).filter((s): s is string => Boolean(s)))];
      if (touched.length) {
        check(
          await client
            .from("marketplace_links")
            .update({ last_event_at: new Date().toISOString() })
            .eq("channel", channel)
            .in("external_store_id", touched)
            .neq("status", "desvinculado"),
        );
      }
      return inserted.map((r) => r.external_event_id);
    },
    async markEvent(channel, eventId, error) {
      check(
        await client
          .from("marketplace_events")
          .update({ processed_at: new Date().toISOString(), error })
          .eq("channel", channel)
          .eq("external_event_id", eventId),
      );
    },
    async pendingEvents(channel, storeIds, since) {
      if (storeIds.length === 0) return [];
      const base = () =>
        client
          .from("marketplace_events")
          .select("external_event_id,external_store_id,kind,payload")
          .eq("channel", channel)
          .is("processed_at", null)
          .gte("received_at", since.toISOString())
          .order("received_at")
          .limit(200);
      // Two plain queries (no hand-built .or() list): the stores' events, and those stored without a store.
      const [mine, orphan] = await Promise.all([base().in("external_store_id", storeIds), base().is("external_store_id", null)]);
      const rows = [...(check(mine) as EventRow[]), ...(check(orphan) as EventRow[])];
      return rows.map(eventOf);
    },
    async pendingPlaced(before, since, limit) {
      const rows = check(
        await client
          .from("marketplace_events")
          .select("channel,external_event_id,external_store_id,kind,payload")
          .eq("kind", "placed")
          .is("processed_at", null)
          .gte("received_at", since.toISOString())
          .lte("received_at", before.toISOString())
          .order("received_at")
          .limit(limit),
      ) as (EventRow & { channel: Channel })[];
      return rows.map((r) => ({ channel: r.channel, event: eventOf(r) }));
    },
    async createPlatformOrder(channel, storeId, order) {
      return rpc("create_platform_order", { p_channel: channel, p_store: storeId, p_order: order });
    },
    async applyPlatformEvent(channel, externalId, kind, reason, payload) {
      const r = await rpc<{ applied: boolean }>("apply_platform_event", {
        p_channel: channel,
        p_external_id: externalId,
        p_kind: kind,
        p_reason: reason,
        p_payload: payload,
      });
      return { applied: Boolean(r?.applied) };
    },
    async markDeliveryCodeRequired(channel, externalId) {
      await rpc("marketplace_delivery_code_requested", { p_channel: channel, p_external_id: externalId });
    },
    async dueAutoAccept(limit, restaurantId) {
      const rows = await rpc<unknown[]>("marketplace_due_auto_accept", { p_limit: limit, p_restaurant: restaurantId ?? null });
      return (rows ?? []).map((r) =>
        typeof r === "string" ? r : String((r as Record<string, unknown>).marketplace_due_auto_accept),
      );
    },
    async autoAccept(orderId) {
      return Boolean(await rpc<boolean>("platform_auto_accept", { p_order: orderId }));
    },
    async claimOutbox(limit, orderId, restaurantId) {
      const rows = (await rpc<
        { id: string; order_id: string; restaurant_id: string; channel: Channel; action: OutboxAction; payload: unknown }[]
      >("marketplace_claim_outbox", { p_limit: limit, p_order: orderId ?? null, p_restaurant: restaurantId ?? null })) ?? [];
      if (rows.length === 0) return [];
      const orders = check(
        await client.from("orders").select("id,external_id").in("id", [...new Set(rows.map((r) => r.order_id))]),
      ) as { id: string; external_id: string | null }[];
      const externalOf = new Map(orders.map((o) => [o.id, o.external_id]));
      return rows.map((r) => ({
        id: r.id,
        channel: r.channel,
        action: r.action,
        payload: r.payload,
        externalId: externalOf.get(r.order_id) ?? null,
        restaurantId: r.restaurant_id,
      }));
    },
    async retryOutbox(restaurantId, orderId) {
      return Number(await rpc<number>("marketplace_retry_outbox", { p_restaurant: restaurantId, p_order: orderId })) || 0;
    },
    async noteLinkError(channel, storeId, error) {
      if (!storeId) return;
      check(
        await client
          .from("marketplace_links")
          .update({ last_error: error.slice(0, 500), status: "erro" })
          .eq("channel", channel)
          .eq("external_store_id", storeId)
          .neq("status", "desvinculado"),
      );
    },
    async outboxDone(id, error, rejected = false) {
      await rpc("marketplace_outbox_done", { p_id: id, p_error: error, p_rejected: rejected });
    },
    async linksOf(restaurantId) {
      const rows = check(
        await client
          .from("marketplace_links")
          .select("restaurant_id,channel,external_store_id")
          .eq("restaurant_id", restaurantId)
          .neq("status", "desvinculado"),
      ) as { restaurant_id: string; channel: Channel; external_store_id: string }[];
      return rows.map((r) => ({ restaurantId: r.restaurant_id, channel: r.channel, storeId: r.external_store_id }));
    },
    async reconcileCandidates(limit) {
      const before = new Date(Date.now() - 5 * 60_000).toISOString();
      const rows = check(
        await client
          .from("marketplace_links")
          .select("restaurant_id")
          .neq("status", "desvinculado")
          .or(`last_reconciled_at.is.null,last_reconciled_at.lte.${before}`)
          .order("last_reconciled_at", { ascending: true, nullsFirst: true })
          .limit(limit),
      ) as { restaurant_id: string }[];
      return [...new Set(rows.map((r) => r.restaurant_id))];
    },
    async claimReconcile(restaurantId) {
      return Boolean(await rpc<boolean>("marketplace_claim_reconcile", { p_restaurant: restaurantId }));
    },
    async finishReconcile(restaurantId, error) {
      await rpc("marketplace_finish_reconcile", { p_restaurant: restaurantId, p_error: error });
    },
    async claimPolls(limit) {
      const rows = await rpc<unknown[] | null>("marketplace_claim_polls", { p_limit: limit });
      // A setof uuid comes back as plain values; a row object is accepted too.
      return (rows ?? []).map((r) => String(typeof r === "object" && r !== null ? Object.values(r)[0] : r));
    },
  };
}
