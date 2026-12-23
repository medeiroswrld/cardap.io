/**
 * The restaurant's own payment account. The owner authorizes Fome Play on the provider's page (OAuth
 * with PKCE): startPaymentConnect gives the link, and the owner comes back with a code that
 * finishPaymentConnect trades for the account's tokens, sealed in payment_connections. Every charge of
 * that restaurant is made with them, so the money never passes through Fome Play.
 * The access token lasts 180 days and is renewed a month ahead (renewAccounts, by the one-minute
 * routine) or when refused. Each refresh token works once, so one server renews at a time (the lease of
 * claim_payment_account). A refused refresh means the owner took the authorization back: the connection
 * stops and the owner is asked to connect again.
 */
import { createHash, randomBytes } from "node:crypto";
import { openSecret, sealSecret } from "../marketplaces/secret-box";
import { createMercadoPago, mercadoPagoAvailable } from "./mercadopago";
import { PaymentError } from "./types";
import type { AccountRef, Env, Grant, PaymentDeps, PaymentProvider, PendingConnect, SealedTokens, StoredAccount, Tokens } from "./types";

const CONNECT_MS = 15 * 60_000;
const RETRY_RENEWAL_MS = 3_600_000;
// A renewal is one provider call: 20 s of lease; a waiting call looks 3 times, 0.7 s apart.
const LEASE_SECONDS = 20;
const LEASE_WAITS = 3;
const LEASE_WAIT_MS = 700;

// Brasa Burger, the demonstration menu.
const DEMO_RESTAURANT = "52edae74-8b07-46cb-b506-cd20c203bdfe";

/** The one restaurant for tests: it connects only a test account, the others only real ones. */
export const isTestRestaurant = (restaurantId: string, env: Env) => (env.MERCADOPAGO_TEST_RESTAURANT || DEMO_RESTAURANT) === restaurantId;

function providerOf(id: string, deps: PaymentDeps): PaymentProvider {
  if (id !== "mercadopago") throw new PaymentError("auth", "unknown_provider");
  // The app's keys are missing on this server: wait, keeping the connections as they are.
  if (!mercadoPagoAvailable(deps.env)) throw new PaymentError("temporary", "not_configured");
  return createMercadoPago(deps);
}

const secretOf = (deps: PaymentDeps) => deps.env.MERCADOPAGO_CLIENT_SECRET ?? "";
const contextOf = (ref: AccountRef, field: "access" | "refresh") => `${ref.provider}:${ref.accountId}:${field}`;

function seal(ref: AccountRef, tokens: Tokens, deps: PaymentDeps): SealedTokens {
  const now = deps.now();
  return {
    accessToken: sealSecret(tokens.access, secretOf(deps), contextOf(ref, "access")),
    accessExpiresAt: tokens.expiresAt,
    refreshToken: sealSecret(tokens.refresh, secretOf(deps), contextOf(ref, "refresh")),
    // After 5/6 of its life: 30 days before the end of the usual 180.
    renewAfter: now + ((tokens.expiresAt - now) * 5) / 6,
  };
}

const openAccess = (ref: AccountRef, row: StoredAccount, deps: PaymentDeps) =>
  openSecret(row.accessToken, secretOf(deps), contextOf(ref, "access"));

const hashOf = (state: string) => createHash("sha256").update(state).digest("hex");

/** Step 1: the provider's page for the owner. The database keeps only the hash of the state. */
export async function startPaymentConnect(input: { restaurantId: string; userId: string }, deps: PaymentDeps): Promise<{ url: string }> {
  const provider = providerOf("mercadopago", deps);
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  await deps.store.startConnect({
    ...input,
    provider: "mercadopago",
    stateHash: hashOf(state),
    verifier,
    expiresAt: deps.now() + CONNECT_MS,
  });
  return { url: provider.authorizeUrl({ state, challenge: createHash("sha256").update(verifier).digest("base64url") }) };
}

/** Step 2: the owner came back. Null when the state is unknown, used, expired or another person's. */
export async function takePaymentConnect(state: string | null, userId: string, deps: PaymentDeps): Promise<PendingConnect | null> {
  return state ? deps.store.takeConnect(hashOf(state), userId) : null;
}

/**
 * conectado; recusado: the provider did not accept the code; andamento: another account still has open
 * Pix orders; teste: a test account on a real restaurant; real: a real account on the test restaurant.
 */
export type ConnectResult = "conectado" | "recusado" | "andamento" | "teste" | "real";

