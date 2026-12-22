/**
 * Conectar iFood: the restaurant authorizes the Fome Play distributed app itself, in the iFood
 * Partner Portal, so linking a store needs no request from us (the centralized app, ifood.ts,
 * needs one per store). Docs, checked on 2026-12-22:
 *   https://developer.ifood.com.br/pt-BR/docs/getting-started/first-steps/request-access
 *   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/authentication/distributed
 * 1. startIfoodConnect: POST /oauth/userCode (clientId) gives the owner a link code (10 minutes);
 *    the verifier stays on the server (marketplace_connect_codes).
 * 2. The owner opens the link, signs in to the Partner Portal, authorizes the app and copies the
 *    authorization code (5 minutes) back into Fome Play.
 * 3. finishIfoodConnect: POST /oauth/token grantType=authorization_code gives an access token
 *    (3 hours) and a refresh token (168 hours), sealed per restaurant (marketplace_credentials).
 * From then on every iFood call of that restaurant uses its own token (scopedIfoodAdapter). It is
 * renewed with grantType=refresh_token only once expired or refused (iFood: never ahead of time),
 * by one server at a time (marketplace_claim_credentials: refresh tokens may rotate). A refused
 * refresh token means the owner revoked the app or it lapsed: the link asks to connect again.
 * Restaurants that did not connect keep the app's own token.
 * Env (never logged): IFOOD_CONNECT_CLIENT_ID, IFOOD_CONNECT_CLIENT_SECRET, IFOOD_API_URL.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { marketplaceError, reconnectError, RECONNECT_MESSAGE } from "./adapter";
import type { AdapterScope, MarketplaceAdapter } from "./adapter";
import { createIfoodAdapter, ifoodRequest, IFOOD_FORM_HEADERS, IFOOD_TOKEN_PATH } from "./ifood";
import type { FetchLike, IfoodAuth } from "./ifood";
import { openSecret, sealSecret } from "./secret-box";

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A restaurant's stored authorization. Both tokens are sealed (secret-box). */
export type StoredCredentials = { accessToken: string; accessExpiresAt: number; refreshToken: string; brokenAt: number | null };
export type SealedTokens = Omit<StoredCredentials, "brokenAt">;

/** Service-role access to the connection tables (027) and to the store links (024). */
export interface CredentialStore {
  getCredentials(restaurantId: string): Promise<StoredCredentials | null>;
  /** Takes the refresh lease: the row, or null while another server holds it or when the connection broke. */
  claimCredentials(restaurantId: string, leaseSeconds: number): Promise<StoredCredentials | null>;
  /** A new connection: replaces any previous one (lease and broken mark cleared) and ends the one in progress. */
  connect(restaurantId: string, tokens: SealedTokens): Promise<void>;
  /** Refreshed tokens, saved only while the lease is still held (a reconnection meanwhile wins); clears the lease. */
  saveRefreshed(restaurantId: string, tokens: SealedTokens): Promise<void>;
  releaseLease(restaurantId: string): Promise<void>;
  /**
   * The platform refused the refresh token: the connection stops and the store's link shows
   * `message`. Only while the connection still holds `refreshToken` (sealed, as read): a
   * reconnection meanwhile wins. Whether it was marked.
   */
  markBroken(restaurantId: string, message: string, refreshToken: string): Promise<boolean>;
  saveConnectCode(restaurantId: string, verifier: string, expiresAt: number): Promise<void>;
  /** The verifier of the connection in progress; null when there is none or it expired. */
  connectCode(restaurantId: string): Promise<string | null>;
  /** The restaurant whose link (not unlinked) holds this iFood store. */
  restaurantOfStore(storeId: string): Promise<string | null>;
}

export type ConnectDeps = {
  fetch: FetchLike;
  env: Env;
  now: () => number;
  store: CredentialStore;
  /** Waits while another server refreshes the token. */
  sleep?: (ms: number) => Promise<void>;
};

