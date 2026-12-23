/**
 * A restaurant's own payment account, in words that fit any provider. Today there is one, Mercado Pago
 * (mercadopago.ts). Another way to receive (Open Finance payment initiation, for a restaurant whose
 * money goes to its own bank) implements PaymentProvider, joins providerOf (connection.ts) and the
 * provider checks of migration 030; the engine, the routes and the screens stay as they are.
 */
import type { PixState } from "../pix-state";

export type Env = Record<string, string | undefined>;
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export type ProviderId = "mercadopago";

/**
 * aberta: the customer can still pay. paga: the money is in the restaurant's account. devolvida: it went
 * back to the customer. encerrada: nobody can pay it any more. indefinida: still being created, in
 * dispute or a status we do not know, so nothing is concluded from it.
 */
export type ChargeStatus = "aberta" | "paga" | "devolvida" | "encerrada" | "indefinida";

/** A charge as the provider sees it now. */
export type Charge = {
  id: string;
  /** Our order id, sent when the charge was created. */
  reference: string;
  status: ChargeStatus;
  /** What was paid, in cents; null while nothing was or when the answer does not say. */
  paidCents: number | null;
  /**
   * What the customer pays with: the Pix "copia e cola" text or, for a card, the address of the provider's
   * page. Only the answer of the creation carries that address.
   */
  qr: string | null;
};

/** How an order is paid on the menu (orders.payment_method). */
export type OnlineMethod = "pix" | "cartao_online";

/** What the provider's card page asks for: who is paying, and to whom. */
export type CardOrder = { email: string; name: string; phone: string; restaurant: string; slug: string };

export type NewCharge = {
  orderId: string;
  orderNumber: number;
  amountCents: number;
  /** Repeating a call with the same key returns the same charge. */
  key: string;
  /** The provider's test data, with which it pays the Pix by itself: only for a test account on the test restaurant. */
  test: boolean;
  /** Null for a Pix. */
  card: CardOrder | null;
};

export type Tokens = { access: string; refresh: string; expiresAt: number };
/** `live` is false for one of the provider's test accounts, and null when it did not say. */
export type Grant = Tokens & { account: string; live: boolean | null };

export interface PaymentProvider {
  /** Whether the provider takes Fome Play's own keys: "aceito" or its short code. */
  check(): Promise<string>;
  /** The provider's own page where the owner authorizes Fome Play. */
  authorizeUrl(input: { state: string; challenge: string }): string;
  /** Trades the code the owner came back with for the account's tokens. */
  exchange(input: { code: string; verifier: string }): Promise<Grant>;
  refresh(refreshToken: string): Promise<Grant>;
  create(token: string, charge: NewCharge): Promise<Charge>;
  read(token: string, id: string): Promise<Charge>;
  cancel(token: string, id: string, key: string): Promise<void>;
  /** Returns the whole amount to the customer. */
  refund(token: string, id: string, key: string): Promise<void>;
}

/**
 * auth: the restaurant's authorization does not work (expired, revoked, disconnected). refused: the
 * provider answered no, and would again. conflict: the charge is not in the state the call expected.
 * temporary: no answer, busy or down; or our own keys are wrong.
 */
export type PaymentErrorKind = "auth" | "refused" | "conflict" | "temporary";

/**
 * A failed call to the provider. `reason` is its own short code (or ours), stored with the order for
 * support: never a text of the answer, a token or a key.
 */
export class PaymentError extends Error {
  constructor(
    readonly kind: PaymentErrorKind,
    readonly reason: string,
  ) {
    super("PAYMENT_UNAVAILABLE");
    this.name = "PaymentError";
  }
}

export type AccountRef = { provider: string; accountId: string };

/** An account's stored authorization; the tokens are sealed (marketplaces/secret-box.ts). */
export type SealedTokens = { accessToken: string; accessExpiresAt: number; refreshToken: string; renewAfter: number };
export type StoredAccount = Omit<SealedTokens, "renewAfter"> & { live: boolean; brokenAt: number | null };

/** The owner's connection in progress. */
export type PendingConnect = { restaurantId: string; provider: string; verifier: string };

/** An order's charge that needs a call to the provider (order_payments + orders). */
export type OrderPayment = AccountRef & {
  orderId: string;
  orderNumber: number;
  restaurantId: string;
  externalId: string | null;
  amountCents: number;
  /** When the customer's 30 minutes end. */
  expiresAt: number;
  keyRound: number;
  attempts: number;
  state: PixState;
  orderStatus: string;
  /** Null for a Pix. */
  card: CardOrder | null;
  /** Found by a charge the customer already left for another one (order_payments.past_ids). */
  past: boolean;
};

/** Service-role access to migrations 030 and 031. Every change of orders.pix_state happens in its functions. */
export interface PaymentStore {
  startConnect(input: PendingConnect & { userId: string; stateHash: string; expiresAt: number }): Promise<void>;
  /** Single use, and only for the user who started it. */
  takeConnect(stateHash: string, userId: string): Promise<PendingConnect | null>;
  /** Throws PAYMENT_PENDING while another account of this restaurant has open charges. */
  saveConnection(restaurantId: string, ref: AccountRef, live: boolean, tokens: SealedTokens): Promise<void>;
  account(ref: AccountRef): Promise<StoredAccount | null>;
  /** Takes the renewal lease: null while another server holds it or when the connection is broken. */
  claimAccount(ref: AccountRef, leaseSeconds: number): Promise<StoredAccount | null>;
  /** Saved only while the lease is held (a new connection meanwhile wins); ends the lease. */
  saveTokens(ref: AccountRef, tokens: SealedTokens): Promise<void>;
  releaseAccount(ref: AccountRef, renewAfter?: number): Promise<void>;
  /** Asks the owner to connect again; only while `refreshToken` (sealed, as read) is still stored. */
  breakAccount(ref: AccountRef, refreshToken: string): Promise<boolean>;
  accountsToRenew(limit: number): Promise<AccountRef[]>;

  /** Takes the open charges due for a call, each one for a single server while the lease lasts. */
  claim(input: { limit: number; leaseSeconds: number; minAgeSeconds: number; restaurantId?: string; orderId?: string }): Promise<OrderPayment[]>;
  find(provider: ProviderId, externalId: string, orderId?: string): Promise<OrderPayment | null>;
  /** The resulting state. */
  record(orderId: string, externalId: string, qr: string | null): Promise<PixState>;
  /** The failures so far. `newKey`: the next try is a new request to the provider. */
  fail(orderId: string, reason: string, newKey: boolean): Promise<number>;
  /** Ends a check that went well. `keepReason`: the order still has no charge, and the owner reads why. */
  release(orderId: string, keepReason: boolean): Promise<void>;
  settle(orderId: string, externalId: string, paidCents: number): Promise<void>;
  close(orderId: string, reason: string): Promise<void>;
  /** The card did not go through, or its page could not be opened (null): the customer chooses what to do. */
  refuse(orderId: string, externalId: string | null): Promise<void>;
  /** Makes room for a new charge, once this one was closed at the provider. False: the order changed meanwhile. */
  restart(orderId: string, externalId: string | null, method: OnlineMethod): Promise<boolean>;
  /** The order goes on with the restaurant's fixed key, when it has one. */
  useFixedKey(orderId: string): Promise<boolean>;
  finishRefund(orderId: string, done: boolean, reason?: string): Promise<void>;
}

export type PaymentDeps = {
  fetch: FetchLike;
  env: Env;
  now: () => number;
  store: PaymentStore;
  /** Waits while another server renews an authorization or works on the same order. */
  sleep?: (ms: number) => Promise<void>;
};
