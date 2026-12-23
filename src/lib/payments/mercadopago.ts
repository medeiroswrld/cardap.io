/**
 * Mercado Pago as a payment provider: the restaurant authorizes the Fome Play app (OAuth with PKCE) and
 * each order gets a Pix charge of the Orders API, received straight in the restaurant's account.
 * Docs, checked on 2026-12-23 (https://www.mercadopago.com.br/developers/en):
 *   docs/security/oauth/creation and /renewal · docs/checkout-api-orders/payment-integration/websites/pix
 *   docs/checkout-api-orders/payment-management/status/order-status and /refunds-cancellations
 *   reference/online-payments/checkout-api (create, get, search, cancel and refund order)
 * Env (never logged): MERCADOPAGO_CLIENT_ID, MERCADOPAGO_CLIENT_SECRET, MERCADOPAGO_WEBHOOK_SECRET.
 */
import { PaymentError } from "./types";
import type { Charge, ChargeStatus, Env, FetchLike, Grant, PaymentErrorKind, PaymentProvider } from "./types";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const text = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

const API = "https://api.mercadopago.com";
const AUTHORIZE_URL = "https://auth.mercadopago.com/authorization";
const CALLBACK_PATH = "/api/payments/mercadopago/callback";
// Mercado Pago waits 22 s for the answer to a notice, which takes up to three of these calls.
const TIMEOUT_MS = 6_000;
// The shortest expiry it accepts is 30 minutes: one more keeps the QR alive through the customer's 30.
const EXPIRATION = "PT31M";
const TOKEN_SECONDS = 15_552_000;

/** Whether this server can use Mercado Pago at all. */
export function mercadoPagoAvailable(env: Env): boolean {
  return Boolean(env.MERCADOPAGO_CLIENT_ID && env.MERCADOPAGO_CLIENT_SECRET && env.MERCADOPAGO_WEBHOOK_SECRET && env.NEXT_PUBLIC_APP_URL);
}

// Only a short code: a provider's message may repeat what we sent.
function reasonOf(body: Obj, status: number): string {
  const code = text(obj(list(body.errors)[0]).code) || text(body.errorKey) || text(body.error);
  return /^[a-z0-9_]{1,60}$/i.test(code) ? code : `http_${status}`;
}

function kindOf(status: number): PaymentErrorKind {
  if (status === 401) return "auth";
  if (status === 409) return "conflict";
  if (status >= 500 || status === 408 || status === 423 || status === 425 || status === 429) return "temporary";
  return "refused";
}