const USER_CODE_PATH = "/authentication/v1.0/oauth/userCode";
const PORTAL_CODE_URL = "https://portal.ifood.com.br/apps/code";
// iFood: the link code lasts 10 minutes and the access token 3 hours (used if an answer omits it).
const DEFAULT_CODE_SECONDS = 600;
const DEFAULT_TOKEN_SECONDS = 3 * 3600;
// A refresh takes one platform call: 20 s of lease; a waiting call checks 3 times, 0.7 s apart.
const LEASE_SECONDS = 20;
const LEASE_WAITS = 3;
const LEASE_WAIT_MS = 700;

/** Whether the Conectar iFood app is configured on this server. */
export function connectAvailable(env: Env): boolean {
  return Boolean(env.IFOOD_API_URL && env.IFOOD_CONNECT_CLIENT_ID && env.IFOOD_CONNECT_CLIENT_SECRET);
}

type Keys = { base: string; clientId: string; clientSecret: string };
function keysOf(env: Env): Keys {
  if (!connectAvailable(env)) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  return { base: env.IFOOD_API_URL!, clientId: env.IFOOD_CONNECT_CLIENT_ID!, clientSecret: env.IFOOD_CONNECT_CLIENT_SECRET! };
}

const isRejected = (e: unknown) => (e as { code?: unknown } | null)?.code === "MARKETPLACE_REJECTED";
const seconds = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

// A refused code or refresh token is a 4xx other than a timeout or a rate limit: MARKETPLACE_REJECTED,
// with the status.
async function postForm(deps: ConnectDeps, keys: Keys, path: string, form: Record<string, string>): Promise<Obj> {
  const r = await ifoodRequest(deps.fetch, keys.base + path, {
    method: "POST",
    headers: { ...IFOOD_FORM_HEADERS },
    body: new URLSearchParams(form).toString(),
  });
  if (r.ok) return obj(r.body);
  if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
    throw Object.assign(marketplaceError("MARKETPLACE_REJECTED"), { status: r.status });
  }
  throw marketplaceError("MARKETPLACE_UNAVAILABLE");
}

// OAuth refuses a revoked or lapsed refresh token with 400 (invalid_grant) or 401. Any other refusal
// (a firewall's 403, a 404) proves nothing about the owner's authorization.
const revoked = (e: unknown) => {
  const status = (e as { status?: unknown } | null)?.status;
  return isRejected(e) && (status === 400 || status === 401);
};

// The connection is gone: ask the owner to connect again. When a reconnection replaced it meanwhile,
// the call is only retried (it then finds the new connection).
async function lost(restaurantId: string, sealedRefresh: string, deps: ConnectDeps): Promise<never> {
  if (await deps.store.markBroken(restaurantId, RECONNECT_MESSAGE, sealedRefresh)) throw reconnectError();
  throw marketplaceError("MARKETPLACE_UNAVAILABLE");
}

// Only iFood's own portal is ever shown to the owner; anything else becomes the documented link.
function portalLink(link: string, userCode: string): string {
  try {
    const url = new URL(link);
    if (url.protocol === "https:" && (url.hostname === "ifood.com.br" || url.hostname.endsWith(".ifood.com.br"))) {
      return url.toString();
    }
  } catch {
    // Not a URL: the documented one below.
  }
  return `${PORTAL_CODE_URL}?c=${encodeURIComponent(userCode)}`;
}

