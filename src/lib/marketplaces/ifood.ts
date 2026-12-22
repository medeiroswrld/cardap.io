/**
 * iFood adapter (Merchant API: Authentication, Order and Events modules). The Fome Play app is
 * homologated for Order and Events only (approved on 2026-12-22); the portal marks the Merchant
 * module "Módulo não homologado", so nothing here calls it.
 *
 * DOCS STATUS: checked on 2026-12-22 against the logged-in developer portal (the guides and the API
 * reference): authentication (client_credentials, form body), order details fields, order and
 * handshake actions, events, webhook signature and presence. The order fixtures still carry a
 * "_derived" key: they are built from the documented fields, not captured from real traffic.
 *   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/order/endpoints
 *   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/order/handshake-platform
 *   https://developer.ifood.com.br/pt-BR/docs/food/guides/modules/events/presence
 * Env (never logged): IFOOD_CLIENT_ID, IFOOD_CLIENT_SECRET, IFOOD_API_URL.
 * A restaurant that connected its store itself (Conectar iFood, connect.ts) gets an adapter with
 * its own token source (Deps.auth); everything else uses the app's token (client_credentials).
 */
import { createHash } from "node:crypto";
import { marketplaceError } from "./adapter";
import type { MarketplaceAdapter, PlatformDispute, PlatformEvent, PlatformEventKind } from "./adapter";
import { normalizeAddress, normalizeItems } from "./normalize";
import type { OutboxAction, PlatformItem, PlatformOrder } from "./types";

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

// A hung platform call must not eat the reconcile route's time budget.
const REQUEST_TIMEOUT_MS = 10_000;
export const IFOOD_TOKEN_PATH = "/authentication/v1.0/oauth/token";
export const IFOOD_FORM_HEADERS: Readonly<Record<string, string>> = { "Content-Type": "application/x-www-form-urlencoded" };

/** Where an adapter gets its access token from. */
export type IfoodAuth = {
  /**
   * A valid access token. `refused` is the token the platform just refused (401, or 403 on the
   * store check for the app token): the source renews it, once.
   */
  token(refused?: string): Promise<string>;
  /** Credentials of the source, stripped from any platform text shown on the board. */
  hidden: string[];
  /**
   * The app's own token: a store approved after it was issued is seen only by a new token, so the
   * store check renews it once on 403. A restaurant's own token already covers its store.
   */
  renewsOn403: boolean;
  /**
   * A restaurant's own token only. iFood says this authorization no longer covers the restaurant's
   * store (403 { unauthorizedMerchants } on polling): the connection stops and the owner connects
   * again. Throws the reconnect error (MARKETPLACE_UNAVAILABLE if a reconnection replaced it meanwhile).
   */
  storeRefused?: () => Promise<never>;
};

type Deps = {
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  now: () => number;
  /**
   * The restaurant's own authorization (Conectar iFood), looked up once per adapter; null or
   * absent: the app's token.
   */
  auth?: () => Promise<IfoodAuth | null>;
};

/**
 * One platform call with the 10 s timeout. The body is parsed as JSON (undefined when empty or not
 * JSON); a network failure or timeout is MARKETPLACE_UNAVAILABLE.
 */