/** Step 3: trades the code for the account's tokens and saves them. `reason` is the provider's short code for a no. */
export async function finishPaymentConnect(pending: PendingConnect, code: string, deps: PaymentDeps): Promise<{ result: ConnectResult; reason?: string }> {
  let grant: Grant;
  try {
    grant = await providerOf(pending.provider, deps).exchange({ code, verifier: pending.verifier });
  } catch (error) {
    if (error instanceof PaymentError && error.kind === "refused") return { result: "recusado", reason: error.reason };
    throw error;
  }
  const test = isTestRestaurant(pending.restaurantId, deps.env);
  // Without knowing what the account is, a real restaurant goes on; the test one would risk real money.
  if (test && grant.live === null) throw new PaymentError("temporary", "account_unknown");
  if ((grant.live === false) !== test) return { result: test ? "real" : "teste" };
  const ref = { provider: pending.provider, accountId: grant.account };
  try {
    await deps.store.saveConnection(pending.restaurantId, ref, !test, seal(ref, grant, deps));
  } catch (error) {
    if ((error as { message?: unknown } | null)?.message === "PAYMENT_PENDING") return { result: "andamento" };
    throw error;
  }
  return { result: "conectado" };
}

export const pause = (ms: number, deps: PaymentDeps): Promise<void> =>
  deps.sleep ? deps.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));

// Renews under the lease. Whatever happens, the lease is replaced by the new tokens, by the broken mark
// or released.
async function renewClaimed(ref: AccountRef, claimed: StoredAccount, stale: string | null, provider: PaymentProvider, deps: PaymentDeps): Promise<string> {
  let settled = false;
  let renewAfter: number | undefined;
  try {
    // Another server may have renewed between our read and this claim.
    const access = openAccess(ref, claimed, deps);
    if (access !== null && access !== stale && claimed.accessExpiresAt > deps.now()) return access;
    renewAfter = deps.now() + RETRY_RENEWAL_MS;
    let tokens: Tokens;
    try {
      const refresh = openSecret(claimed.refreshToken, secretOf(deps), contextOf(ref, "refresh"));
      // Sealed with another key (the app's secret changed): only a new connection helps.
      if (refresh === null) throw new PaymentError("auth", "sealed_with_another_key");
      tokens = await provider.refresh(refresh);
    } catch (error) {
      if (!(error instanceof PaymentError) || error.kind !== "auth") throw error;
      settled = true;
      // A new connection meanwhile wins: the next try finds it.
      if (!(await deps.store.breakAccount(ref, claimed.refreshToken))) throw new PaymentError("temporary", "reconnected");
      throw error;
    }
    settled = true;
    const sealed = seal(ref, tokens, deps);
    // The previous refresh token is already spent: losing this write would mean connecting again, so a
    // failed write is tried once more while the lease holds.
    await deps.store.saveTokens(ref, sealed).catch(() => deps.store.saveTokens(ref, sealed));
    return tokens.access;
  } finally {
    if (!settled) await deps.store.releaseAccount(ref, renewAfter).catch(() => undefined);
  }
}

async function renew(ref: AccountRef, stale: string | null, provider: PaymentProvider, deps: PaymentDeps): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const claimed = await deps.store.claimAccount(ref, LEASE_SECONDS);
    if (claimed) return renewClaimed(ref, claimed, stale, provider, deps);
    if (attempt >= LEASE_WAITS) throw new PaymentError("temporary", "renewing");
    // Another server is renewing (or the connection just broke): wait for what it saves.
    await pause(LEASE_WAIT_MS, deps);
    const row = await deps.store.account(ref);
    if (!row || row.brokenAt !== null) throw new PaymentError("auth", "not_connected");
    const access = openAccess(ref, row, deps);
    if (access !== null && access !== stale && row.accessExpiresAt > deps.now()) return access;
  }
}

/** Runs provider calls with the account's authorization, renewing it once if it is refused. */
export async function withToken<T>(ref: AccountRef, deps: PaymentDeps, work: (provider: PaymentProvider, token: string) => Promise<T>): Promise<T> {
  const provider = providerOf(ref.provider, deps);
  const row = await deps.store.account(ref);
  if (!row || row.brokenAt !== null) throw new PaymentError("auth", "not_connected");
  const stored = openAccess(ref, row, deps);
  const token = stored !== null && row.accessExpiresAt > deps.now() ? stored : await renew(ref, stored, provider, deps);
  try {
    return await work(provider, token);
  } catch (error) {
    if (!(error instanceof PaymentError) || error.kind !== "auth") throw error;
    return work(provider, await renew(ref, token, provider, deps));
  }
}

/** Renews the authorizations that are due, so an account that sells little never lapses. */
export async function renewAccounts(deps: PaymentDeps): Promise<void> {
  for (const ref of await deps.store.accountsToRenew(5)) {
    try {
      const provider = providerOf(ref.provider, deps);
      const row = await deps.store.account(ref);
      if (row && row.brokenAt === null) await renew(ref, openAccess(ref, row, deps), provider, deps);
    } catch (error) {
      // Tried again in an hour (or the owner was already asked to connect again).
      if (!(error instanceof PaymentError)) throw error;
    }
  }
}
