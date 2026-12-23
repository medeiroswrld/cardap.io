// A stand-in for Mercado Pago (Orders API and OAuth) with the documented requests, answers and
// refusals (docs read on 2026-12-23). Tests never call the real service.
import crypto from "node:crypto";

const digits = (value) => /^\d+\.\d{2}$/.test(value);
const refusal = (status, code) => ({ status, body: { errors: [{ code, message: code }] } });

export function fakeMercadoPago({ clientId = "app-1", clientSecret = "app-secret", webhookSecret = "hook-secret" } = {}) {
  const orders = new Map();
  const answers = new Map(); // idempotency: account|path|key → { text, answer }
  const access = new Map(); // access token → account
  const refresh = new Map(); // refresh token → account (single use)
  const codes = new Map();
  const overrides = [];
  const calls = [];
  const testers = new Set();
  const people = new Map(); // test accounts: their tokens look like any other
  let serial = 0;
  let lagging = false;

  function grant(account, live = true) {
    const n = ++serial;
    const tokens = { access: `APP_USR-access-${n}`, refresh: `TG-refresh-${n}` };
    access.set(tokens.access, account);
    refresh.set(tokens.refresh, account);
    return {
      tokens,
      body: {
        access_token: tokens.access,
        token_type: "Bearer",
        expires_in: 15552000,
        scope: "read write offline_access",
        user_id: Number(account),
        refresh_token: tokens.refresh,
        public_key: "APP_USR-public",
        live_mode: live,
      },
    };
  }

  function oauth(body) {
    if (body.client_id !== clientId || body.client_secret !== clientSecret) return { status: 401, body: { errorKey: "invalid_client" } };
    if (body.grant_type === "authorization_code") {
      const code = codes.get(body.code);
      codes.delete(body.code);
      const challenge = crypto.createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
      if (!code || code.challenge !== challenge || code.redirectUri !== body.redirect_uri) return { status: 400, body: { errorKey: "invalid_grant" } };
      const answer = grant(code.account, body.test_token !== "true").body;
      // The Orders API takes no test credentials: a test account uses the usual ones.
      if (body.test_token === "true") access.delete(answer.access_token);
      return { status: 200, body: answer };
    }
    // The app asking for itself, with nobody's account.
    if (body.grant_type === "client_credentials") return { status: 200, body: { access_token: "APP_USR-own", token_type: "Bearer", expires_in: 21600, scope: "read write", user_id: 1, live_mode: true } };
    if (body.grant_type === "refresh_token") {
      const account = refresh.get(body.refresh_token);
      refresh.delete(body.refresh_token);
      if (!account) return { status: 400, body: { errorKey: "expired_grant" } };
      return { status: 200, body: grant(account).body };
    }
    return { status: 400, body: { errorKey: "unsupported_grant_type" } };
  }

  // The page where the customer pays by card (Checkout Pro through the Orders API). Only the answer of the
  // creation carries its address.
  function createHosted(account, body, test) {
    const only = (value, allowed) => Object.keys(value ?? {}).every((key) => allowed.includes(key));
    const { payer, items, config } = body;
    const { online, payment_method: method } = config ?? {};
    if (
      !only(body, ["type", "processing_mode", "capture_mode", "external_reference", "total_amount", "description", "expiration_time", "payer", "items", "config"]) ||
      !only(payer, ["email", "first_name", "last_name", "phone"]) ||
      !only(payer?.phone, ["area_code", "number"]) ||
      !only(config, ["statement_descriptor", "online", "payment_method"]) ||
      !only(online, ["success_url", "failure_url", "pending_url", "auto_return"]) ||
      !only(method, ["max_installments", "not_allowed_ids", "not_allowed_types"]) ||
      !(items ?? []).every((item) => only(item, ["title", "quantity", "unit_price"]))
    )
      return refusal(400, "unsupported_properties");
    if (body.type !== "online" || !["automatic", "automatic_async"].includes(body.capture_mode ?? "automatic_async")) return refusal(400, "property_value");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(body.external_reference ?? "") || !/^P(\d+D)?(T(\d+H)?(\d+M)?)?$/.test(body.expiration_time ?? "P1D")) return refusal(400, "property_value");
    if (!digits(body.total_amount)) return refusal(400, "invalid_total_amount");
    if (!/^[^@\s]+@[^@\s]+$/.test(payer?.email ?? "") || payer.email.length > 128) return refusal(400, "required_properties");
    if (test && !payer.email.endsWith("@testuser.com")) return refusal(400, "invalid_email_for_sandbox");
    const cents = (items ?? []).reduce((sum, item) => sum + Math.round(Number(item.unit_price) * 100) * item.quantity, 0);
    if (items && cents !== Math.round(Number(body.total_amount) * 100)) return refusal(400, "invalid_total_amount");
    if (items?.some((item) => !item.title || item.title.length > 256)) return refusal(400, "property_value");
    if ((config?.statement_descriptor ?? "").length > 50) return refusal(400, "property_value");
    if (online?.auto_return && !online.success_url) return refusal(400, "required_properties");
    if ([online?.success_url, online?.failure_url, online?.pending_url].some((address) => address !== undefined && !URL.canParse(address))) return refusal(400, "property_value");
    const types = ["ticket", "bank_transfer", "digital_currency", "account_money", "credit_card", "debit_card", "prepaid_card"];
    if ((method?.not_allowed_types ?? []).some((type) => !types.includes(type))) return refusal(400, "property_value");
    const id = `ORD01CARD${String(++serial).padStart(6, "0")}`;
    orders.set(id, {
      id,
      type: "online",
      processing_mode: "manual",
      external_reference: body.external_reference,
      total_amount: body.total_amount,
      total_paid_amount: "0.00",
      user_id: account,
      status: "created",
      status_detail: "created",
      qr: null,
    });
    return { status: 201, body: { ...show(orders.get(id)), checkout_url: `https://www.mercadopago.com.br/checkout/v1/redirect?order_id=${id}` } };
  }

  function create(account, body, test) {
    if (body.processing_mode === "manual") return createHosted(account, body, test);
    const payment = body.transactions?.payments?.[0];
    if (body.type !== "online" || body.processing_mode !== "automatic") return refusal(400, "required_properties");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(body.external_reference ?? "")) return refusal(400, "property_value");
    if (!digits(body.total_amount) || payment?.amount !== body.total_amount) return refusal(400, "invalid_total_amount");
    if (payment.payment_method?.id !== "pix" || payment.payment_method?.type !== "bank_transfer") return refusal(400, "required_properties");
    if (!/^[^@\s]+@[^@\s]+$/.test(body.payer?.email ?? "") || body.payer.email.length > 128) return refusal(400, "required_properties");
    if (test && !body.payer.email.endsWith("@testuser.com")) return refusal(400, "invalid_email_for_sandbox");
    if ("expiration_time" in body) return refusal(400, "unsupported_properties");
    const minutes = Number(/^PT(\d+)M$/.exec(payment.expiration_time ?? "")?.[1]);
    if (!(minutes >= 30)) return refusal(400, "property_value");
    const id = `ORD01TEST${String(++serial).padStart(6, "0")}`;
    orders.set(id, {
      id,
      type: "online",
      processing_mode: "automatic",
      external_reference: body.external_reference,
      total_amount: body.total_amount,
      total_paid_amount: null,
      user_id: account,
      ...(lagging
        ? { status: "processing", status_detail: "in_process", qr: null }
        : { status: "action_required", status_detail: "waiting_transfer", qr: `00020126580014br.gov.bcb.pix-${id}` }),
    });
    lagging = false;
    return { status: 201, body: show(orders.get(id)) };
  }

  function show({ qr, ...order }) {
    if (order.processing_mode === "manual")
      return {
        ...order,
        // No payment is there before the customer sends a card.
        transactions: order.status === "created" ? {} : { payments: [{ id: `PAY-${order.id}`, amount: order.total_amount, status: order.status, payment_method: { id: "visa", type: "credit_card", installments: 1 } }] },
      };
    return {
      ...order,
      ...(order.total_paid_amount === null ? { total_paid_amount: undefined } : {}),
      transactions: {
        payments: [{ id: `PAY-${order.id}`, amount: order.total_amount, status: order.status, payment_method: { id: "pix", type: "bank_transfer", ...(qr ? { qr_code: qr } : {}) } }],
      },
    };
  }

  function route(method, url, headers, body) {
    if (method === "POST" && url.pathname === "/oauth/token") return oauth(body);
    const token = (headers.Authorization ?? "").replace("Bearer ", "");
    const account = access.get(token);
    if (!account) return refusal(401, "invalid_credentials");
    if (method === "GET" && url.pathname === "/users/me") return { status: 200, body: { id: Number(account), site_id: "MLB", tags: ["normal"], ...people.get(account) } };
    if (method === "GET" && url.pathname === "/v1/orders") {
      if (!url.searchParams.get("begin_date") || !url.searchParams.get("end_date")) return { status: 400, body: { errorKey: "required_search_params" } };
      const data = [...orders.values()].filter((o) => o.user_id === account && o.external_reference === url.searchParams.get("external_reference"));
      return { status: 200, body: { data: data.map(show), paging: { total: String(data.length) } } };
    }
    const [, , , id, action] = url.pathname.split("/");
    if (method === "POST") {
      const key = headers["X-Idempotency-Key"];
      if (!key || key.length > 128) return refusal(400, "empty_required_header");
      const slot = `${account}|${url.pathname}|${key}`;
      const text = JSON.stringify(body ?? null);
      const known = answers.get(slot);
      if (known) return known.text === text ? known.answer : refusal(409, "idempotency_key_already_used");
      const answer = id === undefined ? create(account, body, testers.has(account)) : change(account, id, action, body);
      answers.set(slot, { text, answer });
      return answer;
    }
    const order = orders.get(id);
    if (!order || order.user_id !== account) return refusal(404, "order_not_found");
    return { status: 200, body: show(order) };
  }

  function change(account, id, action, body) {
    const order = orders.get(id);
    if (!order || order.user_id !== account) return refusal(404, "order_not_found");
    if (action === "cancel") {
      if (order.status === "canceled") return refusal(409, "order_already_canceled");
      if (!["action_required", "created"].includes(order.status)) return refusal(409, "cannot_cancel_order");
      Object.assign(order, { status: "canceled", status_detail: "canceled" });
      return { status: 200, body: { id, status: "canceled", status_detail: "canceled_transaction" } };
    }
    if (order.status === "refunded") return refusal(409, "order_already_refunded");
    if (order.status !== "processed") return refusal(409, "cannot_refund_order");
    if (body !== undefined && body !== null) return refusal(400, "unsupported_properties"); // a full refund has no body
    Object.assign(order, { status: "refunded", status_detail: "refunded" });
    return { status: 201, body: { id, status: "processed", status_detail: "refunded", transactions: { refunds: [{ id: `REF-${id}`, amount: order.total_amount, status: "processed" }] } } };
  }

  async function fetch(href, init = {}) {
    const url = new URL(href);
    const method = init.method ?? "GET";
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method, path: url.pathname, key: init.headers?.["X-Idempotency-Key"], token: init.headers?.Authorization, body });
    if (url.origin !== "https://api.mercadopago.com") throw new Error("unexpected host " + url.origin);
    const at = overrides.findIndex((o) => o.method === method && o.path.test(url.pathname));
    const [override] = at < 0 ? [] : overrides.splice(at, 1);
    if (override?.what === "timeout") throw new DOMException("timed out", "TimeoutError");
    const answer = override?.answer ?? route(method, url, init.headers ?? {}, body);
    // Done there, but the answer never arrived.
    if (override?.what === "lost") throw new DOMException("timed out", "TimeoutError");
    await override?.before?.();
    const text = JSON.stringify(answer.body);
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => JSON.parse(text), text: async () => text };
  }

  const only = (id) => {
    const order = orders.get(id);
    if (!order) throw new Error("no such charge " + id);
    return order;
  };
  return {
    fetch,
    calls,
    orders,
    keys: { MERCADOPAGO_CLIENT_ID: clientId, MERCADOPAGO_CLIENT_SECRET: clientSecret, MERCADOPAGO_WEBHOOK_SECRET: webhookSecret },
    grant,
    /** Makes it one of Mercado Pago's test accounts. */
    testAccount(account, data = { tags: ["normal", "test_user"] }) {
      testers.add(account);
      people.set(account, data);
    },
    /** What /users/me says of a real account. */
    describe: (account, data) => people.set(account, data),
    /** The owner authorizes on Mercado Pago's page: the code it sends back. */
    authorize(account, link) {
      const params = new URL(link).searchParams;
      const code = `TG-code-${++serial}`;
      codes.set(code, { account, challenge: params.get("code_challenge"), redirectUri: params.get("redirect_uri") });
      return code;
    },
    /**
     * The next call to method+path: "timeout" (not done), "lost" (done, no answer), "then" (done as usual)
     * or a given answer. `before` runs once the provider has answered and before we hear it.
     */
    next(method, path, what, before) {
      overrides.push({ method, path, before, ...(typeof what === "string" ? { what } : { answer: what }) });
    },
    refusal,
    /** The next charge is created without its QR (the documented asynchronous creation), until ready(id). */
    lag() {
      lagging = true;
    },
    ready: (id) => Object.assign(only(id), { status: "action_required", status_detail: "waiting_transfer", qr: `00020126580014br.gov.bcb.pix-${id}` }),
    /** The card was refused: the order ends there, and another try needs another order. */
    refuseCard: (id, detail = "rejected_by_issuer") => Object.assign(only(id), { status: "failed", status_detail: detail }),
    /** Mercado Pago is still looking at the card payment. */
    review: (id) => Object.assign(only(id), { status: "processing", status_detail: "in_process" }),
    set: (id, status, status_detail) => Object.assign(only(id), { status, status_detail }),
    chargeOf: (reference) => [...orders.values()].filter((o) => o.external_reference === reference),
    pay(id, amount) {
      const order = only(id);
      Object.assign(order, { status: "processed", status_detail: "accredited", total_paid_amount: amount ?? order.total_amount });
    },
    expire: (id) => Object.assign(only(id), { status: "canceled", status_detail: "expired" }),
    refundOutside: (id) => Object.assign(only(id), { status: "refunded", status_detail: "refunded" }),
    revoke(account) {
      for (const map of [access, refresh]) for (const [token, owner] of map) if (owner === account) map.delete(token);
    },
    expireAccess(account) {
      for (const [token, owner] of access) if (owner === account) access.delete(token);
    },
    /** A signed notice, as Mercado Pago sends it. `signed`: how the id is written in what it signs. */
    notice(id, { secret = webhookSecret, requestId = crypto.randomUUID(), ts = String(Date.now()), type = "order", reference, signed = id.toLowerCase() } = {}) {
      const order = orders.get(id);
      const manifest = `id:${signed};request-id:${requestId};ts:${ts};`;
      const v1 = crypto.createHmac("sha256", secret).update(manifest).digest("hex");
      return {
        url: `https://fomeplay.com.br/api/payments/mercadopago/webhook?data.id=${id}&type=${type}`,
        body: JSON.stringify({
          action: "order.processed",
          type,
          user_id: order?.user_id,
          live_mode: true,
          data: { id, external_reference: reference ?? order?.external_reference, status: order?.status, total_paid_amount: "0.01" },
        }),
        headers: new Headers({ "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": requestId }),
      };
    },
  };
}
