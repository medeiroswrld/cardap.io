/** PaymentStore over the service-role Supabase client: everything it writes goes through the functions of migrations 030 and 031. */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PixState } from "../pix-state";
import type { AccountRef, CardOrder, OrderPayment, PaymentStore, SealedTokens, StoredAccount } from "./types";

type AccountRow = { access_token: string; access_expires_at: string; refresh_token: string; live_mode: boolean; broken_at: string | null };
type PaymentRow = {
  order_id: string;
  order_number: number;
  restaurant_id: string;
  provider: string;
  account_id: string;
  external_id: string | null;
  amount_cents: number;
  expires_at: string;
  key_round: number;
  attempts: number;
  pix_state: PixState;
  order_status: string;
  // Absent before migration 031, when every charge is a Pix.
  card?: CardOrder | null;
  past?: boolean;
};

const iso = (ms: number) => new Date(ms).toISOString();
const accountOf = (r: AccountRow): StoredAccount => ({
  accessToken: r.access_token,
  accessExpiresAt: Date.parse(r.access_expires_at),
  refreshToken: r.refresh_token,
  live: r.live_mode,
  brokenAt: r.broken_at ? Date.parse(r.broken_at) : null,
});
const paymentOf = (r: PaymentRow): OrderPayment => ({
  orderId: r.order_id,
  orderNumber: Number(r.order_number),
  restaurantId: r.restaurant_id,
  provider: r.provider,
  accountId: r.account_id,
  externalId: r.external_id,
  amountCents: r.amount_cents,
  expiresAt: Date.parse(r.expires_at),
  keyRound: r.key_round,
  attempts: r.attempts,
  state: r.pix_state,
  orderStatus: r.order_status,
  card: r.card ?? null,
  past: r.past === true,
});

export function createPaymentStore(client: Pick<SupabaseClient, "rpc" | "from">): PaymentStore {
  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data as T;
  }
  // The routine runs every minute from the first deploy on, before migration 030 is applied.
  async function due<T>(name: string, args: Record<string, unknown>): Promise<T[]> {
    try {
      return (await call<T[] | null>(name, args)) ?? [];
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "PGRST202") return [];
      throw error;
    }
  }
  const account = (ref: AccountRef) => ({ p_provider: ref.provider, p_account: ref.accountId });
  const tokens = (t: SealedTokens) => ({
    p_access: t.accessToken,
    p_access_expires: iso(t.accessExpiresAt),
    p_refresh: t.refreshToken,
    p_renew_after: iso(t.renewAfter),
  });
  return {
    async startConnect(input) {
      await call("start_payment_connect", {
        p_restaurant: input.restaurantId,
        p_user: input.userId,
        p_provider: input.provider,
        p_state_hash: input.stateHash,
        p_verifier: input.verifier,
        p_expires: iso(input.expiresAt),
      });
    },
    async takeConnect(stateHash, userId) {
      const rows = await call<{ restaurant_id: string; provider: string; verifier: string }[] | null>("take_payment_connect", {
        p_state_hash: stateHash,
        p_user: userId,
      });
      const row = rows?.[0];
      return row ? { restaurantId: row.restaurant_id, provider: row.provider, verifier: row.verifier } : null;
    },
    async saveConnection(restaurantId, ref, live, sealed) {
      await call("save_payment_connection", { p_restaurant: restaurantId, ...account(ref), p_live: live, ...tokens(sealed) });
    },
    async account(ref) {
      const rows = await call<AccountRow[] | null>("payment_account", account(ref));
      return rows?.[0] ? accountOf(rows[0]) : null;
    },
    async claimAccount(ref, leaseSeconds) {
      const rows = await call<AccountRow[] | null>("claim_payment_account", { ...account(ref), p_lease_seconds: leaseSeconds });
      return rows?.[0] ? accountOf(rows[0]) : null;
    },
    async saveTokens(ref, sealed) {
      await call("save_payment_tokens", { ...account(ref), ...tokens(sealed) });
    },
    async releaseAccount(ref, renewAfter) {
      await call("release_payment_account", { ...account(ref), p_renew_after: renewAfter === undefined ? null : iso(renewAfter) });
    },
    async breakAccount(ref, refreshToken) {
      return (await call<boolean>("break_payment_account", { ...account(ref), p_refresh: refreshToken })) === true;
    },
    async accountsToRenew(limit) {
      const rows = await due<{ provider: string; account_id: string }>("payment_accounts_to_renew", { p_limit: limit });
      return rows.map((r) => ({ provider: r.provider, accountId: r.account_id }));
    },

    async claim({ limit, leaseSeconds, minAgeSeconds, restaurantId, orderId }) {
      const rows = await due<PaymentRow>("claim_order_payments", {
        p_limit: limit,
        p_lease_seconds: leaseSeconds,
        p_min_age_seconds: minAgeSeconds,
        p_restaurant: restaurantId ?? null,
        p_order: orderId ?? null,
      });
      return rows.map(paymentOf);
    },
    async find(provider, externalId, orderId) {
      const rows = await call<PaymentRow[] | null>("find_order_payment", {
        p_provider: provider,
        p_external_id: externalId,
        p_order: orderId ?? null,
      });
      return rows?.[0] ? paymentOf(rows[0]) : null;
    },
    record: (orderId, externalId, qr) => call<PixState>("record_order_charge", { p_order: orderId, p_external_id: externalId, p_qr: qr }),
    fail: (orderId, reason, newKey) => call<number>("fail_order_payment", { p_order: orderId, p_error: reason, p_refused: newKey }),
    async release(orderId, keepReason) {
      // Only a help to the owner: unread, it is lost, and the order goes on.
      const kept = keepReason ? await client.from("order_payments").select("last_error").eq("order_id", orderId).maybeSingle() : null;
      await call("release_order_payment", { p_order: orderId });
      // It clears the reason together with the count of failures: written back, as the first one.
      if (kept?.data?.last_error) await call("fail_order_payment", { p_order: orderId, p_error: kept.data.last_error, p_refused: false });
    },
    async settle(orderId, externalId, paidCents) {
      await call("settle_order_payment", { p_order: orderId, p_external_id: externalId, p_paid_cents: paidCents });
    },
    async close(orderId, reason) {
      await call("close_order_payment", { p_order: orderId, p_reason: reason });
    },
    async refuse(orderId, externalId) {
      await call("refuse_order_payment", { p_order: orderId, p_external_id: externalId });
    },
    async restart(orderId, externalId, method) {
      return (await call<boolean>("restart_order_payment", { p_order: orderId, p_external_id: externalId, p_method: method })) === true;
    },
    async useFixedKey(orderId) {
      return (await call<boolean>("use_manual_pix", { p_order: orderId })) === true;
    },
    async finishRefund(orderId, done, reason) {
      await call("finish_order_refund", { p_order: orderId, p_ok: done, p_error: reason ?? null });
    },
  };
}