/** Step 1: a link code for the owner, with iFood's link. The verifier never leaves the server. */
export async function startIfoodConnect(
  restaurantId: string,
  deps: ConnectDeps,
): Promise<{ userCode: string; verificationUrlComplete: string; expiresAt: string }> {
  const keys = keysOf(deps.env);
  let answer: Obj;
  try {
    answer = await postForm(deps, keys, USER_CODE_PATH, { clientId: keys.clientId });
  } catch {
    // A refusal here is about our own app's keys: nothing the owner can fix.
    throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  }
  const userCode = str(answer.userCode).trim();
  const verifier = str(answer.authorizationCodeVerifier);
  if (!userCode || !verifier) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  const expiresAt = deps.now() + Math.min(seconds(answer.expiresIn, DEFAULT_CODE_SECONDS), 3600) * 1000;
  await deps.store.saveConnectCode(restaurantId, verifier, expiresAt);
  return {
    userCode,
    verificationUrlComplete: portalLink(str(answer.verificationUrlComplete), userCode),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

type Tokens = { access: string; refresh: string; expiresAt: number };

function readTokens(answer: Obj, now: number, previousRefresh: string): Tokens | null {
  const access = str(answer.accessToken);
  // A refresh answer may come without a new refresh token: the current one stays.
  const refresh = str(answer.refreshToken) || previousRefresh;
  if (!access || !refresh) return null;
  return { access, refresh, expiresAt: now + seconds(answer.expiresIn, DEFAULT_TOKEN_SECONDS) * 1000 };
}

const contextOf = (restaurantId: string, field: "access" | "refresh") => `${restaurantId}:${field}`;

function seal(restaurantId: string, tokens: Tokens, secret: string): SealedTokens {
  return {
    accessToken: sealSecret(tokens.access, secret, contextOf(restaurantId, "access")),
    accessExpiresAt: tokens.expiresAt,
    refreshToken: sealSecret(tokens.refresh, secret, contextOf(restaurantId, "refresh")),
  };
}

/**
 * Step 3: trades the owner's authorization code for the restaurant's tokens and saves them.
 * Returns the stores the token covers (empty when the token does not say).
 */
export async function finishIfoodConnect(
  restaurantId: string,
  authorizationCode: string,
  deps: ConnectDeps,
): Promise<{ merchants: string[] }> {
  const keys = keysOf(deps.env);
  const verifier = await deps.store.connectCode(restaurantId);
  if (!verifier) throw new Error("CONNECT_EXPIRED");
  let answer: Obj;
  try {
    answer = await postForm(deps, keys, IFOOD_TOKEN_PATH, {
      grantType: "authorization_code",
      clientId: keys.clientId,
      clientSecret: keys.clientSecret,
      authorizationCode: authorizationCode.trim(),
      authorizationCodeVerifier: verifier,
    });
  } catch (e) {
    // A mistyped or expired code: the connection in progress stays, so the owner can type it again.
    if (isRejected(e)) throw new Error("CONNECT_CODE_INVALID");
    throw e;
  }
  const tokens = readTokens(answer, deps.now(), "");
  if (!tokens) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  await deps.store.connect(restaurantId, seal(restaurantId, tokens, keys.clientSecret));
  return { merchants: merchantsOf(tokens.access) };
}

/**
 * The stores an iFood token covers, from its merchant_scope claim ("<merchantId>:<scope>", as in
 * the authentication guide's token example). The token is read, not verified: it came straight
 * from iFood, and iFood checks it on every call. Not documented as a contract, so anything
 * unexpected is "no store" (the owner then types the store id).
 */
export function merchantsOf(accessToken: string): string[] {
  const payload = accessToken.split(".")[1];
  if (!payload) return [];
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return [];
  }
  const scope = obj(claims).merchant_scope;
  if (!Array.isArray(scope)) return [];
  const stores = new Set<string>();
  for (const entry of scope) {
    if (typeof entry !== "string") continue;
    const id = entry.split(":")[0].trim();
    if (id && id.length <= 100) stores.add(id);
  }
  return [...stores];
}

type Current = { access: string; expiresAt: number };

// Renews with the refresh token under the lease. Whatever happens, a claimed lease is released or
// replaced (saved tokens, broken mark).
async function refreshClaimed(restaurantId: string, claimed: StoredCredentials, stale: string, keys: Keys, deps: ConnectDeps): Promise<Current> {
  let settled = false;
  try {
    // Another server may have refreshed between our read and this claim.
    const access = openSecret(claimed.accessToken, keys.clientSecret, contextOf(restaurantId, "access"));
    if (access !== null && access !== stale && claimed.accessExpiresAt > deps.now()) {
      return { access, expiresAt: claimed.accessExpiresAt };
    }
    const refreshToken = openSecret(claimed.refreshToken, keys.clientSecret, contextOf(restaurantId, "refresh"));
    if (refreshToken === null) {
      settled = true;
      return await lost(restaurantId, claimed.refreshToken, deps);
    }
    let answer: Obj;
    try {
      answer = await postForm(deps, keys, IFOOD_TOKEN_PATH, {
        grantType: "refresh_token",
        clientId: keys.clientId,
        clientSecret: keys.clientSecret,
        refreshToken,
      });
    } catch (e) {
      if (!revoked(e)) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
      // The owner revoked the app, or the refresh token lapsed: only a new connection helps.
      settled = true;
      return await lost(restaurantId, claimed.refreshToken, deps);
    }
    const tokens = readTokens(answer, deps.now(), refreshToken);
    if (!tokens) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
    settled = true;
    const sealed = seal(restaurantId, tokens, keys.clientSecret);
    // iFood may have replaced the refresh token: losing this write would mean connecting again, so a
    // failed write is tried once more while the lease holds (a write that did land makes it a no-op).
    await deps.store.saveRefreshed(restaurantId, sealed).catch(() => deps.store.saveRefreshed(restaurantId, sealed));
    return { access: tokens.access, expiresAt: tokens.expiresAt };
  } finally {
    if (!settled) await deps.store.releaseLease(restaurantId).catch(() => undefined);
  }
}

async function renew(restaurantId: string, stale: string, keys: Keys, deps: ConnectDeps): Promise<Current> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    const claimed = await deps.store.claimCredentials(restaurantId, LEASE_SECONDS);
    if (claimed) return refreshClaimed(restaurantId, claimed, stale, keys, deps);
    if (attempt >= LEASE_WAITS) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
    // Another server is refreshing (or the connection just broke): wait for what it saves.
    await sleep(LEASE_WAIT_MS);
    const row = await deps.store.getCredentials(restaurantId);
    if (!row) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
    if (row.brokenAt !== null) throw reconnectError();
    const access = openSecret(row.accessToken, keys.clientSecret, contextOf(restaurantId, "access"));
    if (access !== null && access !== stale && row.accessExpiresAt > deps.now()) return { access, expiresAt: row.accessExpiresAt };
  }
}