export async function ifoodRequest(
  fetch: FetchLike,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{ ok: boolean; status: number; body: unknown }> {
  let r;
  try {
    r = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch {
    throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  }
  let parsed: unknown;
  try {
    const text = await r.text();
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { ok: r.ok, status: r.status, body: parsed };
}

// code and fullCode are both accepted.
// CAR (CANCELLATION_REQUESTED) is "you or the customer asked": it has no answer endpoint, so it is
// only noted ("other"). A customer's request the restaurant answers is a HANDSHAKE_DISPUTE (HSD),
// mapped in mapEvent; HSS closes it. CARF answers our own requestCancellation.
const EVENT_KINDS: Record<string, PlatformEventKind> = {
  PLC: "placed", PLACED: "placed",
  CFM: "confirmed", CONFIRMED: "confirmed",
  PRS: "preparing", PREPARATION_STARTED: "preparing",
  RTP: "ready", READY_TO_PICKUP: "ready",
  DSP: "dispatched", DISPATCHED: "dispatched",
  CON: "concluded", CONCLUDED: "concluded",
  CAN: "cancelled", CANCELLED: "cancelled",
  CARF: "cancel_request_closed", CANCELLATION_REQUEST_FAILED: "cancel_request_closed",
  HSS: "cancel_request_settled", HANDSHAKE_SETTLEMENT: "cancel_request_settled",
  // Own delivery: the order is concluded with the customer's code (verifyDeliveryCode).
  DDCR: "delivery_code_requested", DELIVERY_DROP_CODE_REQUESTED: "delivery_code_requested",
};

// Labels for the board and the ticket (iFood criteria: card brand, who pays each discount).
const PAYMENT_NAMES: Record<string, string> = {
  CREDIT: "Crédito",
  DEBIT: "Débito",
  MEAL_VOUCHER: "Vale-refeição",
  FOOD_VOUCHER: "Vale-alimentação",
  GIFT_CARD: "Vale-presente",
  DIGITAL_WALLET: "Carteira digital",
  PIX: "Pix",
  CASH: "Dinheiro",
  BANK_PAY: "Pagamento bancário",
  OTHER: "Outro",
};
const BENEFIT_LABELS: Record<string, string> = {
  CART: "Desconto no pedido",
  DELIVERY_FEE: "Desconto na taxa de entrega",
  ITEM: "Desconto em item",
  PROGRESSIVE_DISCOUNT_ITEM: "Desconto progressivo",
};
const SPONSOR_NAMES: Record<string, string> = { IFOOD: "iFood", MERCHANT: "Loja", EXTERNAL: "Parceiro", CHAIN: "Rede" };
const DISPUTE_CODES = new Set(["HSD", "HANDSHAKE_DISPUTE"]);
// Reject reason for a customer's cancellation (Handshake Platform > negotiationReasons).
const REJECT_REASON = "UNKNOWN_ISSUE";

const ACTION_PATHS: Record<OutboxAction, string> = {
  confirm: "confirm",
  start_preparation: "startPreparation",
  ready: "readyToPickup",
  dispatch: "dispatch",
};

const tokens = new Map<string, { value: string; expiresAt: number }>();
const inflight = new Map<string, Promise<string>>();

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const cents = (v: unknown) => Math.round((typeof v === "number" ? v : Number(v) || 0) * 100);
// "R$ 0,00" / "-R$ 1,50", without locale data (the note is plain text on the ticket).
const brl = (centsValue: number) =>
  `${centsValue < 0 ? "-" : ""}R$ ${(Math.abs(centsValue) / 100).toFixed(2).replace(".", ",")}`;
const iso = (v: unknown, fallback: number) => {
  const d = new Date(str(v));
  return Number.isNaN(d.getTime()) ? new Date(fallback).toISOString() : d.toISOString();
};

// iFood's 403 on polling lists the stores the token does not cover: { unauthorizedMerchants: [...] }.
function refusedStoresOf(body: unknown): string[] {
  const list = obj(body).unauthorizedMerchants;
  if (!Array.isArray(list)) return [];
  return list.map((x) => str(x) || str(obj(x).id) || str(obj(x).merchantId)).filter(Boolean);
}

function platformMessage(body: unknown): string | undefined {
  const b = obj(body);
  const e = obj(b.error);
  return str(e.message) || str(b.message) || str(b.error) || undefined;
}

export function createIfoodAdapter({ fetch, env, now, auth }: Deps): MarketplaceAdapter {
  // The app's own token (client_credentials), shared by every adapter of this server instance.
  function appAuth(base: string): IfoodAuth | null {
    const clientId = env.IFOOD_CLIENT_ID;
    const clientSecret = env.IFOOD_CLIENT_SECRET;
    if (!clientId || !clientSecret) return null;
    const secretDigest = createHash("sha256").update(clientSecret).digest("hex").slice(0, 16);
    const cacheKey = `${base}|${clientId}|${secretDigest}`;
    const credentials = new URLSearchParams({ grantType: "client_credentials", clientId, clientSecret }).toString();

    async function fetchToken(): Promise<string> {
      // Any failure here (including 401/403) means bad credentials or an outage: never "rejected".
      const r = await ifoodRequest(fetch, base + IFOOD_TOKEN_PATH, {
        method: "POST",
        headers: { ...IFOOD_FORM_HEADERS },
        body: credentials,
      });
      const j = obj(r.body);
      const value = str(j.accessToken);
      if (!r.ok || !value) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
      // iFood criteria: renew the token only once it has expired, never ahead of time. A call that
      // still meets an expired token gets 401 and is retried once with a new token (call below).
      const ttl = Number(j.expiresIn) || 0;
      tokens.set(cacheKey, { value, expiresAt: now() + Math.max(ttl, 0) * 1000 });
      return value;
    }

    return {
      hidden: [clientSecret, clientId],
      renewsOn403: true,
      async token(refused) {
        const hit = tokens.get(cacheKey);
        if (hit && hit.value !== refused && hit.expiresAt > now()) return hit.value;
        if (hit && hit.value === refused) tokens.delete(cacheKey);
        let p = inflight.get(cacheKey);
        if (!p) {
          p = fetchToken().finally(() => inflight.delete(cacheKey));
          inflight.set(cacheKey, p);
        }
        return p;
      },
    };
  }

  // One lookup per adapter (a scoped adapter serves one job, event batch or request); a failed
  // lookup is tried again on the next call.
  let resolved: Promise<IfoodAuth | null> | undefined;
  function restaurantAuth(): Promise<IfoodAuth | null> {
    if (!auth) return Promise.resolve(null);
    resolved ??= auth().catch((error: unknown) => {
      resolved = undefined;
      throw error;
    });
    return resolved;
  }

  async function call(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string>; notFoundUnavailable?: boolean; renewTokenOn403?: boolean } = {},
  ) {
    const base = env.IFOOD_API_URL;
    if (!base) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
    const source = (await restaurantAuth()) ?? appAuth(base);
    if (!source) throw marketplaceError("MARKETPLACE_UNAVAILABLE");

    // The platform text is shown on the board: never let it carry our credentials or token.
    function scrub(text: string | undefined, bearer: string): string | undefined {
      if (!text) return undefined;
      let out = text;
      for (const value of [...source!.hidden, bearer]) if (value) out = out.split(value).join("[...]");
      return out;
    }

    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    let refused: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const bearer = await source.token(refused);
      const headers: Record<string, string> = { ...(opts.headers ?? {}), Authorization: `Bearer ${bearer}` };
      if (payload !== undefined) headers["Content-Type"] = "application/json";
      const r = await ifoodRequest(fetch, base + path, { method, headers, body: payload });
      if (r.ok) return { status: r.status, body: r.body };
      // 401: stale or revoked token. 403 (store check, app token only): the token may be older than
      // the store's approval. Renew once, then give up (a second 403 is rejected below).
      const renewOn403 = opts.renewTokenOn403 === true && source.renewsOn403 && attempt === 0;
      if (r.status === 401 || (r.status === 403 && renewOn403)) {
        refused = bearer;
        continue;
      }
      // iFood may answer 404 for an order for a short while right after it is placed: retry later.
      if (r.status === 404 && opts.notFoundUnavailable) throw marketplaceError("MARKETPLACE_UNAVAILABLE");
      if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
        const rejected = marketplaceError("MARKETPLACE_REJECTED", scrub(platformMessage(r.body), bearer));
        // Some answers mean something precise (verifyDeliveryCode: 400 or 422 = wrong code; polling:
        // 403 with the stores the token does not cover).
        (rejected as Error & { status?: number }).status = r.status;
        if (r.status === 403) (rejected as Error & { refusedStores?: string[] }).refusedStores = refusedStoresOf(r.body);
        throw rejected;
      }
      throw marketplaceError("MARKETPLACE_UNAVAILABLE");
    }
    throw marketplaceError("MARKETPLACE_UNAVAILABLE");
  }

  function mapOrder(rawIn: unknown): PlatformOrder {
    const raw = { ...obj(rawIn) };
    delete raw._derived;
    const merchant = obj(raw.merchant);
    const customer = obj(raw.customer);
    const phone = obj(customer.phone);
    const total = obj(raw.total);
    const delivery = obj(raw.delivery);
    const payments = obj(raw.payments);
    const orderType = str(raw.orderType);
    const fulfillment = orderType === "DELIVERY" ? "entrega" : "retirada"; // anything not delivery is pickup; originalType keeps the platform value
    const externalId = str(raw.id);
    if (!externalId) throw marketplaceError("MARKETPLACE_REJECTED", "Malformed order payload");

    // Never drop a real order: odd values are mapped leniently and noted on the order; only a
    // missing id or an order without items is refused.
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items: PlatformItem[] = rawItems.map((x) => {
      const it = obj(x);
      const asNumber = typeof it.quantity === "number" ? it.quantity : Number(it.quantity ?? NaN);
      const exact = Number.isInteger(asNumber) && asNumber >= 1;
      // A fractional quantity (e.g. by weight) is rounded up to whole units; the original goes in the details.
      const quantity = exact ? asNumber : Number.isFinite(asNumber) && asNumber > 0 ? Math.max(1, Math.ceil(asNumber)) : 1;
      const qtyNote = exact
        ? []
        : [`Qtd. original: ${Number.isFinite(asNumber) ? asNumber.toFixed(3).replace(".", ",") : String(it.quantity)}`];
      const options = (Array.isArray(it.options) ? it.options : []).map((o) => {
        const op = obj(o);
        return `${typeof op.quantity === "number" ? op.quantity : 1}x ${str(op.name)}`;
      });
      const obs = str(it.observations).trim();
      const optionsPrice = typeof it.optionsPrice === "number" ? it.optionsPrice : 0;
      const unitPrice = typeof it.unitPrice === "number" ? it.unitPrice : 0;
      // The line keeps the platform's value: unit price x original quantity + options, over the whole units.
      const line = unitPrice * (exact ? quantity : Number.isFinite(asNumber) && asNumber > 0 ? asNumber : 1) + optionsPrice;
      return {
        name: str(it.name),
        externalCode: str(it.externalCode) || null,
        quantity,
        unitPriceCents: cents(line / quantity),
        details: [...options, ...(obs ? [obs] : []), ...qtyNote].join("; "),
      };
    });
    if (items.length === 0) throw marketplaceError("MARKETPLACE_REJECTED", "Order without items");
    // orders.total_cents must be positive: a zero or negative platform total becomes 1 cent, with
    // the platform's value on the first item.
    const platformTotal = cents(total.orderAmount);
    const totalCents = platformTotal > 0 ? platformTotal : 1;
    if (platformTotal <= 0) {
      const note = `Total na plataforma: ${brl(platformTotal)}`;
      items[0] = { ...items[0], details: items[0].details ? `${note}; ${items[0].details}` : note };
    }

    const addr = obj(delivery.deliveryAddress);
    const address =
      fulfillment === "entrega"
        ? normalizeAddress({
            street: str(addr.streetName) || str(addr.formattedAddress),
            number: str(addr.streetNumber),
            complement: str(addr.complement),
            reference: str(addr.reference),
            neighborhood: str(addr.neighborhood),
          })
        : null;

    const methods = Array.isArray(payments.methods) ? payments.methods.map(obj) : [];
    const m = methods[0] ?? {};
    const methodName = str(m.method).toUpperCase();
    const isCash = methodName === "CASH";
    const online = str(m.type).toUpperCase() === "ONLINE" || (!isCash && (Number(payments.prepaid) || 0) > 0 && !methods.some((x) => str(x.type).toUpperCase() === "OFFLINE"));
    const method: PlatformOrder["payment"]["method"] = isCash ? "dinheiro" : online ? "online" : "cartao";
    const changeFor = cents(obj(m.cash).changeFor);

    // What the board and the ticket must show (orders.external_info), short and without the raw payload.
    const clip = (v: unknown, max: number) => str(v).replace(/\s+/g, " ").trim().slice(0, max) || null;
    const paymentDetail =
      methods
        .map((x) => {
          const kind = str(x.method).toUpperCase();
          const label = [PAYMENT_NAMES[kind] ?? str(x.method), str(obj(x.card).brand), str(obj(x.wallet).name)]
            .map((part) => part.trim())
            .filter(Boolean)
            .join(" ");
          return methods.length > 1 && label ? `${label} ${brl(cents(x.value))}` : label;
        })
        .filter(Boolean)
        .join(" + ")
        .slice(0, 200) || null;
    const cashMethod = methods.find((x) => str(x.method).toUpperCase() === "CASH");
    const benefits = (Array.isArray(raw.benefits) ? raw.benefits : [])
      .map(obj)
      .map((b) => ({
        label: BENEFIT_LABELS[str(b.target).toUpperCase()] ?? "Desconto",
        valueCents: cents(b.value),
        sponsors: (Array.isArray(b.sponsorshipValues) ? b.sponsorshipValues : [])
          .map(obj)
          .map((s) => ({ name: SPONSOR_NAMES[str(s.name).toUpperCase()] ?? (clip(s.name, 40) || "Outro"), valueCents: cents(s.value) }))
          .filter((s) => s.valueCents > 0),
      }))
      .filter((b) => b.valueCents > 0)
      .slice(0, 10);
    const notes = [clip(raw.extraInfo, 500), clip(obj(raw.takeout).observations, 500)].filter(Boolean).join(" · ");

    const schedule = obj(raw.schedule);
    const scheduledFor =
      str(raw.orderTiming) === "SCHEDULED" && str(schedule.deliveryDateTimeStart)
        ? iso(schedule.deliveryDateTimeStart, now())
        : null;

    return {
      externalId,
      displayId: str(raw.displayId),
      storeId: str(merchant.id),
      createdAt: iso(raw.createdAt, now()),
      scheduledFor,
      fulfillment,
      originalType: orderType,
      externalLogistics: fulfillment === "entrega" && str(delivery.deliveredBy).toUpperCase() === "IFOOD",
      customer: {
        name: str(customer.name),
        phone: str(phone.localizer) ? `${str(phone.number)} ID: ${str(phone.localizer)}` : str(phone.number),
      },
      address,
      items: normalizeItems(items),
      deliveryFeeCents: cents(total.deliveryFee),
      discountCents: cents(total.benefits),
      totalCents,
      payment: { method, changeForCents: method === "dinheiro" && changeFor > 0 ? changeFor : null },
      info: {
        paymentDetail,
        cashDueCents: cashMethod ? cents(cashMethod.value) : null,
        // CPF (11 digits) or CNPJ (14), digits only; anything else is not a document.
        document: /^(\d{11}|\d{14})$/.test(str(customer.documentNumber).replace(/\D/g, "")) ? str(customer.documentNumber).replace(/\D/g, "") : null,
        pickupCode: clip(delivery.pickupCode, 32),
        deliveryNotes: clip(delivery.observations, 500),
        notes: notes || null,
        benefits,
      },
      raw,
    };
  }

  function mapEvent(e: unknown): PlatformEvent | null {
    const ev = obj(e);
    const id = str(ev.id);
    const externalOrderId = str(ev.orderId);
    if (!id || !externalOrderId) return null;
    const meta = obj(ev.metadata);
    const at = iso(ev.createdAt, now());
    const base = { id, storeId: str(ev.merchantId), externalOrderId, at };
    if (DISPUTE_CODES.has(str(ev.fullCode)) || DISPUTE_CODES.has(str(ev.code))) {
      // Only a full cancellation is answered on the board; partial cancellations, refunds and
      // extra time are answered in the iFood portal.
      const disputeId = str(meta.id);
      if (str(meta.action) !== "CANCELLATION" || !disputeId) return { ...base, kind: "other", reason: str(meta.message) || null };
      const reasons = Array.isArray(meta.acceptCancellationReasons) ? meta.acceptCancellationReasons.map(str).filter(Boolean) : [];
      const expires = str(meta.expiresAt);
      const dispute: PlatformDispute = {
        id: disputeId,
        expiresAt: expires && !Number.isNaN(Date.parse(expires)) ? new Date(expires).toISOString() : null,
        acceptReason: reasons[0] ?? null,
      };
      return { ...base, kind: "cancel_requested", reason: str(meta.message) || null, dispute };
    }
    return {
      ...base,
      kind: EVENT_KINDS[str(ev.fullCode)] ?? EVENT_KINDS[str(ev.code)] ?? "other",
      // CAN: CANCEL_REASON / CANCEL_CODE_DESCRIPTION; CARF: CANCELLATION_REQUEST_FAILED_REASON; CAR: details.
      reason:
        str(meta.CANCEL_REASON) ||
        str(meta.CANCEL_CODE_DESCRIPTION) ||
        str(meta.CANCELLATION_REQUEST_FAILED_REASON) ||
        str(meta.details) ||
        str(meta.reason) ||
        null,
    };
  }

  const order = (id: string, tail: string) => `/order/v1.0/orders/${encodeURIComponent(id)}/${tail}`;

  return {
    channel: "ifood",
    async fetchOrder(externalId) {
      const r = await call("GET", `/order/v1.0/orders/${encodeURIComponent(externalId)}`, { notFoundUnavailable: true });
      return mapOrder(r.body);
    },
    async pollEvents(storeIds) {
      if (storeIds.length === 0) return [];
      let r: Awaited<ReturnType<typeof call>>;
      try {
        r = await call("GET", "/events/v1.0/events:polling", { headers: { "x-polling-merchants": storeIds.join(",") } });
      } catch (e) {
        // The owner took the store out of the restaurant's own authorization. Polling a store
        // without authorization again and again is an infraction at iFood (it can block the app),
        // so that connection stops here and the link asks to connect again. Any other 403 (a
        // firewall's) proves nothing; the app's token has nothing to stop.
        const refused = (e as { refusedStores?: unknown } | null)?.refusedStores;
        if (Array.isArray(refused) && storeIds.some((id) => refused.includes(id))) {
          const source = await restaurantAuth();
          if (source?.storeRefused) await source.storeRefused();
        }
        throw e;
      }
      const list = Array.isArray(r.body) ? r.body : [];
      return list.map(mapEvent).filter((e): e is PlatformEvent => e !== null);
    },
    async ackEvents(ids) {
      if (ids.length === 0) return;
      await call("POST", "/events/v1.0/events/acknowledgment", { body: ids.map((id) => ({ id })) });
    },
    async send(action, externalId) {
      // dispatch is only sent for the restaurant's own delivery (status.ts); readyToPickup was
      // queued before it when the order got ready (migration 026), and the queue sends an
      // order's actions in order.
      await call("POST", order(externalId, ACTION_PATHS[action]), action === "dispatch" ? { body: { deliveredBy: "MERCHANT" } } : {});
    },
    async verifyDeliveryCode(externalId, code) {
      // A right code: iFood then concludes the order (CONCLUDED event). The answer is a 200 whose
      // body is {"valid": ...} in the guide and {"success": ...} in the API reference ("confirmed
      // or not"): either one false is a wrong code. A wrong code also comes back as 400 (what iFood
      // answered on the test store) or 422 (the docs): the person types it again. Anything else
      // (404, 409...) stays a platform refusal.
      try {
        const r = await call("POST", order(externalId, "verifyDeliveryCode"), { body: { code } });
        const answer = obj(r.body);
        return answer.valid !== false && answer.success !== false;
      } catch (e) {
        const status = (e as { status?: unknown }).status;
        if (status === 400 || status === 422) return false;
        throw e;
      }
    },
    async cancellationReasons(externalId) {
      const r = await call("GET", order(externalId, "cancellationReasons"));
      const body = obj(r.body);
      const list = Array.isArray(body.reasons) ? body.reasons : Array.isArray(r.body) ? r.body : [];
      return list
        .map((x) => {
          const o = obj(x);
          return { code: str(o.code) || str(o.cancelCodeId), label: str(o.description) };
        })
        .filter((x) => x.code);
    },
    async requestCancel(externalId, code, reason) {
      // API reference (POST /orders/{id}/requestCancellation): {"reason", "cancellationCode"}. The
      // live API refuses a body without cancellationCode (400 "Field 'cancellationCode' is
      // required"), whatever the guide's {"reason": "<code>"} example says. reason is the text of
      // the reason picked on the board (the platform's own label for that code).
      await call("POST", order(externalId, "requestCancellation"), { body: { reason, cancellationCode: code } });
    },
    async answerCancelRequest(_externalId, accept, dispute) {
      const path = `/order/v1.0/disputes/${encodeURIComponent(dispute.id)}/${accept ? "accept" : "reject"}`;
      const body = accept ? (dispute.acceptReason ? { reason: dispute.acceptReason } : {}) : { reason: REJECT_REASON };
      await call("POST", path, { body });
    },
    // Events polling, not the Merchant API (not homologated for this app). iFood answers 403
    // { unauthorizedMerchants } for a store that did not authorize the app. A token issued before the
    // store approved does not see it yet ("se o acesso foi aprovado recentemente, gere um novo token"),
    // so this check, and only this one, renews the token once on 403. Nothing is acknowledged here.
    async checkStoreAccess(storeId) {
      try {
        await call("GET", "/events/v1.0/events:polling", { headers: { "x-polling-merchants": storeId }, renewTokenOn403: true });
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === "MARKETPLACE_REJECTED") return false;
        throw e;
      }
    },
    parseWebhook(body) {
      const list = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
      return list.map(mapEvent).filter((e): e is PlatformEvent => e !== null);
    },
  };
}