function centsOf(value: unknown): number | null {
  const amount = text(value);
  return /^\d{1,9}(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : null;
}

function statusOf(status: string, detail: string): ChargeStatus {
  if (status === "processed") return detail === "refunded" ? "devolvida" : "paga";
  if (status === "refunded") return "devolvida";
  if (status === "canceled" || status === "failed") return "encerrada";
  if (status === "action_required") return "aberta";
  return "indefinida";
}

function chargeOf(raw: Obj): Charge {
  const id = text(raw.id);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new PaymentError("temporary", "unexpected_answer");
  const status = statusOf(text(raw.status), text(raw.status_detail));
  const method = obj(obj(list(obj(raw.transactions).payments)[0]).payment_method);
  return {
    id,
    reference: text(raw.external_reference),
    account: text(raw.user_id) || null,
    status,
    // A Pix charge is paid whole: its own amount stands in for an answer without the paid one.
    paidCents: status === "paga" || status === "devolvida" ? centsOf(raw.total_paid_amount) ?? centsOf(raw.total_amount) : null,
    qr: text(method.qr_code) || null,
  };
}

export function createMercadoPago(deps: { fetch: FetchLike; env: Env; now: () => number }): PaymentProvider {
  const { env } = deps;

  async function call(method: "GET" | "POST", path: string, options: { token?: string; key?: string; body?: Obj } = {}): Promise<Obj> {
    let status: number;
    let ok: boolean;
    let answer: Obj = {};
    try {
      const response = await deps.fetch(API + path, {
        method,
        headers: {
          Accept: "application/json",
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.key ? { "X-Idempotency-Key": options.key } : {}),
          ...(options.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      ({ ok, status } = response);
      const raw = await response.text();
      try {
        answer = obj(JSON.parse(raw));
      } catch {
        // Not JSON (a proxy's page): the status still tells what happened.
      }
    } catch {
      throw new PaymentError("temporary", "no_answer");
    }
    if (ok) return answer;
    throw new PaymentError(kindOf(status), reasonOf(answer, status));
  }

  const redirectUri = () => new URL(CALLBACK_PATH, env.NEXT_PUBLIC_APP_URL).toString();

  async function token(body: Obj): Promise<Grant> {
    const answer = await call("POST", "/oauth/token", {
      body: { client_id: env.MERCADOPAGO_CLIENT_ID, client_secret: env.MERCADOPAGO_CLIENT_SECRET, ...body },
    });
    const access = text(answer.access_token);
    const refresh = text(answer.refresh_token);
    const account = text(answer.user_id);
    if (!access || !refresh || !/^[A-Za-z0-9_-]{1,64}$/.test(account)) throw new PaymentError("temporary", "unexpected_answer");
    const seconds = Number(answer.expires_in);
    return {
      access,
      refresh,
      account,
      live: answer.live_mode !== false,
      expiresAt: deps.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : TOKEN_SECONDS) * 1000,
    };
  }

  const read = async (accessToken: string, id: string) =>
    chargeOf(await call("GET", `/v1/orders/${encodeURIComponent(id)}`, { token: accessToken }));

  // The charge already created for this order, if any (the newest that is not dead).
  async function find(accessToken: string, orderId: string): Promise<Charge | null> {
    const day = 86_400_000;
    const query = new URLSearchParams({
      begin_date: new Date(deps.now() - 2 * day).toISOString(),
      end_date: new Date(deps.now() + day).toISOString(),
      external_reference: orderId,
    });
    const answer = await call("GET", `/v1/orders?${query}`, { token: accessToken });
    const alive = list(answer.data).map((raw) => chargeOf(obj(raw))).find((c) => c.reference === orderId && c.status !== "encerrada");
    return alive ? read(accessToken, alive.id) : null;
  }

  return {
    authorizeUrl({ state, challenge }) {
      return `${AUTHORIZE_URL}?${new URLSearchParams({
        client_id: env.MERCADOPAGO_CLIENT_ID ?? "",
        response_type: "code",
        platform_id: "mp",
        state,
        redirect_uri: redirectUri(),
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`;
    },
    exchange: ({ code, verifier, test }) =>
      token({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(),
        code_verifier: verifier,
        ...(test ? { test_token: "true" } : {}),
      }),
    async refresh(refreshToken) {
      try {
        return await token({ grant_type: "refresh_token", refresh_token: refreshToken });
      } catch (error) {
        // These mean the seller's authorization is over. Any other refusal is about our own app's keys
        // or its state, and says nothing about the restaurant.
        const reason = error instanceof PaymentError ? error.reason : "";
        if (["invalid_grant", "expired_grant", "unauthorized_client"].includes(reason)) throw new PaymentError("auth", reason);
        throw new PaymentError("temporary", reason || "no_answer");
      }
    },
    async create(accessToken, input) {
      const amount = (input.amountCents / 100).toFixed(2);
      const mailbox = `pedido-${input.orderId.slice(0, 8)}`;
      let charge: Charge;
      try {
        charge = chargeOf(
          await call("POST", "/v1/orders", {
            token: accessToken,
            key: input.key,
            body: {
              type: "online",
              processing_mode: "automatic",
              external_reference: input.orderId,
              total_amount: amount,
              description: `Pedido ${input.orderNumber}`,
              // The e-mail is required, and the menu does not ask the customer for one. In the test
              // environment it must be @testuser.com, and the name APRO makes the Pix pay itself.
              payer: input.test ? { email: `${mailbox}@testuser.com`, first_name: "APRO" } : { email: `${mailbox}@fomeplay.com.br` },
              transactions: {
                payments: [{ amount, payment_method: { id: "pix", type: "bank_transfer" }, expiration_time: EXPIRATION }],
              },
            },
          }),
        );
      } catch (error) {
        // The key was used by another request of ours (a deploy between two tries): the charge may exist.
        if (!(error instanceof PaymentError) || error.kind !== "conflict") throw error;
        const existing = await find(accessToken, input.orderId);
        if (!existing) throw new PaymentError("refused", error.reason);
        return existing;
      }
      if (charge.status === "encerrada") throw new PaymentError("refused", "charge_failed");
      return charge;
    },
    read,
    async cancel(accessToken, id, key) {
      await call("POST", `/v1/orders/${encodeURIComponent(id)}/cancel`, { token: accessToken, key });
    },
    async refund(accessToken, id, key) {
      // Without a body: the whole amount.
      await call("POST", `/v1/orders/${encodeURIComponent(id)}/refund`, { token: accessToken, key });
    },
  };
}