// The scope's restaurant own token source; null when it did not connect (the app's token is used).
async function restaurantAuth(scope: AdapterScope, deps: ConnectDeps): Promise<IfoodAuth | null> {
  const restaurantId = scope.restaurantId || (scope.storeId ? await deps.store.restaurantOfStore(scope.storeId) : null);
  if (!restaurantId) return null;
  const row = await deps.store.getCredentials(restaurantId);
  if (!row) return null;
  // Connected, but this server lacks the app's keys: wait, keeping the connection.
  if (!connectAvailable(deps.env)) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  const keys = keysOf(deps.env);
  if (row.brokenAt !== null) throw reconnectError();
  const access = openSecret(row.accessToken, keys.clientSecret, contextOf(restaurantId, "access"));
  // Sealed with another key (the app's secret changed) or altered: the owner connects again.
  if (access === null) return lost(restaurantId, row.refreshToken, deps);
  let current: Current = { access, expiresAt: row.accessExpiresAt };
  return {
    hidden: [keys.clientSecret, keys.clientId],
    renewsOn403: false,
    async token(refused) {
      if (refused === undefined && current.expiresAt > deps.now()) return current.access;
      current = await renew(restaurantId, refused ?? current.access, keys, deps);
      return current.access;
    },
    // iFood says this authorization no longer covers the restaurant's store: connect again.
    storeRefused: () => lost(restaurantId, row.refreshToken, deps),
  };
}

/**
 * The iFood adapter for one restaurant (or the restaurant linked to a store): its own
 * authorization when it connected, else the app's token.
 */
export function scopedIfoodAdapter(scope: AdapterScope, deps: ConnectDeps): MarketplaceAdapter {
  return createIfoodAdapter({ fetch: deps.fetch, env: deps.env, now: deps.now, auth: () => restaurantAuth(scope, deps) });
}

type CredentialRow = { access_token: string; access_expires_at: string; refresh_token: string; broken_at: string | null };
const CHANNEL = "ifood";

/** The connection tables do not exist yet (migration 027 not applied). */
export const isMissingTable = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "PGRST205" || code === "42P01";
};

/** CredentialStore over the service-role Supabase client. */
export function createCredentialStore(client: SupabaseClient, now: () => number = Date.now): CredentialStore {
  const check = <T>(r: { data: T; error: unknown }): T => {
    if (r.error) throw r.error;
    return r.data;
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const fromRow = (r: CredentialRow): StoredCredentials => ({
    accessToken: r.access_token,
    accessExpiresAt: Date.parse(r.access_expires_at),
    refreshToken: r.refresh_token,
    brokenAt: r.broken_at ? Date.parse(r.broken_at) : null,
  });
  const credentials = () => client.from("marketplace_credentials");
  const codes = () => client.from("marketplace_connect_codes");
  return {
    async getCredentials(restaurantId) {
      const r = await credentials()
        .select("access_token,access_expires_at,refresh_token,broken_at")
        .eq("restaurant_id", restaurantId)
        .eq("channel", CHANNEL)
        .maybeSingle();
      // Keys set before migration 027: nobody connected yet, orders go on with the app's token.
      if (r.error && isMissingTable(r.error)) return null;
      const row = check(r) as CredentialRow | null;
      return row ? fromRow(row) : null;
    },
    async claimCredentials(restaurantId, leaseSeconds) {
      const rows = check(
        await client.rpc("marketplace_claim_credentials", { p_restaurant: restaurantId, p_channel: CHANNEL, p_lease_seconds: leaseSeconds }),
      ) as CredentialRow[] | null;
      return rows && rows.length > 0 ? fromRow(rows[0]) : null;
    },
    async connect(restaurantId, tokens) {
      const at = iso(now());
      check(
        await credentials().upsert(
          {
            restaurant_id: restaurantId,
            channel: CHANNEL,
            access_token: tokens.accessToken,
            access_expires_at: iso(tokens.accessExpiresAt),
            refresh_token: tokens.refreshToken,
            refreshing_until: null,
            broken_at: null,
            connected_at: at,
            updated_at: at,
          },
          { onConflict: "restaurant_id,channel" },
        ),
      );
      check(await codes().delete().eq("restaurant_id", restaurantId).eq("channel", CHANNEL));
    },
    async saveRefreshed(restaurantId, tokens) {
      check(
        await credentials()
          .update({
            access_token: tokens.accessToken,
            access_expires_at: iso(tokens.accessExpiresAt),
            refresh_token: tokens.refreshToken,
            refreshing_until: null,
            updated_at: iso(now()),
          })
          .eq("restaurant_id", restaurantId)
          .eq("channel", CHANNEL)
          .not("refreshing_until", "is", null),
      );
    },
    async releaseLease(restaurantId) {
      check(await credentials().update({ refreshing_until: null }).eq("restaurant_id", restaurantId).eq("channel", CHANNEL));
    },
    async markBroken(restaurantId, message, refreshToken) {
      const at = iso(now());
      const marked = check(
        await credentials()
          .update({ broken_at: at, refreshing_until: null, updated_at: at })
          .eq("restaurant_id", restaurantId)
          .eq("channel", CHANNEL)
          .eq("refresh_token", refreshToken)
          .select("restaurant_id"),
      ) as unknown[] | null;
      if (!marked || marked.length === 0) return false;
      check(
        await client
          .from("marketplace_links")
          .update({ status: "erro", last_error: message })
          .eq("restaurant_id", restaurantId)
          .eq("channel", CHANNEL)
          .neq("status", "desvinculado"),
      );
      return true;
    },
    async saveConnectCode(restaurantId, verifier, expiresAt) {
      check(
        await codes().upsert(
          { restaurant_id: restaurantId, channel: CHANNEL, verifier, expires_at: iso(expiresAt), created_at: iso(now()) },
          { onConflict: "restaurant_id,channel" },
        ),
      );
    },
    async connectCode(restaurantId) {
      const row = check(
        await codes().select("verifier,expires_at").eq("restaurant_id", restaurantId).eq("channel", CHANNEL).maybeSingle(),
      ) as { verifier: string; expires_at: string } | null;
      return row && Date.parse(row.expires_at) > now() ? row.verifier : null;
    },
    async restaurantOfStore(storeId) {
      const row = check(
        await client
          .from("marketplace_links")
          .select("restaurant_id")
          .eq("channel", CHANNEL)
          .eq("external_store_id", storeId)
          .neq("status", "desvinculado")
          .maybeSingle(),
      ) as { restaurant_id: string } | null;
      return row?.restaurant_id ?? null;
    },
  };
}
