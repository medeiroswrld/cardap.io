import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import { loader } from "./lib/ts-loader.mjs";

const load = loader();
const sig = load("src/lib/marketplaces/signature.ts");
const st = load("src/lib/marketplaces/status.ts");
const nm = load("src/lib/marketplaces/normalize.ts");
const json = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

const hmac = (body, secret) => crypto.createHmac("sha256", secret).update(body).digest("hex");

test("verifySignature accepts a valid signature for both schemes", () => {
  const body = '{"a":1}';
  for (const scheme of ["ifood", "99food"]) {
    assert.equal(sig.verifySignature(body, hmac(body, "s3cret"), "s3cret", scheme), true);
  }
});

test("verifySignature accepts the iFood documentation example (Events > Validação de assinatura)", () => {
  const body =
    '{"code":"PLC","createdAt":"2023-02-20T18:19:03.20162269Z","fullCode":"PLACED","id":"a38ba215-f949-4b2c-982a-0582a9d0c10e","merchantId":"cad65e8f-6fc6-438a-b159-e64a902a6b9a","orderId":"2c97e104-35ed-4c18-85d7-854a40b6b9e3"}';
  const doc = "6f9ed23a7b505a3b6907c5f6eb2ad1b056fbf35a643d365a9a072ed7aabca153";
  assert.equal(sig.verifySignature(body, doc, "dummysecret", "ifood"), true);
  assert.equal(sig.verifySignature(body, doc, "othersecret", "ifood"), false);
});

test("verifySignature rejects invalid, altered, wrong-secret, missing and odd-length headers", () => {
  const body = '{"a":1}';
  const good = hmac(body, "s3cret");
  assert.equal(sig.verifySignature(body, "0".repeat(64), "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body + " ", good, "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body, good, "other", "ifood"), false);
  assert.equal(sig.verifySignature(body, null, "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body, "", "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body, good.slice(0, 10), "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body, "zz" + good.slice(2), "s3cret", "ifood"), false);
  assert.equal(sig.verifySignature(body, good, "", "ifood"), false);
});

test("verifySignature tolerates case and a sha256= prefix", () => {
  const body = "x";
  const good = hmac(body, "k");
  assert.equal(sig.verifySignature(body, good.toUpperCase(), "k", "99food"), true);
  assert.equal(sig.verifySignature(body, "sha256=" + good, "k", "99food"), true);
});

const addr = (over = {}) => ({ street: "Rua das Flores", number: "10", complement: "", reference: "", neighborhood: "Centro", ...over });

test("normalizeAddress: short street, empty number, truncation", () => {
  assert.equal(nm.normalizeAddress(addr({ street: "R" })).street, "Endereço: R");
  assert.equal(nm.normalizeAddress(addr({ street: "Av" })).street, "Endereço: Av");
  assert.equal(nm.normalizeAddress(addr({ street: "Rua" })).street, "Rua");
  assert.equal(nm.normalizeAddress(addr({ number: "  " })).number, "s/n");
  const long = nm.normalizeAddress(addr({
    street: "a".repeat(300), number: "9".repeat(40), complement: "c".repeat(200),
    reference: "r".repeat(400), neighborhood: "n".repeat(300),
  }));
  assert.equal(long.street.length, 150);
  assert.equal(long.number.length, 20);
  assert.equal(long.complement.length, 80);
  assert.equal(long.reference.length, 150);
  assert.ok(long.neighborhood.length <= 80);
  // A short street that gets the prefix is still within the column limit.
  assert.ok(nm.normalizeAddress(addr({ street: "x" })).street.length <= 150);
});

const item = (over = {}) => ({ name: "Pizza", externalCode: null, quantity: 1, unitPriceCents: 1000, details: "", ...over });

test("normalizeItems: quantity above 20 splits into rows of at most 20", () => {
  const rows = nm.normalizeItems([item({ quantity: 45 })]);
  assert.deepEqual(rows.map((r) => r.quantity), [20, 20, 5]);
  assert.deepEqual(nm.normalizeItems([item({ quantity: 20 })]).map((r) => r.quantity), [20]);
  assert.deepEqual(nm.normalizeItems([item({ quantity: 21 })]).map((r) => r.quantity), [20, 1]);
});

test("normalizeItems: zero price becomes 1 cent and flags the details", () => {
  const [a, b] = nm.normalizeItems([item({ unitPriceCents: 0 }), item({ unitPriceCents: 0, details: "sem cebola" })]);
  assert.equal(a.unitPriceCents, 1);
  assert.equal(a.details, "(item grátis)");
  assert.equal(b.details, "sem cebola (item grátis)");
});

test("normalizeItems: truncates long details and names, keeps totals untouched", () => {
  const [r] = nm.normalizeItems([item({ name: "n".repeat(500), details: "d".repeat(2000) })]);
  assert.ok(r.name.length <= 120);
  assert.ok(r.details.length <= 1000);
  const [z] = nm.normalizeItems([item({ unitPriceCents: 0, details: "d".repeat(2000) })]);
  assert.ok(z.details.length <= 1000);
  assert.ok(z.details.endsWith("(item grátis)"));
  assert.equal(nm.normalizeItems([item({ unitPriceCents: 777 })])[0].unitPriceCents, 777);
});

test("the odd fixture normalizes to order-odd.normalized.json", () => {
  const input = json("tests/fixtures/ifood/order-odd.input.json");
  const expected = json("tests/fixtures/ifood/order-odd.normalized.json");
  assert.deepEqual(nm.normalizeAddress(input.address), expected.address);
  assert.deepEqual(nm.normalizeItems(input.items), expected.items);
});

test("outboxAction mirrors apply_order_transition", () => {
  const own = { fulfillment: "entrega", externalLogistics: false };
  const ext = { fulfillment: "entrega", externalLogistics: true };
  const pickup = { fulfillment: "retirada", externalLogistics: false };
  assert.equal(st.outboxAction("recebido", own), "confirm");
  assert.equal(st.outboxAction("em_preparo", own), "start_preparation");
  assert.equal(st.outboxAction("pronto", pickup), "ready");
  assert.equal(st.outboxAction("pronto", ext), "ready");
  // 026: the restaurant's own delivery also notifies ready (iFood: readyToPickup before dispatch).
  assert.equal(st.outboxAction("pronto", own), "ready");
  assert.equal(st.outboxAction("saiu_para_entrega", own), "dispatch");
  assert.equal(st.outboxAction("saiu_para_entrega", ext), null);
  assert.equal(st.outboxAction("saiu_para_entrega", pickup), "dispatch");
  for (const s of ["aguardando_aceite", "entregue", "cancelado", "xyz"]) assert.equal(st.outboxAction(s, own), null);
});

const T0 = "2026-12-18T12:00:00.000Z";
const after = (sec) => new Date(new Date(T0).getTime() + sec * 1000);

test("deadlines: 8 minutes to accept, auto-accept at 6", () => {
  assert.equal(st.acceptDeadline(T0, "ifood").toISOString(), after(480).toISOString());
  assert.equal(st.acceptDeadline(T0, "99food").toISOString(), after(480).toISOString());
  assert.equal(st.autoAcceptAt(T0).toISOString(), after(360).toISOString());
});

test("deadlineState: warning at 3 minutes left or less, expired at the deadline", () => {
  const d = st.acceptDeadline(T0, "ifood");
  assert.equal(st.deadlineState(after(299), d), "ok"); // 4:59
  assert.equal(st.deadlineState(after(300), d), "warning"); // 5:00 -> 3:00 left
  assert.equal(st.deadlineState(after(479), d), "warning");
  assert.equal(st.deadlineState(after(480), d), "expired"); // 8:00
  assert.equal(st.deadlineState(after(600), d), "expired");
});

// ---- iFood adapter (fake fetch; fixtures are derived, see tests/fixtures/ifood/*.raw.json) ----
const ifoodMod = load("src/lib/marketplaces/ifood.ts");
const adapterMod = load("src/lib/marketplaces/adapter.ts");
const FX = "tests/fixtures/ifood/";
const strip = (o) => {
  const c = { ...o };
  delete c._derived;
  return c;
};
const res = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (body === undefined ? "" : JSON.stringify(body)),
});

function makeFake(routes, clock = { t: 1_000_000 }) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? "GET", path: u.pathname, headers: init.headers ?? {}, body: init.body });
    if (u.pathname === "/authentication/v1.0/oauth/token") {
      return res(200, { accessToken: `tok-${calls.filter((c) => c.path === u.pathname).length}`, expiresIn: 3600 });
    }
    const key = `${init.method ?? "GET"} ${u.pathname}`;
    const r = routes[key];
    if (!r) throw new Error("no route " + key);
    return typeof r === "function" ? r(init) : r;
  };
  const adapter = ifoodMod.createIfoodAdapter({
    fetch,
    env: { IFOOD_CLIENT_ID: "cid-" + Math.random(), IFOOD_CLIENT_SECRET: "sec", IFOOD_API_URL: "https://api.test" },
    now: () => clock.t,
  });
  return { adapter, calls, clock };
}

const codeOf = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
};

test("ifood: token is cached across calls and renewed only once expired (not ahead of time)", async () => {
  const { adapter, calls, clock } = makeFake({ "GET /order/v1.0/orders/x": res(200, strip(json(FX + "order-own.raw.json"))) });
  await adapter.fetchOrder("x");
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 1);
  assert.equal(calls.find((c) => c.path.includes("orders")).headers.Authorization, "Bearer tok-1");
  clock.t += (3600 - 1) * 1000;
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 1);
  clock.t += 2000;
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 2);
});

for (const name of ["own", "ifood-logistics", "takeout", "scheduled", "cash", "odd", "weighed"]) {
  test(`ifood: fetchOrder maps order-${name} to its normalized order`, async () => {
    const raw = json(`${FX}order-${name}.raw.json`);
    assert.ok(raw._derived);
    const { adapter } = makeFake({ [`GET /order/v1.0/orders/${raw.id}`]: res(200, raw) });
    const order = await adapter.fetchOrder(raw.id);
    const { raw: gotRaw, ...rest } = order;
    const expected = json(`${FX}order-${name}.normalized.json`);
    delete expected.raw; // raw ignored: the mapper stores the platform payload
    assert.deepEqual(rest, expected);
    assert.equal(gotRaw.id, raw.id);
  });
}

test("ifood: odd fixture matches the fixed normalized fixture (raw ignored)", () => {
  const { raw, ...fixed } = json(FX + "order-odd.normalized.json");
  assert.equal(raw.id, json(FX + "order-odd.raw.json").id);
  assert.ok(fixed.items.length === 3);
});

test("ifood: odd quantities are kept (rounded up, original noted), missing logistics flag is false, change only for cash", async () => {
  const base = strip(json(FX + "order-own.raw.json"));
  const item0 = { ...base.items[0], options: [], optionsPrice: 0, observations: "", unitPrice: 10 };
  for (const [q, quantity, note, unitPriceCents] of [
    [0, 1, "Qtd. original: 0,000", 1000],
    [1.5, 2, "Qtd. original: 1,500", 750],
    [0.35, 1, "Qtd. original: 0,350", 350],
    [-2, 1, "Qtd. original: -2,000", 1000],
    ["2", 2, null, 1000],
    [null, 1, "Qtd. original: null", 1000],
  ]) {
    const odd = { ...base, items: [{ ...item0, quantity: q }] };
    const { adapter } = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, odd) });
    const [it] = (await adapter.fetchOrder("o-own-1")).items;
    assert.equal(it.quantity, quantity, String(q));
    assert.equal(it.unitPriceCents, unitPriceCents, String(q));
    assert.equal(it.details, note ?? "", String(q));
  }
  const nologi = { ...base, delivery: { ...base.delivery, deliveredBy: undefined } };
  const f = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, nologi) });
  assert.equal((await f.adapter.fetchOrder("o-own-1")).externalLogistics, false);
  const card = { ...base, payments: { methods: [{ value: 57, type: "OFFLINE", method: "CREDIT", cash: { changeFor: 100 } }] } };
  const g = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, card) });
  const o = await g.adapter.fetchOrder("o-own-1");
  assert.deepEqual(o.payment, { method: "cartao", changeForCents: null });
});

test("ifood: pollEvents sends merchants header, parses events; ack posts ids", async () => {
  const poll = json(FX + "events-poll.json");
  const f = makeFake({
    "GET /events/v1.0/events:polling": res(200, poll.events),
    "POST /events/v1.0/events/acknowledgment": res(202),
  });
  const evs = await f.adapter.pollEvents(["m-1", "m-2"]);
  const call = f.calls.find((c) => c.path.endsWith("polling"));
  assert.equal(call.headers["x-polling-merchants"], "m-1,m-2");
  assert.deepEqual(evs.map((e) => e.kind), ["placed", "confirmed", "cancel_requested", "other"]);
  assert.deepEqual(evs[2], {
    id: "ev-3", storeId: "m-1", externalOrderId: "o-own-1", at: "2026-12-02T12:05:00.000Z",
    kind: "cancel_requested", reason: "Cliente desistiu",
    dispute: { id: "dsp-1", expiresAt: "2026-12-02T12:12:00.000Z", acceptReason: "CUSTOMER_REQUEST" },
  });
  await f.adapter.ackEvents(["ev-1", "ev-2"]);
  const ack = f.calls.find((c) => c.path.endsWith("acknowledgment"));
  assert.deepEqual(JSON.parse(ack.body), [{ id: "ev-1" }, { id: "ev-2" }]);
  const empty = makeFake({ "GET /events/v1.0/events:polling": res(204) });
  assert.deepEqual(await empty.adapter.pollEvents(["m-1"]), []);
  assert.deepEqual(await empty.adapter.pollEvents([]), []);
});

test("ifood: parseWebhook maps codes to kinds, unknown to other, skips junk", () => {
  const { adapter } = makeFake({});
  const mk = (code, extra = {}) => ({ id: "e" + code, code, orderId: "o", merchantId: "m", createdAt: "2026-12-02T12:00:00Z", ...extra });
  const kinds = Object.fromEntries(
    ["PLC", "CFM", "PRS", "RTP", "DSP", "CON", "CAN", "CAR", "CARF", "HSS", "ZZZ"].map((c) => [c, adapter.parseWebhook([mk(c)])[0].kind]),
  );
  assert.deepEqual(kinds, {
    PLC: "placed", CFM: "confirmed", PRS: "preparing", RTP: "ready", DSP: "dispatched", CON: "concluded", CAN: "cancelled",
    CAR: "other", CARF: "cancel_request_closed", HSS: "cancel_request_settled", ZZZ: "other",
  });
  assert.equal(adapter.parseWebhook(mk("PLC")).length, 1); // single object
  // Documented metadata keys (Order > Eventos de pedido).
  assert.equal(adapter.parseWebhook([mk("CAN", { metadata: { CANCEL_CODE: "501", CANCEL_REASON: "Loja fechada" } })])[0].reason, "Loja fechada");
  assert.equal(adapter.parseWebhook([mk("CAN", { metadata: { CANCEL_CODE_DESCRIPTION: "Sem entregador" } })])[0].reason, "Sem entregador");
  assert.equal(adapter.parseWebhook([mk("CARF", { metadata: { CANCELLATION_REQUEST_FAILED_REASON: "Pedido já saiu" } })])[0].reason, "Pedido já saiu");
  // KEEPALIVE has no orderId: not an order event.
  assert.deepEqual(adapter.parseWebhook({ code: "KEEPALIVE", fullCode: "KEEPALIVE", id: "k" }), []);
  assert.deepEqual(adapter.parseWebhook(null), []);
  assert.deepEqual(adapter.parseWebhook([{ code: "PLC" }, 5]), []);
});

test("ifood: a customer's full-cancellation dispute is answerable; other disputes are noted only", () => {
  const { adapter } = makeFake({});
  const hsd = (metadata) => ({ id: "h1", code: "HSD", fullCode: "HANDSHAKE_DISPUTE", orderId: "o", merchantId: "m", createdAt: "2026-12-02T12:00:00Z", metadata });
  const [full] = adapter.parseWebhook([hsd({ id: "d1", action: "CANCELLATION", message: "Comida fria", expiresAt: "2026-12-02T12:07:00Z", acceptCancellationReasons: ["PRODUCT_QUALITY"] })]);
  assert.equal(full.kind, "cancel_requested");
  assert.equal(full.reason, "Comida fria");
  assert.deepEqual(full.dispute, { id: "d1", expiresAt: "2026-12-02T12:07:00.000Z", acceptReason: "PRODUCT_QUALITY" });
  const [noReasons] = adapter.parseWebhook([hsd({ id: "d2", action: "CANCELLATION", expiresAt: "nope" })]);
  assert.deepEqual(noReasons.dispute, { id: "d2", expiresAt: null, acceptReason: null });
  for (const action of ["PARTIAL_CANCELLATION", "PROPOSED_AMOUNT_REFUND", "PROPOSED_ADDITIONAL_TIME"]) {
    const [e] = adapter.parseWebhook([hsd({ id: "d3", action, message: "x" })]);
    assert.equal(e.kind, "other", action);
    assert.equal(e.dispute, undefined);
  }
  assert.equal(adapter.parseWebhook([hsd({ action: "CANCELLATION" })])[0].kind, "other"); // no dispute id
  assert.deepEqual(adapter.parseWebhook(null), []);
  assert.deepEqual(adapter.parseWebhook([{ code: "PLC" }, 5]), []);
});

test("ifood: send hits the right path per action", async () => {
  const paths = { confirm: "confirm", start_preparation: "startPreparation", ready: "readyToPickup", dispatch: "dispatch" };
  const routes = Object.fromEntries(Object.values(paths).map((p) => [`POST /order/v1.0/orders/o1/${p}`, res(202)]));
  const f = makeFake(routes);
  for (const [action, p] of Object.entries(paths)) {
    await f.adapter.send(action, "o1");
    assert.equal(f.calls.at(-1).path, `/order/v1.0/orders/o1/${p}`);
    // Own delivery only (Order > Endpoints): dispatch says who delivers.
    assert.deepEqual(f.calls.at(-1).body ? JSON.parse(f.calls.at(-1).body) : undefined, action === "dispatch" ? { deliveredBy: "MERCHANT" } : undefined);
  }
});

test("ifood: cancellation helpers", async () => {
  const f = makeFake({
    "GET /order/v1.0/orders/o1/cancellationReasons": res(200, { reasons: [{ code: "501", description: "Falta de item" }, { description: "sem código" }] }),
    "GET /order/v1.0/orders/o2/cancellationReasons": res(200, [{ cancelCodeId: "503", description: "Antigo" }]),
    "POST /order/v1.0/orders/o1/requestCancellation": res(202, { status: "ACCEPTED" }),
    "POST /order/v1.0/disputes/d1/accept": res(201, { id: "s1", status: "ACCEPTED", disputeId: "d1" }),
    "POST /order/v1.0/disputes/d1/reject": res(201, { id: "s2", status: "REJECTED", disputeId: "d1" }),
  });
  assert.deepEqual(await f.adapter.cancellationReasons("o1"), [{ code: "501", label: "Falta de item" }]);
  assert.deepEqual(await f.adapter.cancellationReasons("o2"), [{ code: "503", label: "Antigo" }]);
  await f.adapter.requestCancel("o1", "501", "Falta de item");
  // The live API requires cancellationCode (400 "Field 'cancellationCode' is required" without it).
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { reason: "Falta de item", cancellationCode: "501" });
  await f.adapter.answerCancelRequest("o1", true, { id: "d1", acceptReason: "CUSTOMER_REQUEST" });
  assert.equal(f.calls.at(-1).path, "/order/v1.0/disputes/d1/accept");
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { reason: "CUSTOMER_REQUEST" });
  await f.adapter.answerCancelRequest("o1", true, { id: "d1", acceptReason: null });
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), {});
  await f.adapter.answerCancelRequest("o1", false, { id: "d1", acceptReason: "CUSTOMER_REQUEST" });
  assert.equal(f.calls.at(-1).path, "/order/v1.0/disputes/d1/reject");
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { reason: "UNKNOWN_ISSUE" });
});

test("ifood: 4xx is MARKETPLACE_REJECTED with platform message; 5xx/network is MARKETPLACE_UNAVAILABLE", async () => {
  const f = makeFake({
    "POST /order/v1.0/orders/a/confirm": res(400, { error: { code: "X", message: "Pedido já confirmado" } }),
    "POST /order/v1.0/orders/b/confirm": res(502),
    "POST /order/v1.0/orders/c/confirm": () => {
      throw new TypeError("fetch failed");
    },
    "POST /order/v1.0/orders/d/confirm": res(429),
  });
  const a = await codeOf(f.adapter.send("confirm", "a"));
  assert.equal(a.code, "MARKETPLACE_REJECTED");
  assert.equal(a.message, "MARKETPLACE_REJECTED");
  assert.equal(a.platformMessage, "Pedido já confirmado");
  assert.equal((await codeOf(f.adapter.send("confirm", "b"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal((await codeOf(f.adapter.send("confirm", "c"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal((await codeOf(f.adapter.send("confirm", "d"))).code, "MARKETPLACE_UNAVAILABLE");
});

test("ifood: missing env is MARKETPLACE_UNAVAILABLE; secrets never in errors", async () => {
  const a = ifoodMod.createIfoodAdapter({ fetch: async () => res(200, {}), env: {}, now: () => 0 });
  assert.equal((await codeOf(a.fetchOrder("x"))).code, "MARKETPLACE_UNAVAILABLE");
});

test("getAdapter: ifood adapter, 99food throws MARKETPLACE_UNAVAILABLE", async () => {
  assert.equal(adapterMod.getAdapter("ifood").channel, "ifood");
  const n = adapterMod.getAdapter("99food");
  assert.equal(n.channel, "99food");
  assert.equal((await codeOf(n.fetchOrder("x"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.throws(() => n.parseWebhook({}), { code: "MARKETPLACE_UNAVAILABLE" });
});

function customAdapter(handler, env = {}, clock = { t: 1_000_000 }) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? "GET", path: u.pathname, headers: init.headers ?? {} });
    return handler(u.pathname, calls);
  };
  const adapter = ifoodMod.createIfoodAdapter({
    fetch,
    env: { IFOOD_CLIENT_ID: "cid-" + Math.random(), IFOOD_CLIENT_SECRET: "sec-1", IFOOD_API_URL: "https://api.test", ...env },
    now: () => clock.t,
  });
  return { adapter, calls };
}
const TOKEN = "/authentication/v1.0/oauth/token";
const nTokens = (calls) => calls.filter((c) => c.path === TOKEN).length;

test("ifood: unknown orderType maps to retirada and keeps originalType", async () => {
  const raw = { ...strip(json(FX + "order-takeout.raw.json")), orderType: "INDOOR" };
  const { adapter } = makeFake({ "GET /order/v1.0/orders/o-take-1": res(200, raw) });
  const o = await adapter.fetchOrder("o-take-1");
  assert.equal(o.fulfillment, "retirada");
  assert.equal(o.originalType, "INDOOR");
  assert.equal(o.address, null);
  assert.equal(o.externalLogistics, false);
});

test("ifood: zero or negative total becomes 1 cent with the platform value noted; only no id or no items are refused", async () => {
  const base = strip(json(FX + "order-own.raw.json"));
  for (const [amount, note] of [[0, "Total na plataforma: R$ 0,00"], [-1.5, "Total na plataforma: -R$ 1,50"]]) {
    const { adapter } = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, { ...base, total: { ...base.total, orderAmount: amount } }) });
    const o = await adapter.fetchOrder("o-own-1");
    assert.equal(o.totalCents, 1);
    assert.ok(o.items[0].details.startsWith(note), o.items[0].details);
  }
  const ok = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, base) });
  const normal = await ok.adapter.fetchOrder("o-own-1");
  assert.ok(!normal.items[0].details.includes("Total na plataforma"));
  const noItems = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, { ...base, items: [] }) });
  const e = await codeOf(noItems.adapter.fetchOrder("o-own-1"));
  assert.equal(e?.code, "MARKETPLACE_REJECTED");
  assert.equal(e.platformMessage, "Order without items");
});

test("ifood: empty or invalid order body is a clear MARKETPLACE_REJECTED", async () => {
  for (const body of [undefined, [], { foo: 1 }]) {
    const { adapter } = makeFake({ "GET /order/v1.0/orders/x": res(200, body) });
    const e = await codeOf(adapter.fetchOrder("x"));
    assert.equal(e.code, "MARKETPLACE_REJECTED");
    assert.equal(e.platformMessage, "Malformed order payload");
  }
});

test("ifood: 401 on an authenticated call clears the token and retries once", async () => {
  let orderCalls = 0;
  const { adapter, calls } = customAdapter((path) => {
    if (path === TOKEN) return res(200, { accessToken: `tok-${nTokens(calls)}`, expiresIn: 3600 });
    orderCalls++;
    return orderCalls === 1 ? res(401, { message: "expired" }) : res(202);
  });
  await adapter.send("confirm", "o1");
  assert.equal(nTokens(calls), 2);
  assert.equal(calls.at(-1).headers.Authorization, "Bearer tok-2");
});

test("ifood: persistent 401 is MARKETPLACE_UNAVAILABLE after exactly one retry", async () => {
  const { adapter, calls } = customAdapter((path) =>
    path === TOKEN ? res(200, { accessToken: "t", expiresIn: 3600 }) : res(401, { message: "nope" }),
  );
  const e = await codeOf(adapter.send("confirm", "o1"));
  assert.equal(e.code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(calls.filter((c) => c.path !== TOKEN).length, 2);
});

test("ifood: 401/403 from the token endpoint is UNAVAILABLE, so checkStoreAccess does not report no access", async () => {
  for (const status of [401, 403]) {
    const { adapter } = customAdapter((path) => (path === TOKEN ? res(status, { message: "bad credentials" }) : res(200, {})));
    assert.equal((await codeOf(adapter.checkStoreAccess("m-1"))).code, "MARKETPLACE_UNAVAILABLE");
    assert.equal((await codeOf(adapter.send("confirm", "o1"))).code, "MARKETPLACE_UNAVAILABLE");
  }
});

test("ifood: a changed client secret fetches a new token", async () => {
  const clock = { t: 1_000_000 };
  const handler = (path, calls) => (path === TOKEN ? res(200, { accessToken: "t" + calls.length, expiresIn: 3600 }) : res(202));
  const clientId = "cid-shared-" + Math.random();
  const a = customAdapter(handler, { IFOOD_CLIENT_ID: clientId, IFOOD_CLIENT_SECRET: "sec-A" }, clock);
  const b = customAdapter(handler, { IFOOD_CLIENT_ID: clientId, IFOOD_CLIENT_SECRET: "sec-B" }, clock);
  const c = customAdapter(handler, { IFOOD_CLIENT_ID: clientId, IFOOD_CLIENT_SECRET: "sec-A" }, clock);
  await a.adapter.send("confirm", "o1");
  await b.adapter.send("confirm", "o1");
  await c.adapter.send("confirm", "o1");
  assert.equal(nTokens(a.calls), 1);
  assert.equal(nTokens(b.calls), 1); // different secret: not served from A's cache
  assert.equal(nTokens(c.calls), 0); // same secret: cache hit
});

test("ifood: store access is checked with Events polling and renews the token once on 403", async () => {
  // The Fome Play app is homologated for Order and Events only: the portal marks Merchant as
  // "Módulo não homologado", so the check polls with x-polling-merchants instead of calling the
  // Merchant API. iFood answers 403 { unauthorizedMerchants } for a store that did not authorize
  // the app, and a token issued before the store approved does not see it ("se o acesso foi
  // aprovado recentemente, gere um novo token"): the check renews the token once on 403.
  const f = makeFake({
    "GET /events/v1.0/events:polling": (init) => {
      const store = init.headers["x-polling-merchants"];
      if (store === "down") return res(503);
      if (store === "ok") return res(204);
      if (store === "late" && init.headers.Authorization !== "Bearer tok-1") return res(204);
      return res(403, { unauthorizedMerchants: [store] });
    },
    "POST /order/v1.0/orders/o9/confirm": res(403, { message: "forbidden" }),
  });
  const nTokens = () => f.calls.filter((c) => c.path === TOKEN).length;
  assert.equal(await f.adapter.checkStoreAccess("late"), true); // tok-1 is older than the approval
  assert.equal(nTokens(), 2);
  assert.equal(await f.adapter.checkStoreAccess("ok"), true); // reuses tok-2
  assert.equal(nTokens(), 2);
  assert.equal(await f.adapter.checkStoreAccess("no"), false); // still 403 with a new token: no access
  assert.equal(nTokens(), 3);
  assert.equal((await codeOf(f.adapter.checkStoreAccess("down")))?.code, "MARKETPLACE_UNAVAILABLE");
  const polls = f.calls.filter((c) => c.path === "/events/v1.0/events:polling");
  assert.deepEqual(polls.map((c) => c.headers["x-polling-merchants"]), ["late", "late", "ok", "no", "no", "down"]);
  assert.ok(f.calls.every((c) => !c.path.startsWith("/merchant/")));
  // Only the store check renews the token on 403: an action that gets 403 is rejected as before.
  assert.equal((await codeOf(f.adapter.send("confirm", "o9")))?.code, "MARKETPLACE_REJECTED");
  assert.equal(nTokens(), 3);
});

test("ifood: concurrent first calls share one token request; failure clears it", async () => {
  let fail = true;
  const { adapter, calls } = customAdapter(async (path) => {
    if (path === TOKEN) {
      await new Promise((r) => setTimeout(r, 5));
      return fail ? res(500) : res(200, { accessToken: "t", expiresIn: 3600 });
    }
    return res(202);
  });
  const bad = await Promise.all([codeOf(adapter.send("confirm", "a")), codeOf(adapter.send("confirm", "b"))]);
  assert.deepEqual(bad.map((e) => e.code), ["MARKETPLACE_UNAVAILABLE", "MARKETPLACE_UNAVAILABLE"]);
  assert.equal(nTokens(calls), 1);
  fail = false;
  await Promise.all([adapter.send("confirm", "a"), adapter.send("confirm", "b")]);
  assert.equal(nTokens(calls), 2);
});

test("ifood: client secret and access token never appear in thrown errors", async () => {
  const secret = "super-secret-value-xyz";
  const accessToken = "access-token-value-abc";
  const leak = `echo ${secret} ${accessToken}`;
  const scenarios = [
    (path) => (path === TOKEN ? res(401, { message: leak }) : res(200, {})),
    (path) => (path === TOKEN ? res(200, { accessToken, expiresIn: 3600 }) : res(400, { message: "Pedido inválido" })),
    (path) => (path === TOKEN ? res(200, { accessToken, expiresIn: 3600 }) : res(500, { message: leak })),
    (path) => (path === TOKEN ? res(200, { accessToken, expiresIn: 3600 }) : res(401, { message: leak })),
  ];
  for (const handler of scenarios) {
    const { adapter } = customAdapter(handler, { IFOOD_CLIENT_SECRET: secret });
    const errs = [await codeOf(adapter.send("confirm", "o1")), await codeOf(adapter.fetchOrder("o1"))];
    for (const e of errs) {
      assert.ok(e);
      for (const text of [e.message, e.platformMessage ?? "", String(e)]) {
        assert.ok(!text.includes(secret) && !text.includes(accessToken), text);
      }
    }
  }
});

// --- Processing services (process.ts) with an in-memory db and adapter ---
const proc = load("src/lib/marketplaces/process.ts");

function fakeDb({ links = [{ restaurantId: "r1", channel: "ifood", storeId: "m-1" }], now = () => new Date("2026-12-18T12:00:00.000Z") } = {}) {
  const events = new Map(); // `${channel}:${id}` -> { channel, event, processed, error }
  const orders = new Map(); // `${channel}:${externalId}` -> { id, status, syncError, restaurantId }
  const outbox = [];
  const touched = [];
  const finished = [];
  const claims = new Set();
  let n = 0;
  const sqlError = (code) => new Error(code);
  return {
    events, orders, outbox, touched, finished, links, claims,
    async insertEvents(channel, list) {
      const fresh = [];
      for (const e of list) {
        const key = `${channel}:${e.id}`;
        if (events.has(key)) continue;
        events.set(key, { channel, event: e, processed: false, error: null, receivedAt: new Date() });
        fresh.push(e.id);
      }
      for (const s of new Set(list.filter((e) => fresh.includes(e.id)).map((e) => e.storeId))) touched.push(`${channel}:${s}`);
      return fresh;
    },
    async markEvent(channel, id, error) {
      const row = events.get(`${channel}:${id}`);
      row.processed = true;
      row.error = error;
    },
    async pendingEvents(channel, storeIds, since) {
      return [...events.values()]
        .filter((r) => r.channel === channel && !r.processed && (storeIds.includes(r.event.storeId) || !r.event.storeId) && r.receivedAt >= since)
        .map((r) => r.event);
    },
    async pendingPlaced(before, since, limit) {
      return [...events.values()]
        .filter((r) => r.event.kind === "placed" && !r.processed && r.receivedAt >= since && r.receivedAt <= before)
        .slice(0, limit)
        .map((r) => ({ channel: r.channel, event: r.event }));
    },

    async createPlatformOrder(channel, storeIn, order) {
      // Like SQL: the event's store, else the order's own.
      const store = storeIn || order.storeId;
      const link = links.find((l) => l.channel === channel && l.storeId === store);
      if (!link) throw sqlError("STORE_NOT_LINKED");
      const key = `${channel}:${order.externalId}`;
      if (orders.has(key)) return { id: orders.get(key).id, created: false };
      const id = "o" + ++n;
      orders.set(key, { id, status: "aguardando_aceite", createdAt: order.createdAt, syncError: null, channel, externalId: order.externalId, restaurantId: link.restaurantId });
      if (this.autoAcceptOnCreate) {
        orders.get(key).status = "recebido";
        outbox.push({ id: "ob" + ++n, orderId: id, channel, action: "confirm", payload: {}, externalId: order.externalId, done: false, error: null, due: true });
      }
      return { id, created: true };
    },
    async markDeliveryCodeRequired(channel, externalId) {
      const o = orders.get(`${channel}:${externalId}`);
      if (!o) throw sqlError("NOT_FOUND");
      o.deliveryCodeRequired = true;
    },
    async applyPlatformEvent(channel, externalId, kind) {
      const o = orders.get(`${channel}:${externalId}`);
      if (!o) throw sqlError("NOT_FOUND");
      if (kind === "cancelled") {
        if (o.status === "cancelado") return { applied: false };
        o.status = "cancelado";
        return { applied: true };
      }
      if (kind === "confirmed" && o.status === "aguardando_aceite") {
        o.status = "recebido";
        return { applied: true };
      }
      return { applied: false };
    },
    async dueAutoAccept(limit, restaurantId) {
      return [...orders.values()]
        .filter((o) => o.status === "aguardando_aceite" && now() - new Date(o.createdAt) >= 6 * 60_000)
        .filter((o) => !restaurantId || o.restaurantId === restaurantId)
        .map((o) => o.id);
    },
    async autoAccept(id) {
      const o = [...orders.values()].find((x) => x.id === id);
      if (!o || o.status !== "aguardando_aceite") return false;
      o.status = "recebido";
      o.autoAccepted = true;
      outbox.push({ id: "ob" + ++n, orderId: o.id, channel: o.channel, action: "confirm", payload: {}, externalId: o.externalId, done: false, error: null, due: true });
      return true;
    },
    async claimOutbox(limit, orderId, restaurantId) {
      const restaurantOf = (r) => [...orders.values()].find((o) => o.id === r.orderId)?.restaurantId;
      const due = outbox
        .filter((r) => !r.done && r.due)
        .filter((r) => !orderId || r.orderId === orderId)
        .filter((r) => !restaurantId || restaurantOf(r) === restaurantId)
        .slice(0, limit);
      for (const r of due) r.due = false; // backoff: claimed rows wait for the next try
      return due.map((r) => ({ id: r.id, channel: r.channel, action: r.action, payload: r.payload, externalId: r.externalId, restaurantId: restaurantOf(r) }));
    },
    async outboxDone(id, error, rejected = false) {
      const r = outbox.find((x) => x.id === id);
      r.error = error;
      r.rejected = rejected;
      r.done = error === null;
      const o = [...orders.values()].find((x) => x.id === r.orderId);
      o.syncError = error ?? (outbox.find((x) => x.orderId === r.orderId && !x.done && x.error)?.error ?? null);
    },
    async linksOf(restaurantId) {
      return links.filter((l) => l.restaurantId === restaurantId);
    },
    async reconcileCandidates() {
      return [...new Set(links.map((l) => l.restaurantId))];
    },
    async claimReconcile(restaurantId) {
      if (claims.has(restaurantId)) return false;
      claims.add(restaurantId);
      return true;
    },
    async finishReconcile(restaurantId, error) {
      finished.push({ restaurantId, error });
    },
    async claimPolls(limit) {
      return (this.connected ?? []).slice(0, limit);
    },
  };
}

const platformOrderFor = (externalId, createdAt = "2026-12-18T11:59:00.000Z") => ({
  externalId, displayId: "1234", storeId: "m-1", createdAt, scheduledFor: null, fulfillment: "entrega",
  originalType: "DELIVERY", externalLogistics: false, customer: { name: "Ana", phone: "" }, address: null,
  items: [{ name: "X", externalCode: null, quantity: 1, unitPriceCents: 1000, details: "" }],
  deliveryFeeCents: 0, discountCents: 0, totalCents: 1000, payment: { method: "online", changeForCents: null }, raw: {},
});

function fakeAdapter({ poll = [], failFetch = false, failSend = null } = {}) {
  const calls = { fetch: [], ack: [], send: [], poll: [] };
  const state = { poll, failFetch, failSend };
  return {
    calls, state,
    channel: "ifood",
    async fetchOrder(id) {
      calls.fetch.push(id);
      if (state.failFetch === "rejected")
        throw Object.assign(new Error("MARKETPLACE_REJECTED"), { code: "MARKETPLACE_REJECTED", platformMessage: "Pedido inválido" });
      if (state.failFetch) throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
      return platformOrderFor(id);
    },
    async pollEvents(stores) {
      calls.poll.push(stores);
      return state.poll;
    },
    async ackEvents(ids) {
      calls.ack.push(ids);
    },
    async send(action, externalId, payload) {
      calls.send.push({ action, externalId, payload });
      if (state.failSend) throw Object.assign(new Error("MARKETPLACE_REJECTED"), { code: "MARKETPLACE_REJECTED", platformMessage: state.failSend });
    },
  };
}
const ev = (id, kind, externalOrderId, at = "2026-12-18T11:59:30.000Z") => ({ id, storeId: "m-1", externalOrderId, kind, reason: null, at });

test("process: storeWebhookEvents keeps only new events and touches the store link", async () => {
  const db = fakeDb();
  const first = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A"), ev("e2", "other", "A")], { db });
  assert.deepEqual(first.map((e) => e.id), ["e1", "e2"]);
  const again = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A"), ev("e3", "confirmed", "A")], { db });
  assert.deepEqual(again.map((e) => e.id), ["e3"]);
  assert.ok(db.touched.includes("ifood:m-1"));
  assert.deepEqual(await proc.storeWebhookEvents("ifood", [], { db }), []);
});

test("process: placed creates the order, status events apply, other is ignored", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const deps = { db, adapter };
  const evs = [ev("e1", "placed", "A"), ev("e2", "confirmed", "A"), ev("e3", "confirmed", "A"), ev("e4", "other", "A")];
  await proc.storeWebhookEvents("ifood", evs, { db });
  assert.equal(await proc.processEvent(evs[0], deps), "created");
  assert.equal(await proc.processEvent(evs[1], deps), "applied");
  assert.equal(await proc.processEvent(evs[2], deps), "stale");
  assert.equal(await proc.processEvent(evs[3], deps), "ignored");
  for (const id of ["e1", "e2", "e3", "e4"]) assert.equal(db.events.get("ifood:" + id).processed, true, id);
  assert.equal(db.orders.get("ifood:A").status, "recebido");
});

test("process: a customer's dispute reaches SQL with its id, deadline and accept reason", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const seen = [];
  const apply = db.applyPlatformEvent.bind(db);
  db.applyPlatformEvent = async (channel, externalId, kind, reason, payload) => {
    seen.push({ kind, reason, payload });
    return apply(channel, externalId, kind, reason, payload);
  };
  const placed = ev("d0", "placed", "D");
  const dispute = { ...ev("d1", "cancel_requested", "D"), reason: "Comida fria", dispute: { id: "dsp", expiresAt: "2026-12-18T12:07:00.000Z", acceptReason: "PRODUCT_QUALITY" } };
  const settled = ev("d2", "cancel_request_settled", "D");
  await proc.storeWebhookEvents("ifood", [placed, dispute, settled], { db });
  await proc.processEvent(placed, { db, adapter });
  await proc.processEvent(dispute, { db, adapter });
  await proc.processEvent(settled, { db, adapter });
  assert.deepEqual(seen[0], {
    kind: "cancel_requested", reason: "Comida fria",
    payload: { at: dispute.at, disputeId: "dsp", expiresAt: "2026-12-18T12:07:00.000Z", acceptReason: "PRODUCT_QUALITY" },
  });
  assert.deepEqual(seen[1].payload, { at: settled.at });
});

test("board: answerDeadline names the time the customer's dispute expires", () => {
  assert.equal(board.answerDeadline("2026-12-02T12:07:00Z", "America/Sao_Paulo"), " Responda até 09:07.");
  assert.equal(board.answerDeadline(null), "");
  assert.equal(board.answerDeadline("nope"), "");
});

test("process: webhook and reconcile racing the same event make one order", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ poll: [ev("e1", "placed", "A")] });
  const deps = { db, adapter, adapterFor: () => adapter };
  const [stored] = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A")], { db });
  const [w, r] = await Promise.all([proc.processEvent(stored, deps), proc.reconcileRestaurant("r1", deps)]);
  assert.equal(w, "created");
  assert.equal(r.claimed, true);
  assert.equal(db.orders.size, 1);
  assert.deepEqual(db.finished, [{ restaurantId: "r1", error: null }]);
});

test("process: fetch failure leaves the event pending; a later reconcile creates the order", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ failFetch: true });
  const deps = { db, adapter, adapterFor: () => adapter };
  const [stored] = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A")], { db });
  assert.equal(await proc.processEvent(stored, deps), "pending");
  assert.equal(db.events.get("ifood:e1").processed, false);
  assert.equal(db.events.get("ifood:e1").error, null);
  assert.equal(db.orders.size, 0);
  adapter.state.failFetch = false;
  const r = await proc.reconcileRestaurant("r1", deps);
  assert.equal(r.claimed, true);
  assert.equal(db.orders.size, 1);
  assert.equal(db.events.get("ifood:e1").processed, true);
});

test("process: a cancel before its order stays pending, then applies after the order arrives", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const deps = { db, adapter, adapterFor: () => adapter };
  const cancel = ev("e2", "cancelled", "A", "2026-12-18T11:59:50.000Z");
  await proc.storeWebhookEvents("ifood", [cancel], { db });
  assert.equal(await proc.processEvent(cancel, deps), "pending");
  const row = db.events.get("ifood:e2");
  assert.equal(row.processed, false);
  assert.equal(row.error, null);
  // The placed event shows up later; reconcile runs placed first, then the cancel.
  await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A")], { db });
  await proc.reconcileRestaurant("r1", deps);
  assert.equal(db.orders.get("ifood:A").status, "cancelado");
  assert.equal(row.processed, true);
});

test("process: unlinked store marks the event errored", async () => {
  const db = fakeDb({ links: [] });
  const adapter = fakeAdapter();
  const e = { ...ev("e1", "placed", "A"), storeId: "m-9" };
  await proc.storeWebhookEvents("ifood", [e], { db });
  assert.equal(await proc.processEvent(e, { db, adapter }), "ignored");
  const row = db.events.get("ifood:e1");
  assert.equal(row.processed, true);
  assert.equal(row.error, "STORE_NOT_LINKED");
});

test("process: outbound failure records sync_error and the next drain clears it", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ failSend: "Pedido já cancelado" });
  const deps = { db, adapterFor: () => adapter };
  db.orders.set("ifood:A", { id: "oA", status: "recebido", channel: "ifood", externalId: "A", syncError: null });
  db.outbox.push({ id: "ob1", orderId: "oA", channel: "ifood", action: "confirm", payload: {}, externalId: "A", done: false, error: null, due: true });
  assert.deepEqual(await proc.drainOutbox(deps), { sent: 0, failed: 1 });
  assert.deepEqual(adapter.calls.send, [{ action: "confirm", externalId: "A", payload: {} }]);
  assert.equal(db.orders.get("ifood:A").syncError, "Pedido já cancelado");
  // Backoff passes; the platform answers now.
  adapter.state.failSend = null;
  db.outbox[0].due = true;
  assert.deepEqual(await proc.drainOutbox(deps), { sent: 1, failed: 0 });
  assert.equal(db.orders.get("ifood:A").syncError, null);
  assert.equal(db.outbox[0].done, true);
  assert.deepEqual(await proc.drainOutbox(deps), { sent: 0, failed: 0 });
});

test("process: a send failure without platform message records the error code", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  adapter.send = async () => {
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
  };
  db.orders.set("ifood:A", { id: "oA", status: "recebido", channel: "ifood", externalId: "A", syncError: null });
  db.outbox.push({ id: "ob1", orderId: "oA", channel: "ifood", action: "confirm", payload: {}, externalId: "A", done: false, error: null, due: true });
  await proc.drainOutbox({ db, adapterFor: () => adapter });
  assert.equal(db.orders.get("ifood:A").syncError, "MARKETPLACE_UNAVAILABLE");
});

test("process: autoAcceptDue only touches due orders", async () => {
  const db = fakeDb();
  db.orders.set("ifood:old", { id: "o-old", status: "aguardando_aceite", createdAt: "2026-12-18T11:53:00.000Z", channel: "ifood", externalId: "old" });
  db.orders.set("ifood:new", { id: "o-new", status: "aguardando_aceite", createdAt: "2026-12-18T11:56:00.000Z", channel: "ifood", externalId: "new" });
  db.orders.set("ifood:done", { id: "o-done", status: "em_preparo", createdAt: "2026-12-18T11:00:00.000Z", channel: "ifood", externalId: "done" });
  assert.equal(await proc.autoAcceptDue({ db }), 1);
  assert.equal(db.orders.get("ifood:old").status, "recebido");
  assert.equal(db.orders.get("ifood:old").autoAccepted, true);
  assert.equal(db.orders.get("ifood:new").status, "aguardando_aceite");
  assert.equal(db.orders.get("ifood:done").status, "em_preparo");
  assert.deepEqual(db.outbox.map((r) => [r.orderId, r.action]), [["o-old", "confirm"]]);
  // A due order the board accepted meanwhile is a no-op.
  const raced = fakeDb();
  raced.orders.set("ifood:x", { id: "o-x", status: "aguardando_aceite", createdAt: "2026-12-18T11:50:00.000Z", channel: "ifood", externalId: "x" });
  const due = raced.dueAutoAccept;
  raced.dueAutoAccept = async (l) => {
    const ids = await due(l);
    raced.orders.get("ifood:x").status = "recebido";
    return ids;
  };
  assert.equal(await proc.autoAcceptDue({ db: raced }), 0);
  assert.equal(raced.outbox.length, 0);
});

test("process: reconcile acks only processed events", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ poll: [ev("e1", "placed", "A"), ev("e2", "cancelled", "B"), ev("e3", "other", "A")] });
  const r = await proc.reconcileRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(r.claimed, true);
  assert.deepEqual(adapter.calls.poll, [["m-1"]]);
  assert.deepEqual(adapter.calls.ack.flat().sort(), ["e1", "e3"]); // e2: its order is not here yet
  assert.equal(db.events.get("ifood:e2").processed, false);
  assert.deepEqual(db.finished, [{ restaurantId: "r1", error: null }]);
});

test("process: reconcile re-runs only stored events under 8 hours old", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const deps = { db, adapterFor: () => adapter };
  await proc.storeWebhookEvents("ifood", [ev("old", "placed", "OLD"), ev("new", "placed", "NEW")], { db });
  db.events.get("ifood:old").receivedAt = new Date(Date.now() - 8 * 3600_000 - 60_000); // received over 8 h ago
  await proc.reconcileRestaurant("r1", deps);
  assert.deepEqual(adapter.calls.fetch, ["NEW"]);
  assert.equal(db.events.get("ifood:old").processed, false);
});

test("process: reconcile records errors on the link and never throws", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  adapter.pollEvents = async () => {
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
  };
  const r = await proc.reconcileRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(r.claimed, true);
  assert.deepEqual(db.finished, [{ restaurantId: "r1", error: "MARKETPLACE_UNAVAILABLE" }]);
  // Claim taken elsewhere: nothing runs.
  const again = await proc.reconcileRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(again.claimed, false);
  assert.equal(db.finished.length, 1);
  // Even a failing finish is swallowed.
  const broken = fakeDb();
  broken.finishReconcile = async () => {
    throw new Error("db down");
  };
  broken.claimReconcile = async () => true;
  await proc.reconcileRestaurant("r1", { db: broken, adapterFor: () => fakeAdapter() });
});

test("process: reconcileAll auto-accepts, drains and reconciles at most 10 restaurants", async () => {
  const links = Array.from({ length: 12 }, (_, i) => ({ restaurantId: "r" + i, channel: "ifood", storeId: "m-" + i }));
  const db = fakeDb({ links });
  db.orders.set("ifood:old", { id: "o-old", status: "aguardando_aceite", createdAt: "2026-12-18T11:50:00.000Z", channel: "ifood", externalId: "old" });
  db.claims.add("r0"); // already reconciling elsewhere
  const adapter = fakeAdapter();
  const out = await proc.reconcileAll({ db, adapterFor: () => adapter });
  assert.equal(out.autoAccepted, 1);
  assert.deepEqual(out.outbox, { sent: 1, failed: 0 }); // the auto-accept confirm goes out in the same call
  assert.equal(out.reconciled, 10);
  assert.equal(db.finished.length, 10);
  assert.ok(!db.finished.some((f) => f.restaurantId === "r0"));
});

test("process: rejected fetch marks the placed event errored; unavailable stays pending", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ failFetch: "rejected" });
  const [e] = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A")], { db });
  assert.equal(await proc.processEvent(e, { db, adapter }), "ignored");
  assert.equal(db.events.get("ifood:e1").processed, true);
  assert.equal(db.events.get("ifood:e1").error, "Pedido inválido");
  assert.equal(db.orders.size, 0);
});

test("process: drainOutbox flags rejected sends so SQL gives up sooner", async () => {
  for (const [code, rejected] of [["MARKETPLACE_REJECTED", true], ["MARKETPLACE_UNAVAILABLE", false]]) {
    const db = fakeDb();
    const adapter = fakeAdapter();
    adapter.send = async () => {
      throw Object.assign(new Error(code), { code });
    };
    db.orders.set("ifood:A", { id: "oA", status: "recebido", channel: "ifood", externalId: "A", syncError: null });
    db.outbox.push({ id: "ob1", orderId: "oA", channel: "ifood", action: "confirm", payload: {}, externalId: "A", done: false, error: null, due: true });
    await proc.drainOutbox({ db, adapterFor: () => adapter });
    assert.equal(db.outbox[0].rejected, rejected, code);
    assert.equal(db.orders.get("ifood:A").syncError, code);
  }
});

test("process: stored pending placed plus a newly polled cancel end cancelled in one reconcile", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter({ failFetch: true });
  const deps = { db, adapter, adapterFor: () => adapter };
  const [placed] = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A", "2026-12-18T11:58:00.000Z")], { db });
  assert.equal(await proc.processEvent(placed, deps), "pending");
  adapter.state.failFetch = false;
  adapter.state.poll = [ev("e2", "cancelled", "A", "2026-12-18T11:59:00.000Z")];
  await proc.reconcileRestaurant("r1", deps);
  assert.equal(db.orders.get("ifood:A").status, "cancelado");
  assert.equal(db.events.get("ifood:e1").processed, true);
  assert.equal(db.events.get("ifood:e2").processed, true);
  // The stored webhook event is acknowledged too once processed (iFood: every event).
  assert.deepEqual(adapter.calls.ack, [["e2", "e1"]]);
});

test("process: polled events already processed are acked, pending duplicates are not", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const deps = { db, adapter, adapterFor: () => adapter };
  const stored = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A"), ev("e2", "cancelled", "B")], { db });
  for (const e of stored) await proc.processEvent(e, deps); // e1 done, e2 pending (no order B)
  adapter.state.poll = [ev("e1", "placed", "A"), ev("e2", "cancelled", "B")];
  await proc.reconcileRestaurant("r1", deps);
  assert.deepEqual(adapter.calls.ack, [["e1"]]);
  assert.deepEqual(adapter.calls.fetch, ["A"]); // not fetched again
});

test("process: one failing channel does not stop the other", async () => {
  const links = [
    { restaurantId: "r1", channel: "99food", storeId: "n-1" },
    { restaurantId: "r1", channel: "ifood", storeId: "m-1" },
  ];
  const db = fakeDb({ links });
  const ifoodAdapter = fakeAdapter({ poll: [ev("e1", "placed", "A")] });
  const broken = { ...fakeAdapter(), channel: "99food" };
  broken.pollEvents = async () => {
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
  };
  const pending = db.pendingEvents;
  db.pendingEvents = async (channel, ...rest) => {
    if (channel === "99food") throw new Error("db hiccup");
    return pending(channel, ...rest);
  };
  const r = await proc.reconcileRestaurant("r1", { db, adapterFor: (c) => (c === "ifood" ? ifoodAdapter : broken) });
  assert.equal(db.orders.size, 1);
  assert.deepEqual(ifoodAdapter.calls.ack, [["e1"]]);
  assert.match(r.error, /MARKETPLACE_UNAVAILABLE/);
});

test("process: reconcileAll stops starting work once its deadline passes", async () => {
  const links = Array.from({ length: 5 }, (_, i) => ({ restaurantId: "r" + i, channel: "ifood", storeId: "m-" + i }));
  const db = fakeDb({ links });
  let t = Date.parse("2026-12-18T12:00:00.000Z");
  const now = () => new Date(t);
  const adapter = fakeAdapter();
  adapter.pollEvents = async () => {
    t += 20_000; // each reconcile takes 20 s
    return [];
  };
  const out = await proc.reconcileAll({ db, adapterFor: () => adapter, now });
  assert.equal(out.reconciled, 3); // started at 0 s, 20 s, 40 s; 60 s is past the 45 s default
  const late = await proc.reconcileAll({ db: fakeDb({ links }), adapterFor: () => adapter, now, deadline: new Date(t - 1) });
  assert.equal(late.reconciled, 0);
  assert.deepEqual(late.outbox, { sent: 0, failed: 0 });
});

test("ifood: every request carries a timeout signal", async () => {
  const seen = [];
  const adapter = ifoodMod.createIfoodAdapter({
    fetch: async (url, init = {}) => {
      seen.push(init.signal);
      if (url.endsWith("/oauth/token")) return res(200, { accessToken: "t", expiresIn: 3600 });
      return res(204);
    },
    env: { IFOOD_CLIENT_ID: "cid-sig", IFOOD_CLIENT_SECRET: "s", IFOOD_API_URL: "https://api.test" },
    now: () => 1,
  });
  await adapter.pollEvents(["m-1"]);
  assert.equal(seen.length, 2);
  for (const s of seen) assert.ok(s instanceof AbortSignal);
});

// --- Task 7: fetchOrder 404, rejected placed on the link, per-order drain, route handlers ---

test("ifood: fetchOrder 404 is MARKETPLACE_UNAVAILABLE (order not visible yet); other 404s stay rejected", async () => {
  const f = makeFake({
    "GET /order/v1.0/orders/new": res(404, { message: "Order not found" }),
    "GET /order/v1.0/orders/bad": res(400, { message: "Bad id" }),
    "POST /order/v1.0/orders/new/confirm": res(404, { message: "Order not found" }),
  });
  assert.equal((await codeOf(f.adapter.fetchOrder("new"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal((await codeOf(f.adapter.fetchOrder("bad"))).code, "MARKETPLACE_REJECTED");
  assert.equal((await codeOf(f.adapter.send("confirm", "new"))).code, "MARKETPLACE_REJECTED");
});

function withLinkNotes(db) {
  db.linkNotes = [];
  db.noteLinkError = async (channel, storeId, error) => {
    db.linkNotes.push({ channel, storeId, error });
  };
  return db;
}

test("process: a rejected placed event is recorded on the link, by webhook and by reconcile", async () => {
  const db = withLinkNotes(fakeDb());
  const adapter = fakeAdapter({ failFetch: "rejected" });
  const [e] = await proc.storeWebhookEvents("ifood", [ev("e1", "placed", "A")], { db });
  assert.equal(await proc.processEvent(e, { db, adapter }), "ignored");
  assert.equal(db.linkNotes.length, 1);
  assert.equal(db.linkNotes[0].channel, "ifood");
  assert.equal(db.linkNotes[0].storeId, "m-1");
  assert.match(db.linkNotes[0].error, /Pedido inválido/);
  // Reconcile: the same text reaches finishReconcile, so the link is not reset to "no error".
  const db2 = withLinkNotes(fakeDb());
  const adapter2 = fakeAdapter({ failFetch: "rejected", poll: [ev("e2", "placed", "B")] });
  await proc.reconcileRestaurant("r1", { db: db2, adapterFor: () => adapter2 });
  assert.equal(db2.linkNotes.length, 1);
  assert.match(db2.finished[0].error ?? "", /Pedido inválido/);
  assert.deepEqual(adapter2.calls.ack.flat(), ["e2"]); // processed (errored), so acked
});

test("process: drainOutbox can be limited to one order", async () => {
  const db = fakeDb();
  const seen = [];
  const claim = db.claimOutbox;
  db.claimOutbox = async (limit, orderId) => {
    seen.push(orderId);
    const rows = await claim(limit);
    return orderId ? rows.filter((r) => r.id === "ob-" + orderId) : rows;
  };
  for (const id of ["A", "B"]) {
    db.orders.set("ifood:" + id, { id: "o" + id, status: "recebido", channel: "ifood", externalId: id, syncError: null });
    db.outbox.push({ id: "ob-o" + id, orderId: "o" + id, channel: "ifood", action: "confirm", payload: {}, externalId: id, done: false, error: null, due: true });
  }
  const adapter = fakeAdapter();
  assert.deepEqual(await proc.drainOutbox({ db, adapterFor: () => adapter }, 20, "oA"), { sent: 1, failed: 0 });
  // After a clean round the claim runs again (an action waiting behind the sent one); always for oA.
  assert.deepEqual([...new Set(seen)], ["oA"]);
  assert.deepEqual(adapter.calls.send.map((s) => s.externalId), ["A"]);
});

const http = load("src/lib/marketplaces/http.ts");
const WEBHOOK_SECRET = "whsec-test";
function webhookAdapter() {
  const a = fakeAdapter();
  a.parseWebhook = (body) => (Array.isArray(body) ? body : [body]).map((x) => ev(x.id, x.kind, x.orderId));
  return a;
}
function webhookDeps(over = {}) {
  const db = fakeDb();
  const inserts = [];
  const insert = db.insertEvents;
  db.insertEvents = async (channel, list) => {
    inserts.push(list.map((e) => e.id));
    return insert(channel, list);
  };
  const adapter = webhookAdapter();
  return {
    db, adapter, inserts,
    deps: { db, adapterFor: () => adapter, secretFor: () => WEBHOOK_SECRET, ...over },
  };
}
const signed = (body, secret = WEBHOOK_SECRET) => new Headers({ "x-ifood-signature": hmac(body, secret) });

test("webhook: invalid or missing signature is 401 and stores nothing", async () => {
  const body = JSON.stringify([{ id: "w1", kind: "placed", orderId: "A" }]);
  for (const headers of [new Headers(), signed(body, "wrong"), signed(body + " ")]) {
    const { deps, inserts, adapter } = webhookDeps();
    const r = await http.handleWebhook("ifood", body, headers, deps);
    assert.equal(r.status, 401);
    assert.equal(r.after, undefined);
    assert.deepEqual(inserts, []);
    assert.deepEqual(adapter.calls.fetch, []);
  }
  // No secret configured: also 401, never "valid".
  const { deps, inserts } = webhookDeps({ secretFor: () => undefined });
  assert.equal((await http.handleWebhook("ifood", body, signed(body), deps)).status, 401);
  assert.deepEqual(inserts, []);
});

test("webhook: unknown channel is 404; malformed JSON with a valid signature is 400", async () => {
  const { deps, inserts } = webhookDeps();
  assert.equal((await http.handleWebhook("rappi", "[]", signed("[]"), deps)).status, 404);
  assert.equal((await http.handleWebhook("propria", "[]", signed("[]"), deps)).status, 404);
  assert.equal((await http.handleWebhook("ifood", "{nope", signed("{nope"), deps)).status, 400);
  assert.deepEqual(inserts, []);
});

test("webhook: duplicate delivery answers 202 both times and processes once", async () => {
  const { deps, db, adapter } = webhookDeps();
  const body = JSON.stringify([{ id: "w1", kind: "placed", orderId: "A" }]);
  const first = await http.handleWebhook("ifood", body, signed(body), deps);
  assert.equal(first.status, 202);
  await first.after?.();
  const second = await http.handleWebhook("ifood", body, signed(body), deps);
  assert.equal(second.status, 202);
  await second.after?.();
  assert.deepEqual(adapter.calls.fetch, ["A"]);
  assert.equal(db.orders.size, 1);
  assert.equal(db.events.get("ifood:w1").processed, true);
});

test("webhook: a signed KEEPALIVE answers 202 (keeps the stores online) and stores nothing", async () => {
  // The real iFood adapter: KEEPALIVE has no orderId, so it is not an order event.
  const { deps, inserts } = webhookDeps({ adapterFor: () => makeFake({}).adapter });
  const body = JSON.stringify({ code: "KEEPALIVE", fullCode: "KEEPALIVE", id: "ka-1", createdAt: "2026-12-22T12:00:00Z" });
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  assert.equal(r.status, 202);
  assert.equal(r.after, undefined);
  assert.deepEqual(inserts, []);
  // A wrong signature is still refused.
  assert.equal((await http.handleWebhook("ifood", body, signed(body, "wrong"), deps)).status, 401);
});

test("webhook: answers 202 once stored even when processing fails; the event stays for reconcile", async () => {
  const { deps, db, adapter } = webhookDeps();
  adapter.state.failFetch = true;
  db.createPlatformOrder = async () => {
    throw new Error("db down");
  };
  const body = JSON.stringify([{ id: "w2", kind: "placed", orderId: "B" }, { id: "w3", kind: "cancelled", orderId: "Z" }]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  assert.equal(r.status, 202);
  await r.after(); // never throws
  assert.equal(db.events.get("ifood:w2").processed, false);
  assert.equal(db.events.get("ifood:w3").processed, false);
});

test("webhook: a store failure throws so the route answers 500 and the platform retries", async () => {
  const { deps, db } = webhookDeps();
  db.insertEvents = async () => {
    throw new Error("db down");
  };
  const body = JSON.stringify([{ id: "w4", kind: "placed", orderId: "C" }]);
  await assert.rejects(() => http.handleWebhook("ifood", body, signed(body), deps));
});

test("webhook: processing stops starting events after the 20 s budget", async () => {
  let t = Date.parse("2026-12-18T12:00:00.000Z");
  const { deps, db, adapter } = webhookDeps({ now: () => new Date(t) });
  const fetch = adapter.fetchOrder;
  adapter.fetchOrder = async (id) => {
    t += 15_000;
    return fetch(id);
  };
  const body = JSON.stringify(["A", "B", "C"].map((o, i) => ({ id: "b" + i, kind: "placed", orderId: o })));
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  await r.after();
  assert.deepEqual(adapter.calls.fetch, ["A", "B"]); // started at 0 s and 15 s; 30 s is past 20 s
  assert.equal(db.events.get("ifood:b2").processed, false);
});

test("reconcile route: wrong or missing secret is 401 and runs nothing", async () => {
  let runs = 0;
  const deps = (secret) => ({
    secret,
    run: async () => {
      runs++;
      return { autoAccepted: 1, outbox: { sent: 2, failed: 1 }, reconciled: 3, errors: ["x"] };
    },
    purge: async () => 7,
  });
  for (const [header, secret] of [[null, "cron-s"], ["Bearer nope", "cron-s"], ["cron-s", "cron-s"], ["Bearer ", undefined], ["Bearer undefined", undefined]]) {
    assert.equal((await http.handleReconcile(header, deps(secret))).status, 401, String(header));
  }
  assert.equal(runs, 0);
  const ok = await http.handleReconcile("Bearer cron-s", deps("cron-s"));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { autoAccepted: 1, sent: 2, failed: 1, reconciled: 3, purged: 7, errors: 1 });
  assert.equal(runs, 1);
});

test("poll: each connected restaurant gets its reconcile with its own adapter, then its new orders' confirm", async () => {
  const db = fakeDb({ links: [{ restaurantId: "r1", channel: "ifood", storeId: "m-1" }, { restaurantId: "r2", channel: "ifood", storeId: "m-2" }] });
  db.connected = ["r1"]; // r2 uses the Fome Play app: its events come by webhook
  db.autoAcceptOnCreate = true;
  const adapter = fakeAdapter({ poll: [ev("e1", "placed", "A")] });
  const scopes = [];
  const out = await proc.pollConnected({ db, adapterFor: (channel, scope) => (scopes.push(scope), adapter) });
  assert.deepEqual(out, { polled: 1, processed: 1, pending: 0, errors: [] });
  assert.ok(scopes.length > 0 && scopes.every((s) => s?.restaurantId === "r1"));
  assert.deepEqual(adapter.calls.poll, [["m-1"]]);
  assert.deepEqual(adapter.calls.ack, [["e1"]]);
  // The confirm goes out in this run, not on the next 1-minute cron.
  assert.deepEqual(adapter.calls.send.map((c) => c.action), ["confirm"]);
  // The link status is kept up to date, and the polling claim (028) stands for the reconcile claim.
  assert.deepEqual(db.finished, [{ restaurantId: "r1", error: null }]);
  assert.equal(db.claims.size, 0);
  // Nothing new: no outbound call.
  adapter.state.poll = [];
  const quiet = await proc.pollConnected({ db, adapterFor: () => adapter });
  assert.deepEqual(quiet, { polled: 1, processed: 0, pending: 0, errors: [] });
  assert.equal(adapter.calls.send.length, 1);
});

test("poll: a failed claim is reported and never thrown; errors reach the link; no restaurant starts past the deadline", async () => {
  const db = fakeDb();
  db.claimPolls = async () => {
    throw new Error("db down");
  };
  assert.deepEqual(await proc.pollConnected({ db, adapterFor: () => fakeAdapter() }), { polled: 0, processed: 0, pending: 0, errors: ["db down"] });

  const down = fakeDb();
  down.connected = ["r1"];
  const failing = fakeAdapter();
  failing.pollEvents = async () => {
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
  };
  const r = await proc.pollConnected({ db: down, adapterFor: () => failing });
  assert.deepEqual(r, { polled: 1, processed: 0, pending: 0, errors: ["MARKETPLACE_UNAVAILABLE"] });
  assert.deepEqual(down.finished, [{ restaurantId: "r1", error: "MARKETPLACE_UNAVAILABLE" }]);

  const late = fakeDb();
  late.connected = ["r1"];
  const idle = fakeAdapter();
  const none = await proc.pollConnected({ db: late, adapterFor: () => idle, deadline: new Date(0) });
  assert.equal(none.polled, 0);
  assert.deepEqual(idle.calls.poll, []);
  assert.deepEqual(late.finished, []);
});

test("poll: up to 6 restaurants at a time, each polled once", async () => {
  const ids = Array.from({ length: 9 }, (_, i) => "r" + i);
  const db = fakeDb({ links: ids.map((id, i) => ({ restaurantId: id, channel: "ifood", storeId: "m-" + i })) });
  db.connected = ids;
  let running = 0;
  let peak = 0;
  const adapter = fakeAdapter();
  adapter.pollEvents = async (stores) => {
    adapter.calls.poll.push(stores);
    running++;
    peak = Math.max(peak, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    return [];
  };
  const out = await proc.pollConnected({ db, adapterFor: () => adapter });
  assert.equal(out.polled, 9);
  assert.equal(peak, 6);
  assert.deepEqual(adapter.calls.poll.flat().sort(), ids.map((_, i) => "m-" + i).sort());
});

test("poll route: wrong or missing secret is 401 and runs nothing", async () => {
  let runs = 0;
  const deps = (secret) => ({
    secret,
    run: async () => {
      runs++;
      return { polled: 2, processed: 3, pending: 1, errors: ["x", "y"] };
    },
  });
  for (const [header, secret] of [[null, "cron-s"], ["Bearer nope", "cron-s"], ["cron-s", "cron-s"], ["Bearer ", undefined], ["Bearer undefined", undefined]]) {
    assert.equal((await http.handlePoll(header, deps(secret))).status, 401, String(header));
  }
  assert.equal(runs, 0);
  const ok = await http.handlePoll("Bearer cron-s", deps("cron-s"));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { polled: 2, processed: 3, pending: 1, errors: 2 });
  assert.equal(runs, 1);
});

test("polling cron: every 30 seconds, only while a restaurant is connected, under the route's 30 s", () => {
  const sql = fs.readFileSync("supabase/migrations/029_marketplaces_poll_cron.sql", "utf8");
  assert.match(sql, /'marketplaces-poll',\s*'30 seconds'/);
  assert.match(sql, /url := 'https:\/\/fomeplay\.com\.br\/api\/cron\/marketplaces-poll'/);
  assert.match(sql, /vault\.decrypted_secrets where name = 'cron_secret'/);
  assert.match(sql, /where exists \(\s*select 1 from public\.marketplace_credentials c/);
  assert.match(sql, /where c\.broken_at is null/);
  assert.match(sql, /timeout_milliseconds := 25000/);
  const route = fs.readFileSync("src/app/api/cron/marketplaces-poll/route.ts", "utf8");
  assert.match(route, /^export const maxDuration = 30;$/m);
  // Without the Conectar iFood keys, nothing is claimed or polled.
  assert.match(route, /connectAvailable\(process\.env\)\s*\?\s*pollConnected\(marketplaceDeps\(\)\)/);
  // The webhook only takes the Fome Play app's secret: iFood gives distributed apps no webhook.
  const webhook = fs.readFileSync("src/app/api/marketplaces/[channel]/webhook/route.ts", "utf8");
  assert.doesNotMatch(webhook, /IFOOD_CONNECT_CLIENT_SECRET/);
});

test("marketplace error messages and plan feature", () => {
  const { apiErrorMessages } = load("src/lib/client-api.ts");
  assert.equal(apiErrorMessages.STORE_NOT_LINKED, "Esta loja não está vinculada ao Fome Play.");
  assert.equal(apiErrorMessages.STORE_IN_USE, "Esta loja já está vinculada a outro restaurante.");
  assert.equal(apiErrorMessages.MARKETPLACE_REJECTED, "A plataforma recusou a operação. Atualize o pedido e tente de novo.");
  assert.equal(apiErrorMessages.MARKETPLACE_UNAVAILABLE, "A plataforma não respondeu. Tente de novo em instantes.");
  assert.equal(
    apiErrorMessages.STORE_NOT_AUTHORIZED,
    "O Fome Play ainda não tem acesso a esta loja. Autorize o Fome Play no portal do parceiro e tente de novo.",
  );
  assert.equal(load("src/lib/plans.ts").FEATURES.marketplace_orders, "profissional");
  // Conectar iFood.
  assert.equal(apiErrorMessages.CONNECT_EXPIRED, "O código do iFood expirou. Clique em Conectar iFood e comece de novo.");
  assert.equal(
    apiErrorMessages.CONNECT_CODE_INVALID,
    "O iFood não aceitou este código de autorização. Ele vale 5 minutos e só funciona com o código mais recente, porque cada clique em Conectar iFood cria um novo. Clique em Cancelar e em Conectar iFood para começar de novo.",
  );
});

// --- Task 7 fix round 1 ---
test("webhook: body over 256 KB is 413 by header or by actual size, and stores nothing", async () => {
  const big = JSON.stringify([{ id: "big", kind: "placed", orderId: "A", pad: "x".repeat(256 * 1024) }]);
  const small = JSON.stringify([{ id: "s", kind: "placed", orderId: "A" }]);
  // Declared too large (even if the body read is small).
  {
    const { deps, inserts } = webhookDeps();
    const headers = signed(small);
    headers.set("content-length", String(256 * 1024 + 1));
    const r = await http.handleWebhook("ifood", small, headers, deps);
    assert.equal(r.status, 413);
    assert.deepEqual(inserts, []);
    assert.equal(http.bodyTooLarge(headers), true);
  }
  // No or lying content-length (chunked): the read body itself is checked.
  for (const declared of [null, "10"]) {
    const { deps, inserts } = webhookDeps();
    const headers = signed(big);
    if (declared) headers.set("content-length", declared);
    const r = await http.handleWebhook("ifood", big, headers, deps);
    assert.equal(r.status, 413);
    assert.deepEqual(inserts, []);
  }
  assert.equal(http.bodyTooLarge(new Headers()), false);
  assert.equal(http.bodyTooLarge(new Headers({ "content-length": String(256 * 1024) })), false);
});

test("platformMessageOf: only rejected errors, trimmed, bounded, no control characters", () => {
  const rejected = (m) => Object.assign(new Error("MARKETPLACE_REJECTED"), { code: "MARKETPLACE_REJECTED", platformMessage: m });
  assert.equal(http.platformMessageOf(rejected("  Pedido já cancelado\n")), "Pedido já cancelado");
  assert.equal(http.platformMessageOf(rejected("a".repeat(1000))).length, 300);
  assert.equal(http.platformMessageOf(rejected("x\u0000y")), "x y");
  assert.equal(http.platformMessageOf(rejected("")), undefined);
  assert.equal(http.platformMessageOf(Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE", platformMessage: "x" })), undefined);
  assert.equal(http.platformMessageOf(new Error("boom")), undefined);
});

test("ifood: a 4xx platform message echoing the client secret or token is scrubbed", async () => {
  const secret = "very-secret-" + Math.random();
  const accessToken = "tok-abc-" + Math.random();
  const adapter = ifoodMod.createIfoodAdapter({
    fetch: async (url) =>
      url.endsWith("/oauth/token")
        ? res(200, { accessToken, expiresIn: 3600 })
        : res(400, { message: `bad request ${secret} Bearer ${accessToken} cid-x` }),
    env: { IFOOD_CLIENT_ID: "cid-x", IFOOD_CLIENT_SECRET: secret, IFOOD_API_URL: "https://api.test" },
    now: () => 1,
  });
  const e = await codeOf(adapter.requestCancel("o1", "501", "Falta"));
  assert.equal(e.code, "MARKETPLACE_REJECTED");
  assert.ok(e.platformMessage.startsWith("bad request"));
  for (const leak of [secret, accessToken, "cid-x"]) assert.ok(!e.platformMessage.includes(leak), e.platformMessage);
});

test("PLATFORM_ORDER_ACTION has its message", () => {
  assert.equal(load("src/lib/client-api.ts").apiErrorMessages.PLATFORM_ORDER_ACTION, "Pedidos de plataforma são cancelados pelo botão da plataforma.");
});

// ---- Task 8: order board helpers ----
const board = load("src/lib/order-board.ts");
const couriersOn = [{ active: true }];
const own = { id: "p1", status: "pronto", fulfillment: "entrega", run_id: null, created_at: "2026-12-20T20:00:00.000Z" };
const ifoodOrder = {
  ...own,
  id: "i1",
  channel: "ifood",
  external_display_id: "4821",
  external_logistics: true,
  external_created_at: "2026-12-20T19:59:00.000Z",
};

test("board: canDispatch is false for platform-collected orders, unchanged otherwise", () => {
  assert.equal(board.canDispatch(own, couriersOn), true);
  assert.equal(board.canDispatch({ ...own, channel: "propria" }, couriersOn), true);
  assert.equal(board.canDispatch(ifoodOrder, couriersOn), false);
  // Store delivery of a platform order (external_logistics false or NULL) dispatches as usual.
  assert.equal(board.canDispatch({ ...ifoodOrder, external_logistics: false }, couriersOn), true);
  assert.equal(board.canDispatch({ ...ifoodOrder, external_logistics: null }, couriersOn), true);
  assert.deepEqual(board.dispatchCandidates([own, ifoodOrder, { ...own, id: "p2" }], "p1").map((o) => o.id), ["p2"]);
});

test("board: platform-collected ready orders wait for pickup and have no next step", () => {
  assert.equal(board.collectsOnPlatform(ifoodOrder), true);
  assert.equal(board.collectsOnPlatform({ ...ifoodOrder, external_logistics: null }), false);
  assert.equal(board.collectsOnPlatform(own), false);
  assert.equal(board.waitingPickupLabel(ifoodOrder), "Aguardando coleta (iFood)");
  assert.equal(board.waitingPickupLabel({ ...ifoodOrder, channel: "99food" }), "Aguardando coleta (99Food)");
  assert.equal(board.waitingPickupLabel({ ...ifoodOrder, status: "em_preparo" }), null);
  assert.equal(board.waitingPickupLabel(own), null);
  assert.equal(board.boardNextAction(ifoodOrder), null);
  assert.deepEqual(board.boardNextAction(own), { status: "saiu_para_entrega", label: "Saiu para entrega" });
  assert.deepEqual(board.boardNextAction({ ...ifoodOrder, status: "em_preparo" }), { status: "pronto", label: "Marcar pronto" });
  assert.deepEqual(board.boardNextAction({ ...ifoodOrder, external_logistics: false }), { status: "saiu_para_entrega", label: "Saiu para entrega" });
});

test("board: platform badge, display id, scheduled time and original type", () => {
  assert.equal(board.platformBadge(own), null);
  assert.equal(board.platformBadge({ ...own, channel: "propria" }), null);
  assert.deepEqual(board.platformBadge(ifoodOrder), { name: "iFood", displayId: "#4821" });
  assert.deepEqual(board.platformBadge({ ...ifoodOrder, channel: "99food", external_display_id: null }), { name: "99Food", displayId: null });
  assert.equal(board.scheduledLabel(own, "America/Sao_Paulo"), null);
  assert.equal(
    board.scheduledLabel({ ...ifoodOrder, scheduled_for: "2026-12-20T23:30:00.000Z" }, "America/Sao_Paulo"),
    "Agendado para 20:30",
  );
  assert.equal(board.originalTypeLabel(ifoodOrder), null);
  assert.equal(board.originalTypeLabel({ ...ifoodOrder, external_payload: { orderType: "DELIVERY" } }), null);
  assert.equal(board.originalTypeLabel({ ...ifoodOrder, external_payload: { orderType: "TAKEOUT" } }), null);
  assert.equal(board.originalTypeLabel({ ...ifoodOrder, external_payload: { orderType: "INDOOR" } }), "Consumo no local");
  assert.equal(board.originalTypeLabel({ ...ifoodOrder, external_payload: { orderType: "DINE_X" } }), "DINE_X");
  assert.equal(board.originalTypeLabel({ ...own, external_payload: { orderType: "INDOOR" } }), null);
});

test("board: accept countdown counts from the platform placement time", () => {
  const waiting = { ...ifoodOrder, status: "aguardando_aceite" };
  const placed = Date.parse(waiting.external_created_at);
  assert.equal(board.acceptCountdown({ ...own, status: "aguardando_aceite" }, placed), null);
  assert.equal(board.acceptCountdown({ ...waiting, status: "recebido" }, placed), null);
  assert.deepEqual(board.acceptCountdown(waiting, placed + 30_000), { state: "ok", label: "Aceite em 7:30" });
  assert.deepEqual(board.acceptCountdown(waiting, placed + 5 * 60_000 + 1), { state: "warning", label: "Aceite em 3:00" });
  assert.deepEqual(board.acceptCountdown(waiting, placed + 8 * 60_000), { state: "expired", label: "Prazo do iFood esgotado" });
  // No platform placement time: falls back to created_at.
  const fallback = { ...waiting, external_created_at: null };
  assert.equal(board.acceptCountdown(fallback, Date.parse(own.created_at) + 60_000).label, "Aceite em 7:00");
});

test("board: deadline warnings and fresh auto-accepted orders", () => {
  const placed = Date.parse(ifoodOrder.external_created_at);
  const orders = [
    { ...ifoodOrder, id: "w", status: "aguardando_aceite" },
    { ...ifoodOrder, id: "x", status: "aguardando_aceite", external_created_at: new Date(placed + 4 * 60_000).toISOString() },
    { ...own, id: "o", status: "aguardando_aceite" },
    { ...ifoodOrder, id: "a", status: "recebido", auto_accepted: true },
    { ...ifoodOrder, id: "b", status: "recebido", auto_accepted: false },
  ];
  assert.deepEqual(board.deadlineWarningIds(orders, placed + 5.5 * 60_000), ["w"]);
  assert.deepEqual(board.deadlineWarningIds(orders, placed + 9 * 60_000), ["w", "x"]);
  assert.deepEqual(board.autoAcceptedIds(orders), ["a"]);
});

test("board: platform notices and plan banner", () => {
  const link = (over) => ({ channel: "ifood", external_store_id: "m1", status: "ativo", pending_orders: 0, failed_orders: 0, ...over });
  assert.deepEqual(board.platformNotices([]), []);
  assert.deepEqual(board.platformNotices([link()]), []);
  assert.deepEqual(board.platformNotices([link({ pending_orders: 2 })]), ["Pedido do iFood chegando…"]);
  assert.deepEqual(board.platformNotices([link({ failed_orders: 1 })]), [
    "Um pedido do iFood não pôde ser importado. Confira no portal do iFood.",
  ]);
  assert.deepEqual(board.platformNotices([link({ channel: "99food", pending_orders: 1 })]), ["Pedido do 99Food chegando…"]);
  assert.equal(board.hasActiveLink([link({ status: "desvinculado" })]), false);
  assert.equal(board.hasActiveLink([link({ status: "erro" })]), true);
  const text = "Os pedidos do iFood continuam entrando. Regularize o plano Profissional para manter a integração.";
  assert.equal(board.planBanner([link()], "profissional", "ativo"), null);
  assert.equal(board.planBanner([link()], "essencial", "ativo"), text);
  assert.equal(board.planBanner([link()], "profissional", "bloqueado"), text);
  assert.equal(board.planBanner([link()], "profissional", "atrasado"), null);
  assert.equal(board.planBanner([link({ status: "desvinculado" })], "essencial", "bloqueado"), null);
  assert.equal(board.planBanner([], "essencial", "bloqueado"), null);
  assert.equal(
    board.planBanner([link({ channel: "99food" })], "essencial", "ativo"),
    "Os pedidos do 99Food continuam entrando. Regularize o plano Profissional para manter a integração.",
  );
});

test("board: platform payment label", () => {
  assert.equal(board.onlinePaymentLabel("ifood"), "Pago online no iFood");
  assert.equal(board.onlinePaymentLabel("99food"), "Pago online no 99Food");
});

test("025 cron migration reads the secret from the vault and has no literal token", () => {
  const sql = fs.readFileSync("supabase/migrations/025_marketplaces_cron.sql", "utf8");
  const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.match(code, /vault\.decrypted_secrets\s+where\s+name\s*=\s*'cron_secret'/);
  assert.match(code, /'Bearer '\s*\|\|\s*\(select decrypted_secret/);
  assert.doesNotMatch(code, /Bearer\s+[A-Za-z0-9_\-.]{8,}/);
  assert.doesNotMatch(code, /vault\.create_secret/);
  assert.match(code, /cron\.unschedule/);
  assert.match(code, /'\* \* \* \* \*'/);
  assert.match(code, /https:\/\/fomeplay\.com\.br\/api\/cron\/marketplaces-reconcile/);
  // Longer than the route's 45 s budget.
  assert.match(code, /timeout_milliseconds\s*:=\s*55000/);
  const db = fs.readFileSync("scripts/lib/test-db.mjs", "utf8");
  assert.doesNotMatch(db, /025_marketplaces_cron/);
});

// ---- Final review fixes ----
const unavailable = () => Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });

test("process: placed reports the created order id and an unreachable platform", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const created = [];
  let down = 0;
  const deps = { db, adapter, onCreated: (id) => created.push(id), onUnavailable: () => down++ };
  const [e] = await proc.storeWebhookEvents("ifood", [ev("c1", "placed", "A")], { db });
  assert.equal(await proc.processEvent(e, deps), "created");
  assert.deepEqual(created, [db.orders.get("ifood:A").id]);
  assert.equal(await proc.processEvent(e, deps), "stale"); // second time: no new order, no callback
  assert.equal(created.length, 1);
  adapter.state.failFetch = true;
  const [f] = await proc.storeWebhookEvents("ifood", [ev("c2", "placed", "B")], { db });
  assert.equal(await proc.processEvent(f, deps), "pending");
  assert.equal(down, 1);
  adapter.state.failFetch = "rejected";
  assert.equal(await proc.processEvent(f, deps), "ignored");
  assert.equal(down, 1); // a refusal is not an outage
});

test("process: an event without a store id is retried by reconcile and lands via the order's store", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const noStore = { ...ev("ns1", "placed", "NS"), storeId: "" };
  await proc.storeWebhookEvents("ifood", [noStore], { db });
  await proc.reconcileRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(db.orders.get("ifood:NS")?.restaurantId, "r1");
  assert.equal(db.events.get("ifood:ns1").processed, true);
});

test("process: reconcile makes no further platform call to a channel after its first UNAVAILABLE", async () => {
  // Poll fails: stored placed events wait (no fetch), status events still apply, nothing is acked.
  const db = fakeDb();
  const adapter = fakeAdapter();
  db.orders.set("ifood:K", { id: "oK", status: "recebido", channel: "ifood", externalId: "K", restaurantId: "r1" });
  await proc.storeWebhookEvents("ifood", [ev("p1", "placed", "P1"), ev("k1", "cancelled", "K")], { db });
  adapter.pollEvents = async () => {
    throw unavailable();
  };
  const r = await proc.reconcileRestaurant("r1", { db, adapterFor: () => adapter });
  assert.deepEqual(adapter.calls.fetch, []);
  assert.equal(db.orders.get("ifood:K").status, "cancelado");
  assert.equal(db.events.get("ifood:p1").processed, false);
  assert.equal(r.pending, 1);
  // Fetch fails on the first placed event: the next ones are not fetched in this run.
  const db2 = fakeDb();
  const a2 = fakeAdapter({ poll: [ev("q1", "placed", "Q1"), ev("q2", "placed", "Q2"), ev("q3", "placed", "Q3")] });
  a2.state.failFetch = true;
  const r2 = await proc.reconcileRestaurant("r1", { db: db2, adapterFor: () => a2 });
  assert.equal(a2.calls.fetch.length, 1);
  assert.equal(r2.pending, 3);
  assert.deepEqual(a2.calls.ack, []);
});

test("process: reconcile checks the deadline before each event", async () => {
  let t = Date.parse("2026-12-18T12:00:00.000Z");
  const db = fakeDb();
  const adapter = fakeAdapter({ poll: [ev("d1", "placed", "D1"), ev("d2", "placed", "D2"), ev("d3", "placed", "D3")] });
  const fetch = adapter.fetchOrder;
  adapter.fetchOrder = async (id) => {
    t += 10_000;
    return fetch(id);
  };
  const r = await proc.reconcileRestaurant("r1", {
    db,
    adapterFor: () => adapter,
    now: () => new Date(t),
    deadline: new Date(t + 15_000),
  });
  assert.deepEqual(adapter.calls.fetch, ["D1", "D2"]); // started at 0 s and 10 s; 20 s is past 15 s
  assert.equal(r.processed, 2);
  assert.equal(r.pending, 1);
  assert.equal(db.events.get("ifood:d3").processed, false);
  assert.deepEqual(adapter.calls.ack.flat().sort(), ["d1", "d2"]);
});

test("process: reconcileAll retries young pending placed events every run, whatever the claim", async () => {
  const db = fakeDb();
  db.autoAcceptOnCreate = true;
  const adapter = fakeAdapter();
  await proc.storeWebhookEvents("ifood", [ev("y1", "placed", "Y1"), ev("y2", "placed", "Y2"), ev("y3", "placed", "Y3")], { db });
  const ago = (ms) => new Date(Date.now() - ms);
  db.events.get("ifood:y1").receivedAt = ago(25_000); // due
  db.events.get("ifood:y2").receivedAt = ago(5_000); // the webhook may still be retrying
  db.events.get("ifood:y3").receivedAt = ago(31 * 60_000); // left to the 5-minute reconcile
  db.claims.add("r1"); // reconciled a minute ago: no claim this run
  const out = await proc.reconcileAll({ db, adapterFor: () => adapter });
  assert.deepEqual(adapter.calls.fetch, ["Y1"]);
  assert.equal(db.orders.get("ifood:Y1").status, "recebido");
  assert.deepEqual(out.outbox, { sent: 1, failed: 0 }); // its confirm goes out in the same run
  assert.equal(out.reconciled, 0);
  // An unreachable platform stops that channel's retries for the run.
  const db2 = fakeDb();
  const a2 = fakeAdapter();
  a2.state.failFetch = true;
  await proc.storeWebhookEvents("ifood", [ev("z1", "placed", "Z1"), ev("z2", "placed", "Z2")], { db: db2 });
  for (const id of ["z1", "z2"]) db2.events.get("ifood:" + id).receivedAt = ago(60_000);
  db2.claims.add("r1");
  await proc.retryPendingPlaced({ db: db2, adapterFor: () => a2 });
  assert.equal(a2.calls.fetch.length, 1);
});

test("process: syncRestaurant auto-accepts and drains only that restaurant, then reconciles it", async () => {
  const links = [
    { restaurantId: "r1", channel: "ifood", storeId: "m-1" },
    { restaurantId: "r2", channel: "ifood", storeId: "m-2" },
  ];
  const db = fakeDb({ links });
  const old = "2026-12-18T11:50:00.000Z";
  db.orders.set("ifood:a", { id: "oa", status: "aguardando_aceite", createdAt: old, channel: "ifood", externalId: "a", restaurantId: "r1" });
  db.orders.set("ifood:b", { id: "ob", status: "aguardando_aceite", createdAt: old, channel: "ifood", externalId: "b", restaurantId: "r2" });
  const adapter = fakeAdapter();
  await proc.syncRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(db.orders.get("ifood:a").status, "recebido");
  assert.equal(db.orders.get("ifood:b").status, "aguardando_aceite");
  assert.deepEqual(adapter.calls.send.map((s) => s.externalId), ["a"]);
  assert.deepEqual(adapter.calls.poll, [["m-1"]]);
  // A second board poll: nothing due, the reconcile claim is taken, no platform call.
  await proc.syncRestaurant("r1", { db, adapterFor: () => adapter });
  assert.equal(adapter.calls.send.length, 1);
  assert.equal(adapter.calls.poll.length, 1);
  // Never throws.
  const broken = fakeDb();
  broken.dueAutoAccept = async () => {
    throw new Error("db down");
  };
  broken.claimOutbox = async () => {
    throw new Error("db down");
  };
  await proc.syncRestaurant("r1", { db: broken, adapterFor: () => fakeAdapter() });
});

test("webhook: a placed event is fetched again after 2, 5 and 10 s, then its confirm is sent", async () => {
  let t = Date.parse("2026-12-18T12:00:00.000Z");
  const slept = [];
  const { deps, db, adapter } = webhookDeps({
    now: () => new Date(t),
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  });
  db.autoAcceptOnCreate = true;
  let failures = 2;
  const fetch = adapter.fetchOrder;
  adapter.fetchOrder = async (id) => {
    if (failures-- > 0) {
      adapter.calls.fetch.push(id);
      throw unavailable();
    }
    return fetch(id);
  };
  const body = JSON.stringify([{ id: "r1", kind: "placed", orderId: "R" }]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  await r.after();
  assert.deepEqual(slept, [2000, 5000]);
  assert.deepEqual(adapter.calls.fetch, ["R", "R", "R"]);
  assert.equal(db.orders.get("ifood:R").status, "recebido");
  assert.deepEqual(adapter.calls.send, [{ action: "confirm", externalId: "R", payload: {} }]);
  assert.equal(db.outbox[0].done, true);
});

test("webhook: fetch retries stop inside the 20 s budget and leave the event pending", async () => {
  let t = Date.parse("2026-12-18T12:00:00.000Z");
  const slept = [];
  const { deps, db, adapter } = webhookDeps({
    now: () => new Date(t),
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  });
  adapter.state.failFetch = true;
  const fetch = adapter.fetchOrder;
  adapter.fetchOrder = async (id) => {
    t += 3_000; // each attempt takes 3 s
    return fetch(id);
  };
  const body = JSON.stringify([{ id: "s1", kind: "placed", orderId: "S" }]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  await r.after();
  // 0-3 s, wait 2 -> 5-8 s, wait 5 -> 13-16 s; 16 + 10 is past 20: no third retry.
  assert.deepEqual(slept, [2000, 5000]);
  assert.equal(adapter.calls.fetch.length, 3);
  assert.equal(db.events.get("ifood:s1").processed, false);
  // No order, nothing to send.
  assert.deepEqual(adapter.calls.send, []);
});

test("webhook: status events are never retried; a created order without queued calls sends nothing", async () => {
  const slept = [];
  const { deps, adapter } = webhookDeps({ sleep: async (ms) => slept.push(ms) });
  const body = JSON.stringify([{ id: "n1", kind: "cancelled", orderId: "nope" }, { id: "n2", kind: "placed", orderId: "N" }]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  await r.after();
  assert.deepEqual(slept, []);
  assert.deepEqual(adapter.calls.send, []);
});

test("purgeEventsBestEffort never fails the courier purge", async () => {
  const seen = [];
  assert.equal(await http.purgeEventsBestEffort(async () => ({ data: 4, error: null }), (e) => seen.push(e)), 4);
  assert.equal(await http.purgeEventsBestEffort(async () => ({ data: null, error: { code: "PGRST202" } }), (e) => seen.push(e)), 0);
  assert.equal(await http.purgeEventsBestEffort(async () => { throw new Error("network"); }, (e) => seen.push(e)), 0);
  assert.equal(seen.length, 2);
  const route = fs.readFileSync("src/app/api/cron/purge-courier-locations/route.ts", "utf8");
  assert.match(route, /purgeEventsBestEffort\(/);
  assert.doesNotMatch(route, /if \(events\.error\) throw/);
});

test("platform route: a stale order says it was updated, and the board reloads on that 409", () => {
  // Found on the iFood test store: iFood concluded the order while the delivery-code dialog was open.
  const route = fs.readFileSync("src/app/api/restaurants/[id]/orders/[orderId]/platform/route.ts", "utf8");
  assert.match(route, /error\.message === "STALE_ORDER"/);
  assert.match(route, /"Este pedido já foi atualizado pela plataforma ou por outra pessoa\. A lista foi atualizada\."/);
  assert.doesNotMatch(route, /export const STALE/); // a route file only exports handlers and config
  const boardSource = fs.readFileSync("src/components/order-board.tsx", "utf8");
  assert.match(boardSource, /err\.status === 409\) \{[\s\S]{0,400}setNotice\(err\.message\);\s*await onChanged\(\);/);
});

test("board: a background tab keeps polling, since Realtime can go quiet with no error", () => {
  // Found after the iFood homologation: a board tab open for 40 minutes still had its channel
  // "joined", yet got no events, and the hidden tab skipped the poll, so #301 sat in "Saiu para
  // entrega" for 18 minutes. The new-order alert of a background tab depends on this poll too.
  const admin = fs.readFileSync("src/components/connected-admin.tsx", "utf8");
  assert.match(admin, /const timer = setInterval\(\(\) => void refresh\(\), 15000\);/);
  assert.doesNotMatch(admin, /setInterval\(\(\) => \{\s*if \(!document\.hidden\)/);
});

test("webhook and cron routes export maxDuration 60", () => {
  for (const file of ["src/app/api/marketplaces/[channel]/webhook/route.ts", "src/app/api/cron/marketplaces-reconcile/route.ts"]) {
    assert.match(fs.readFileSync(file, "utf8"), /^export const maxDuration = 60;$/m, file);
  }
});

const W = (over) => ({ id: "w", number: 12, channel: "ifood", status: "recebido", cancel_request: null, cancellation_reason: null, ...over });

test("board: platform cancellations alert once, with the separate hint past acceptance", () => {
  const first = board.watchPlatformOrders(null, [W({ status: "em_preparo" }), W({ id: "own", channel: "propria", status: "recebido" })]);
  assert.deepEqual(first.notices, []); // first load is never news
  const waiting = board.watchPlatformOrders(first.next, [W({ status: "em_preparo" }), W({ id: "v", number: 13, status: "aguardando_aceite" })]);
  assert.deepEqual(waiting.notices, []);
  const cancelled = board.watchPlatformOrders(waiting.next, [
    W({ status: "cancelado", cancellation_reason: "Cliente desistiu." }),
    W({ id: "v", number: 13, status: "cancelado", cancellation_reason: "" }),
  ]);
  assert.deepEqual(cancelled.notices, [
    { id: "cancel:w", text: "Pedido #12 do iFood cancelado: Cliente desistiu. Separe o pedido se já estiver em preparo." },
    { id: "cancel:v", text: "Pedido #13 do iFood cancelado: sem motivo informado." },
  ]);
  // Seen once: the next refresh is quiet.
  assert.deepEqual(board.watchPlatformOrders(cancelled.next, [W({ status: "cancelado" })]).notices, []);
  // Own orders never alert.
  const own = board.watchPlatformOrders(first.next, [W({ id: "own", channel: "propria", status: "cancelado" })]);
  assert.deepEqual(own.notices, []);
});

test("board: our own cancellation is quiet when it lands; a refusal alerts once", () => {
  const pending = board.watchPlatformOrders(null, [W({ cancel_request: { kind: "merchant", reason: "Falta" } })]);
  assert.deepEqual(board.watchPlatformOrders(pending.next, [W({ status: "cancelado", cancellation_reason: "Falta" })]).notices, []);
  const refused = board.watchPlatformOrders(pending.next, [W({ cancel_request: { kind: "merchant_refused", reason: "Falta", platform_reason: "Pedido já saiu." } })]);
  assert.deepEqual(refused.notices, [{ id: "refused:w", text: "O iFood recusou o cancelamento do pedido #12. Pedido já saiu." }]);
  assert.deepEqual(board.watchPlatformOrders(refused.next, [W({ cancel_request: { kind: "merchant_refused" } })]).notices, []);
});

test("board: cancel request kinds, manual delivery and countdown announcements", () => {
  assert.equal(board.cancelRequestKind(W({ cancel_request: { reason: "x" } })), "customer");
  assert.equal(board.cancelRequestKind(W({ cancel_request: { kind: "merchant" } })), "merchant");
  assert.equal(board.cancelRequestKind(W({ cancel_request: { kind: "merchant_refused" } })), "merchant_refused");
  assert.equal(board.cancelRequestKind(W({})), null);
  assert.equal(board.cancelRequestKind(W({ channel: "propria", cancel_request: { reason: "x" } })), null);
  const collected = { channel: "ifood", external_logistics: true, fulfillment: "entrega" };
  assert.equal(board.canMarkDelivered({ ...collected, status: "pronto" }), true);
  assert.equal(board.canMarkDelivered({ ...collected, status: "saiu_para_entrega" }), true);
  assert.equal(board.canMarkDelivered({ ...collected, status: "em_preparo" }), false);
  assert.equal(board.canMarkDelivered({ ...collected, external_logistics: false, status: "pronto" }), false);
  assert.equal(board.canMarkDelivered({ ...collected, channel: "propria", status: "pronto" }), false);
  const placed = Date.parse("2026-12-18T12:00:00.000Z");
  const o = { id: "c", channel: "ifood", status: "aguardando_aceite", created_at: new Date(placed).toISOString() };
  assert.equal(board.countdownAnnouncement(o, placed + 60_000), "");
  const warn = board.countdownAnnouncement(o, placed + 5.5 * 60_000);
  assert.equal(warn, board.countdownAnnouncement(o, placed + 6 * 60_000)); // same text every second
  assert.match(warn, /acabando/);
  assert.match(board.countdownAnnouncement(o, placed + 9 * 60_000), /esgotado/);
});

test("board: a restaurant cancellation unanswered for 15 minutes is stale and alerts once", () => {
  const t0 = Date.parse("2026-12-18T12:00:00.000Z");
  const pending = W({ cancel_request: { kind: "merchant", reason: "Falta", requested_at: new Date(t0).toISOString() } });
  assert.equal(board.isStaleCancel(pending, t0 + 14 * 60_000), false);
  assert.equal(board.isStaleCancel(pending, t0 + 15 * 60_000), true);
  assert.equal(board.isStaleCancel({ ...pending, status: "cancelado" }, t0 + 20 * 60_000), false);
  assert.equal(board.isStaleCancel(W({ cancel_request: { reason: "cliente" } }), t0 + 20 * 60_000), false);
  assert.equal(board.isStaleCancel({ ...pending, channel: "propria" }, t0 + 20 * 60_000), false);
  assert.equal(board.isStaleCancel(W({ cancel_request: { kind: "merchant" } }), t0 + 20 * 60_000), false); // no time
  assert.equal(board.staleCancelText(pending), "Sem resposta do iFood há 15 min — confira no portal");
  const seen = new Set();
  assert.deepEqual(board.staleCancelNotices([pending], t0 + 60_000, seen), []);
  assert.deepEqual(board.staleCancelNotices([pending, W({ id: "own", channel: "propria" })], t0 + 16 * 60_000, seen), [
    { id: "stale:w", text: "Pedido #12: Sem resposta do iFood há 15 min — confira no portal." },
  ]);
  assert.deepEqual(board.staleCancelNotices([pending], t0 + 17 * 60_000, seen), []); // once
});

test("board: an early refusal (seen before our request) stays hidden", () => {
  const early = W({ cancel_request: { kind: "merchant_refused", early: true } });
  assert.equal(board.cancelRequestKind(early), null);
  const first = board.watchPlatformOrders(null, [W({})]);
  assert.deepEqual(board.watchPlatformOrders(first.next, [early]).notices, []);
  assert.equal(board.cancelRequestKind(W({ cancel_request: { kind: "merchant_refused", early: false } })), "merchant_refused");
});

// ---- 026: iFood homologation (display data, delivery code, acknowledgment of every event) ----
const info = load("src/lib/marketplaces/info.ts");

test("ifood: order info has the card brand, cash due, CPF, pickup code, notes and who pays each discount", async () => {
  const base = strip(json(FX + "order-own.raw.json"));
  const raw = {
    ...base,
    extraInfo: "  Mandar   talheres ",
    customer: { ...base.customer, documentNumber: "123.456.789-09" },
    delivery: { ...base.delivery, pickupCode: "4321", observations: "Deixar na portaria" },
    payments: {
      prepaid: 32,
      pending: 25,
      methods: [
        { value: 25, type: "OFFLINE", method: "CASH", cash: { changeFor: 50 } },
        { value: 32, type: "ONLINE", method: "CREDIT", card: { brand: "VISA" } },
      ],
    },
    benefits: [
      { value: 10, target: "CART", sponsorshipValues: [{ name: "IFOOD", value: 6 }, { name: "MERCHANT", value: 4 }] },
      { value: 5, target: "DELIVERY_FEE", sponsorshipValues: [{ name: "IFOOD", value: 5 }, { name: "MERCHANT", value: 0 }] },
      { value: 0, target: "ITEM", sponsorshipValues: [] },
    ],
  };
  const f = makeFake({ [`GET /order/v1.0/orders/${raw.id}`]: res(200, raw) });
  const order = await f.adapter.fetchOrder(raw.id);
  assert.deepEqual(order.info, {
    paymentDetail: "Dinheiro R$ 25,00 + Crédito VISA R$ 32,00",
    cashDueCents: 2500,
    document: "12345678909",
    pickupCode: "4321",
    deliveryNotes: "Deixar na portaria",
    notes: "Mandar talheres",
    benefits: [
      { label: "Desconto no pedido", valueCents: 1000, sponsors: [{ name: "iFood", valueCents: 600 }, { name: "Loja", valueCents: 400 }] },
      { label: "Desconto na taxa de entrega", valueCents: 500, sponsors: [{ name: "iFood", valueCents: 500 }] },
    ],
  });
  assert.deepEqual(order.payment, { method: "dinheiro", changeForCents: 5000 });
  // A takeout note is an order note; a document that is neither a CPF nor a CNPJ is left out.
  const take = {
    ...raw,
    id: "o-take-x",
    orderType: "TAKEOUT",
    extraInfo: "",
    takeout: { mode: "DEFAULT", observations: "Retira o Zé" },
    customer: { ...raw.customer, documentNumber: "123" },
  };
  const g = makeFake({ "GET /order/v1.0/orders/o-take-x": res(200, take) });
  const t = (await g.adapter.fetchOrder("o-take-x")).info;
  assert.equal(t.notes, "Retira o Zé");
  assert.equal(t.document, null);
});

test("ifood: DELIVERY_DROP_CODE_REQUESTED maps to delivery_code_requested", () => {
  const { adapter } = makeFake({});
  const at = "2026-12-22T11:51:07.659Z";
  const evs = adapter.parseWebhook([
    { id: "d1", code: "DDCR", fullCode: "DELIVERY_DROP_CODE_REQUESTED", orderId: "o-1", merchantId: "m-1", createdAt: at },
    { id: "d2", code: "DDCR", orderId: "o-2", merchantId: "m-1", createdAt: at },
  ]);
  assert.deepEqual(evs.map((e) => e.kind), ["delivery_code_requested", "delivery_code_requested"]);
  assert.equal(evs[0].externalOrderId, "o-1");
});

test("ifood: verifyDeliveryCode posts the code; 400, 422, valid:false or success:false is a wrong code; other failures throw", async () => {
  const path = "POST /order/v1.0/orders/o-1/verifyDeliveryCode";
  let sent;
  const ok = makeFake({
    [path]: (init) => {
      sent = JSON.parse(init.body);
      return res(200, { valid: true });
    },
  });
  assert.equal(await ok.adapter.verifyDeliveryCode("o-1", "6543"), true);
  assert.deepEqual(sent, { code: "6543" });
  // The iFood test store answered a wrong code with 400; the docs say 422. Both: type it again.
  assert.equal(await makeFake({ [path]: res(400, { message: "Invalid delivery code" }) }).adapter.verifyDeliveryCode("o-1", "0000"), false);
  assert.equal(await makeFake({ [path]: res(422, { message: "Invalid code" }) }).adapter.verifyDeliveryCode("o-1", "0000"), false);
  assert.equal(await makeFake({ [path]: res(200, { valid: false }) }).adapter.verifyDeliveryCode("o-1", "0000"), false);
  // The API reference answers {"success": ...} ("confirmed or not").
  assert.equal(await makeFake({ [path]: res(200, { success: false }) }).adapter.verifyDeliveryCode("o-1", "0000"), false);
  assert.equal(await makeFake({ [path]: res(200, { success: true }) }).adapter.verifyDeliveryCode("o-1", "6543"), true);
  const down = await codeOf(makeFake({ [path]: res(503, {}) }).adapter.verifyDeliveryCode("o-1", "1234"));
  assert.equal(down.code, "MARKETPLACE_UNAVAILABLE");
  const refused = await codeOf(makeFake({ [path]: res(404, { message: "Order not eligible" }) }).adapter.verifyDeliveryCode("o-1", "1234"));
  assert.equal(refused.code, "MARKETPLACE_REJECTED");
  assert.equal((await codeOf(adapterMod.getAdapter("99food").verifyDeliveryCode("x", "1234"))).code, "MARKETPLACE_UNAVAILABLE");
});

test("process: a delivery code request flags the order; before its order it waits", async () => {
  const db = fakeDb();
  const adapter = fakeAdapter();
  const deps = { db, adapter };
  const [early] = await proc.storeWebhookEvents("ifood", [ev("c0", "delivery_code_requested", "A")], { db });
  assert.equal(await proc.processEvent(early, deps), "pending");
  assert.equal(db.events.get("ifood:c0").processed, false);
  const [placed] = await proc.storeWebhookEvents("ifood", [ev("p1", "placed", "A")], { db });
  await proc.processEvent(placed, deps);
  assert.equal(await proc.processEvent(early, deps), "applied");
  assert.equal(db.orders.get("ifood:A").deliveryCodeRequired, true);
  assert.equal(db.events.get("ifood:c0").processed, true);
});

test("webhook: settled events are acknowledged after processing; pending ones are not; an ack failure is harmless", async () => {
  const { deps, adapter } = webhookDeps();
  const body = JSON.stringify([
    { id: "k1", kind: "placed", orderId: "A" },
    { id: "k2", kind: "confirmed", orderId: "A" },
    { id: "k3", kind: "cancelled", orderId: "Z" }, // no order Z yet: stays pending for the reconcile
  ]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  await r.after();
  assert.deepEqual(adapter.calls.ack, [["k1", "k2"]]);
  const other = webhookDeps();
  other.adapter.ackEvents = async () => {
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE" });
  };
  const again = await http.handleWebhook("ifood", body, signed(body), other.deps);
  await again.after(); // never throws
  assert.equal(other.db.events.get("ifood:k1").processed, true);
});

test("order info: read defensively, CPF/CNPJ formatted, who pays each discount, change to bring, delivery code", () => {
  assert.equal(info.readOrderInfo(null), null);
  assert.equal(info.readOrderInfo([1]), null);
  assert.equal(info.readOrderInfo("x"), null);
  const read = info.readOrderInfo({
    paymentDetail: "  Crédito   VISA ",
    cashDueCents: -5,
    document: "123",
    pickupCode: 42,
    deliveryNotes: "Portão azul",
    benefits: [
      {
        label: "Desconto no pedido",
        valueCents: 500,
        sponsors: [{ name: "iFood", valueCents: 300 }, { name: "Loja", valueCents: 200 }, { name: "", valueCents: 1 }, "x"],
      },
      { label: "Desconto", valueCents: 0 },
      null,
    ],
  });
  assert.deepEqual(read, {
    paymentDetail: "Crédito VISA",
    cashDueCents: null,
    document: null,
    pickupCode: null,
    deliveryNotes: "Portão azul",
    notes: null,
    benefits: [{ label: "Desconto no pedido", valueCents: 500, sponsors: [{ name: "iFood", valueCents: 300 }, { name: "Loja", valueCents: 200 }] }],
  });
  assert.equal(info.documentLabel("12345678909"), "CPF 123.456.789-09");
  assert.equal(info.documentLabel("12345678000195"), "CNPJ 12.345.678/0001-95");
  const brl = (c) => `R$ ${(c / 100).toFixed(2).replace(".", ",")}`;
  assert.equal(info.benefitLine(read.benefits[0], brl), "Desconto no pedido -R$ 5,00 (quem paga: iFood R$ 3,00, Loja R$ 2,00)");
  assert.equal(info.benefitLine({ label: "Desconto", valueCents: 100, sponsors: [] }, brl), "Desconto -R$ 1,00");
  assert.equal(info.changeToBring(10000, 4500), 5500);
  assert.equal(info.changeToBring(4500, 4500), null);
  assert.equal(info.changeToBring(null, 4500), null);
  const coded = { channel: "ifood", fulfillment: "entrega", external_logistics: false, delivery_code_required: true };
  assert.equal(info.needsDeliveryCode(coded), true);
  assert.equal(info.needsDeliveryCode({ ...coded, external_logistics: null }), true);
  assert.equal(info.needsDeliveryCode({ ...coded, external_logistics: true }), false);
  assert.equal(info.needsDeliveryCode({ ...coded, fulfillment: "retirada" }), false);
  assert.equal(info.needsDeliveryCode({ ...coded, channel: "propria" }), false);
  assert.equal(info.needsDeliveryCode({ ...coded, delivery_code_required: undefined }), false);
});

// --- Conectar iFood: each restaurant's own authorization (connect.ts, secret-box.ts) ---
const box = load("src/lib/marketplaces/secret-box.ts");
const cx = load("src/lib/marketplaces/connect.ts");
const TOKEN_ROUTE = "POST /authentication/v1.0/oauth/token";
const USER_CODE_ROUTE = "POST /authentication/v1.0/oauth/userCode";
const ORDER_X = "GET /order/v1.0/orders/x";
const orderX = () => res(200, strip(json(FX + "order-own.raw.json")));
const formOf = (body) => Object.fromEntries(new URLSearchParams(body));
const jwtOf = (payload) => `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
// A fresh app client id per test: the app token cache is per instance (module level).
const connectEnv = () => ({
  IFOOD_API_URL: "https://api.test",
  IFOOD_CLIENT_ID: "app-" + Math.random(),
  IFOOD_CLIENT_SECRET: "app-secret",
  IFOOD_CONNECT_CLIENT_ID: "dist-id",
  IFOOD_CONNECT_CLIENT_SECRET: "dist-secret",
});

function memCredentials(clock) {
  const creds = new Map();
  const codes = new Map();
  const stores = new Map([["m-1", "r1"]]);
  const broken = [];
  return {
    creds, codes, stores, broken,
    async getCredentials(r) {
      const c = creds.get(r);
      return c ? { ...c } : null;
    },
    async claimCredentials(r, leaseSeconds) {
      const c = creds.get(r);
      if (!c || c.brokenAt !== null || (c.leaseUntil !== null && c.leaseUntil > clock.t)) return null;
      c.leaseUntil = clock.t + leaseSeconds * 1000;
      return { ...c };
    },
    async connect(r, c) {
      creds.set(r, { ...c, brokenAt: null, leaseUntil: null });
      codes.delete(r);
    },
    async saveRefreshed(r, c) {
      const cur = creds.get(r);
      if (cur && cur.leaseUntil !== null) creds.set(r, { ...cur, ...c, leaseUntil: null });
    },
    async releaseLease(r) {
      const c = creds.get(r);
      if (c) c.leaseUntil = null;
    },
    async markBroken(r, message, refreshToken) {
      const c = creds.get(r);
      if (!c || c.refreshToken !== refreshToken) return false;
      Object.assign(c, { brokenAt: clock.t, leaseUntil: null });
      broken.push({ restaurantId: r, message });
      return true;
    },
    async saveConnectCode(r, verifier, expiresAt) {
      codes.set(r, { verifier, expiresAt });
    },
    async connectCode(r) {
      const c = codes.get(r);
      return c && c.expiresAt > clock.t ? c.verifier : null;
    },
    async restaurantOfStore(storeId) {
      return stores.get(storeId) ?? null;
    },
  };
}

function connectFake(routes = {}, clock = { t: 1_000_000 }) {
  const calls = [];
  const sleeps = [];
  const store = memCredentials(clock);
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const call = { method: init.method ?? "GET", path: u.pathname, headers: init.headers ?? {}, body: init.body };
    calls.push(call);
    const r = routes[`${call.method} ${u.pathname}`];
    if (!r) throw new Error("no route " + call.method + " " + u.pathname);
    return typeof r === "function" ? r(call, calls) : r;
  };
  const deps = { fetch, env: connectEnv(), now: () => clock.t, store, sleep: async (ms) => void sleeps.push(ms) };
  return { deps, calls, store, clock, sleeps };
}

// A restaurant that already connected: its tokens sealed as connect.ts keeps them.
function connected(store, clock, { access = "rtok-1", refresh = "ref-1", ttl = 3 * 3600_000, secret = "dist-secret", restaurantId = "r1" } = {}) {
  store.creds.set(restaurantId, {
    accessToken: box.sealSecret(access, secret, `${restaurantId}:access`),
    accessExpiresAt: clock.t + ttl,
    refreshToken: box.sealSecret(refresh, secret, `${restaurantId}:refresh`),
    brokenAt: null,
    leaseUntil: null,
  });
}

const USER_CODE_ANSWER = {
  userCode: "HJLX-LPSQ",
  authorizationCodeVerifier: "ver-1",
  verificationUrl: "https://portal.ifood.com.br/apps/code",
  verificationUrlComplete: "https://portal.ifood.com.br/apps/code?c=HJLX-LPSQ",
  expiresIn: 600,
};

test("secret box: seals and opens; another key, restaurant or field, or one changed byte opens to null", () => {
  const sealed = box.sealSecret("tok-123", "k1", "r1:access");
  assert.ok(!sealed.includes("tok-123"));
  assert.equal(box.openSecret(sealed, "k1", "r1:access"), "tok-123");
  assert.notEqual(box.sealSecret("tok-123", "k1", "r1:access"), sealed); // random IV
  assert.equal(box.openSecret(sealed, "k2", "r1:access"), null);
  assert.equal(box.openSecret(sealed, "k1", "r2:access"), null);
  assert.equal(box.openSecret(sealed, "k1", "r1:refresh"), null);
  const parts = sealed.split(".");
  const bytes = Buffer.from(parts[2], "base64url");
  bytes[0] ^= 1;
  assert.equal(box.openSecret([parts[0], parts[1], bytes.toString("base64url")].join("."), "k1", "r1:access"), null);
  for (const junk of ["", "v1", "v1..", "v2.a.b", "nope", null]) assert.equal(box.openSecret(junk, "k1", "r1:access"), null);
});

test("connect: start asks iFood for a link code with the Conectar iFood app and keeps the verifier on the server", async () => {
  const { deps, calls, store, clock } = connectFake({ [USER_CODE_ROUTE]: res(200, USER_CODE_ANSWER) });
  const out = await cx.startIfoodConnect("r1", deps);
  assert.deepEqual(out, {
    userCode: "HJLX-LPSQ",
    verificationUrlComplete: "https://portal.ifood.com.br/apps/code?c=HJLX-LPSQ",
    expiresAt: new Date(clock.t + 600_000).toISOString(),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.deepEqual(formOf(calls[0].body), { clientId: "dist-id" });
  assert.deepEqual(store.codes.get("r1"), { verifier: "ver-1", expiresAt: clock.t + 600_000 });
});

test("connect: start needs the Conectar iFood keys; a link off iFood's portal is never shown; a bad answer saves nothing", async () => {
  const off = connectFake({ [USER_CODE_ROUTE]: res(200, USER_CODE_ANSWER) });
  delete off.deps.env.IFOOD_CONNECT_CLIENT_ID;
  assert.equal((await codeOf(cx.startIfoodConnect("r1", off.deps))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(off.calls.length, 0);
  const odd = connectFake({ [USER_CODE_ROUTE]: res(200, { ...USER_CODE_ANSWER, verificationUrlComplete: "https://evil.test/apps/code?c=HJLX-LPSQ" }) });
  assert.equal((await cx.startIfoodConnect("r1", odd.deps)).verificationUrlComplete, "https://portal.ifood.com.br/apps/code?c=HJLX-LPSQ");
  const answers = [
    res(200, { userCode: "X" }),
    res(500, {}),
    () => {
      throw new Error("down");
    },
  ];
  for (const answer of answers) {
    const f = connectFake({ [USER_CODE_ROUTE]: answer });
    assert.equal((await codeOf(cx.startIfoodConnect("r1", f.deps))).code, "MARKETPLACE_UNAVAILABLE");
    assert.equal(f.store.codes.size, 0);
  }
});

test("connect: finish trades the authorization code, keeps the tokens sealed and returns the stores the token covers", async () => {
  const access = jwtOf({ merchant_scope: ["m-1:order", "m-1:merchant"], merchant_scoped: true });
  const { deps, calls, store, clock } = connectFake({
    [TOKEN_ROUTE]: res(200, { accessToken: access, refreshToken: "ref-1", type: "bearer", expiresIn: 10800 }),
  });
  store.codes.set("r1", { verifier: "ver-1", expiresAt: clock.t + 60_000 });
  assert.deepEqual(await cx.finishIfoodConnect("r1", " AUTH-1 ", deps), { merchants: ["m-1"] });
  assert.deepEqual(formOf(calls[0].body), {
    grantType: "authorization_code",
    clientId: "dist-id",
    clientSecret: "dist-secret",
    authorizationCode: "AUTH-1",
    authorizationCodeVerifier: "ver-1",
  });
  const saved = store.creds.get("r1");
  assert.ok(!saved.accessToken.includes(access.split(".")[1]));
  assert.ok(!saved.refreshToken.includes("ref-1"));
  assert.equal(box.openSecret(saved.accessToken, "dist-secret", "r1:access"), access);
  assert.equal(box.openSecret(saved.refreshToken, "dist-secret", "r1:refresh"), "ref-1");
  assert.equal(saved.accessExpiresAt, clock.t + 10_800_000);
  assert.equal(store.codes.has("r1"), false); // used once
});

test("connect: finish without a code in progress is CONNECT_EXPIRED; a refused code is CONNECT_CODE_INVALID and can be typed again", async () => {
  const none = connectFake({ [TOKEN_ROUTE]: res(200, {}) });
  assert.equal((await codeOf(cx.finishIfoodConnect("r1", "AUTH-1", none.deps))).message, "CONNECT_EXPIRED");
  none.store.codes.set("r1", { verifier: "ver-1", expiresAt: none.clock.t - 1 });
  assert.equal((await codeOf(cx.finishIfoodConnect("r1", "AUTH-1", none.deps))).message, "CONNECT_EXPIRED");
  assert.equal(none.calls.length, 0);

  const refused = connectFake({ [TOKEN_ROUTE]: res(400, { error: { message: "invalid authorization code" } }) });
  refused.store.codes.set("r1", { verifier: "ver-1", expiresAt: refused.clock.t + 60_000 });
  assert.equal((await codeOf(cx.finishIfoodConnect("r1", "AUTH-X", refused.deps))).message, "CONNECT_CODE_INVALID");
  assert.equal(refused.store.creds.size, 0);
  assert.ok(refused.store.codes.has("r1"));

  const down = connectFake({ [TOKEN_ROUTE]: res(503, {}) });
  down.store.codes.set("r1", { verifier: "ver-1", expiresAt: down.clock.t + 60_000 });
  assert.equal((await codeOf(cx.finishIfoodConnect("r1", "AUTH-1", down.deps))).code, "MARKETPLACE_UNAVAILABLE");

  // An answer without both tokens saves nothing.
  const partial = connectFake({ [TOKEN_ROUTE]: res(200, { accessToken: "a", expiresIn: 10800 }) });
  partial.store.codes.set("r1", { verifier: "ver-1", expiresAt: partial.clock.t + 60_000 });
  assert.equal((await codeOf(cx.finishIfoodConnect("r1", "AUTH-1", partial.deps))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(partial.store.creds.size, 0);
});

test("connect: merchantsOf reads the stores from the token's merchant_scope; anything else is no store", () => {
  assert.deepEqual(cx.merchantsOf(jwtOf({ merchant_scope: ["a-1:order", "b-2:order", "a-1:merchant"] })), ["a-1", "b-2"]);
  const odd = ["nope", "a.b", "a.%%%.c", jwtOf({}), jwtOf({ merchant_scope: "a-1:order" }), jwtOf({ merchant_scope: [1, ":order", "x".repeat(200) + ":order"] })];
  for (const token of odd) assert.deepEqual(cx.merchantsOf(token), []);
});

test("connect: a connected restaurant calls iFood with its own token; others keep the app token", async () => {
  const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(200, { accessToken: "app-tok", expiresIn: 3600 }) });
  connected(f.store, f.clock);
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  await cx.scopedIfoodAdapter({ storeId: "m-1" }, f.deps).fetchOrder("x");
  assert.deepEqual(f.calls.map((c) => [c.path, c.headers.Authorization]), [
    ["/order/v1.0/orders/x", "Bearer rtok-1"],
    ["/order/v1.0/orders/x", "Bearer rtok-1"],
  ]);
  // Not connected (or a store with no link): the app's client_credentials token, as before.
  await cx.scopedIfoodAdapter({ restaurantId: "r2" }, f.deps).fetchOrder("x");
  await cx.scopedIfoodAdapter({ storeId: "m-9" }, f.deps).fetchOrder("x");
  await cx.scopedIfoodAdapter({}, f.deps).fetchOrder("x");
  const tokenCalls = f.calls.filter((c) => c.path.includes("oauth"));
  assert.equal(tokenCalls.length, 1);
  assert.equal(formOf(tokenCalls[0].body).grantType, "client_credentials");
  assert.equal(formOf(tokenCalls[0].body).clientId, f.deps.env.IFOOD_CLIENT_ID);
  assert.deepEqual(f.calls.slice(-3).map((c) => c.headers.Authorization), ["Bearer app-tok", "Bearer app-tok", "Bearer app-tok"]);
});

test("connect: an expired token is refreshed once with the refresh token under the lease, and saved for the next call", async () => {
  const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(200, { accessToken: "rtok-2", refreshToken: "ref-2", expiresIn: 10800 }) });
  connected(f.store, f.clock, { ttl: -1 });
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.deepEqual(formOf(f.calls[0].body), { grantType: "refresh_token", clientId: "dist-id", clientSecret: "dist-secret", refreshToken: "ref-1" });
  assert.equal(f.calls[1].headers.Authorization, "Bearer rtok-2");
  const saved = f.store.creds.get("r1");
  assert.equal(box.openSecret(saved.accessToken, "dist-secret", "r1:access"), "rtok-2");
  assert.equal(box.openSecret(saved.refreshToken, "dist-secret", "r1:refresh"), "ref-2");
  assert.equal(saved.accessExpiresAt, f.clock.t + 10_800_000);
  assert.equal(saved.leaseUntil, null);
  // The next adapter reads the saved token: no refresh before it expires.
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.equal(f.calls.filter((c) => c.path.includes("oauth")).length, 1);
  assert.equal(f.calls.at(-1).headers.Authorization, "Bearer rtok-2");
});

test("connect: a refresh answer without a new refresh token keeps the old one", async () => {
  const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(200, { accessToken: "rtok-2", expiresIn: 10800 }) });
  connected(f.store, f.clock, { ttl: -1 });
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.equal(box.openSecret(f.store.creds.get("r1").refreshToken, "dist-secret", "r1:refresh"), "ref-1");
});

test("connect: a 401 on the restaurant's token refreshes it once and retries", async () => {
  let n = 0;
  const f = connectFake({
    [ORDER_X]: () => (++n === 1 ? res(401, {}) : orderX()),
    [TOKEN_ROUTE]: res(200, { accessToken: "rtok-2", refreshToken: "ref-2", expiresIn: 10800 }),
  });
  connected(f.store, f.clock);
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.deepEqual(f.calls.map((c) => c.headers.Authorization ?? "token"), ["Bearer rtok-1", "token", "Bearer rtok-2"]);
});

test("connect: a refused refresh marks the connection broken and asks the owner to connect again", async () => {
  const unauthorized = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(401, { error: { message: "unauthorized" } }) });
  connected(unauthorized.store, unauthorized.clock, { ttl: -1 });
  assert.equal((await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, unauthorized.deps).fetchOrder("x"))).reconnect, true);
  assert.equal(unauthorized.store.broken.length, 1);
  const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(400, { error: { message: "invalid refresh token" } }) });
  connected(f.store, f.clock, { ttl: -1 });
  const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
  assert.equal(e.code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(e.reconnect, true);
  assert.match(e.platformMessage, /Conecte o iFood de novo/);
  assert.deepEqual(f.store.broken.map((b) => b.restaurantId), ["r1"]);
  assert.match(f.store.broken[0].message, /Conecte o iFood de novo/);
  assert.equal(f.calls.filter((c) => c.path.includes("orders")).length, 0);
  // Broken: no platform call at all, and never the app token instead.
  const before = f.calls.length;
  const again = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
  assert.equal(again.reconnect, true);
  assert.equal(f.calls.length, before);
});

test("connect: tokens that no longer open (the app's secret changed) ask to connect again", async () => {
  const f = connectFake({ [ORDER_X]: orderX });
  connected(f.store, f.clock, { secret: "old-secret" });
  const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
  assert.equal(e.reconnect, true);
  assert.equal(f.store.broken.length, 1);
  assert.equal(f.calls.length, 0);
  // The keys gone from the server: unavailable, the connection kept for when they are back.
  const g = connectFake({ [ORDER_X]: orderX });
  connected(g.store, g.clock);
  delete g.deps.env.IFOOD_CONNECT_CLIENT_SECRET;
  assert.equal((await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, g.deps).fetchOrder("x"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(g.store.broken.length, 0);
  assert.equal(g.calls.length, 0);
});

test("connect: a refresh that cannot reach iFood releases the lease and is retried later", async () => {
  const f = connectFake({ [TOKEN_ROUTE]: res(503, {}) });
  connected(f.store, f.clock, { ttl: -1 });
  const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
  assert.equal(e.code, "MARKETPLACE_UNAVAILABLE");
  assert.notEqual(e.reconnect, true);
  assert.equal(f.store.creds.get("r1").leaseUntil, null);
  assert.equal(f.store.creds.get("r1").brokenAt, null);
  assert.equal(f.store.broken.length, 0);
});

test("connect: while another server refreshes the token, the call waits for the token it saves", async () => {
  const f = connectFake({ [ORDER_X]: orderX });
  connected(f.store, f.clock, { ttl: -1 });
  f.store.creds.get("r1").leaseUntil = f.clock.t + 20_000;
  f.deps.sleep = async () => connected(f.store, f.clock, { access: "rtok-9", refresh: "ref-9" });
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.deepEqual(f.calls.map((c) => c.headers.Authorization), ["Bearer rtok-9"]);
  // Still held after every wait: unavailable for now, nothing refreshed here.
  const g = connectFake({ [ORDER_X]: orderX });
  connected(g.store, g.clock, { ttl: -1 });
  g.store.creds.get("r1").leaseUntil = g.clock.t + 20_000;
  assert.equal((await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, g.deps).fetchOrder("x"))).code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(g.calls.length, 0);
  assert.ok(g.sleeps.length >= 1);
});

test("connect: the store check with a restaurant's token never renews it on 403", async () => {
  const f = connectFake({ "GET /events/v1.0/events:polling": res(403, { unauthorizedMerchants: ["m-2"] }) });
  connected(f.store, f.clock);
  assert.equal(await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).checkStoreAccess("m-2"), false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers["x-polling-merchants"], "m-2");
});

test("connect: polling a store the owner took out of the authorization stops the connection; nothing is polled again", async () => {
  const POLL = "GET /events/v1.0/events:polling";
  const f = connectFake({ [POLL]: res(403, { message: "Unauthorized merchants", unauthorizedMerchants: ["m-1"] }) });
  connected(f.store, f.clock);
  const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).pollEvents(["m-1"]));
  assert.equal(e.code, "MARKETPLACE_UNAVAILABLE");
  assert.equal(e.reconnect, true);
  assert.deepEqual(f.store.broken.map((b) => b.restaurantId), ["r1"]);
  assert.match(f.store.broken[0].message, /Conecte o iFood de novo/);
  // Broken: the next run makes no call to iFood (and never uses the app token instead).
  const before = f.calls.length;
  assert.equal((await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).pollEvents(["m-1"]))).reconnect, true);
  assert.equal(f.calls.length, before);
  // Another 403 (a firewall's, or another store listed) proves nothing: kept, refused as before.
  for (const body of [{ message: "Forbidden" }, { unauthorizedMerchants: ["m-2"] }, "<html>"]) {
    const g = connectFake({ [POLL]: res(403, body) });
    connected(g.store, g.clock);
    assert.equal((await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, g.deps).pollEvents(["m-1"]))).code, "MARKETPLACE_REJECTED");
    assert.deepEqual(g.store.broken, []);
  }
  // The app's token (a store of the Fome Play app): nothing to stop, the refusal goes on as before.
  const h = connectFake({ [POLL]: res(403, { unauthorizedMerchants: ["m-9"] }), [TOKEN_ROUTE]: res(200, { accessToken: "app-tok", expiresIn: 3600 }) });
  assert.equal((await codeOf(cx.scopedIfoodAdapter({ storeId: "m-9" }, h.deps).pollEvents(["m-9"]))).code, "MARKETPLACE_REJECTED");
  assert.deepEqual(h.store.broken, []);
});

test("webhook: with several signing secrets, a signature made with any one of them is accepted", async () => {
  const body = JSON.stringify([{ id: "w-cx", kind: "other", orderId: "A" }]);
  const two = { secretFor: () => [WEBHOOK_SECRET, "connect-secret"] };
  assert.equal((await http.handleWebhook("ifood", body, signed(body, "connect-secret"), webhookDeps(two).deps)).status, 202);
  assert.equal((await http.handleWebhook("ifood", body, signed(body), webhookDeps(two).deps)).status, 202);
  assert.equal((await http.handleWebhook("ifood", body, signed(body, "other"), webhookDeps(two).deps)).status, 401);
  const unset = { secretFor: () => [undefined, ""] };
  assert.equal((await http.handleWebhook("ifood", body, signed(body), webhookDeps(unset).deps)).status, 401);
});

test("webhook: each event is processed and acknowledged with its own store's adapter", async () => {
  const { deps, db } = webhookDeps();
  db.links.push({ restaurantId: "r2", channel: "ifood", storeId: "m-2" });
  const parse = (body) => body.map((x) => ({ ...ev(x.id, x.kind, x.orderId), storeId: x.store }));
  const byStore = new Map();
  deps.adapterFor = (channel, scope) => {
    const key = scope?.storeId ?? "none";
    if (!byStore.has(key)) byStore.set(key, Object.assign(fakeAdapter(), { parseWebhook: parse }));
    return byStore.get(key);
  };
  const body = JSON.stringify([
    { id: "s1", kind: "placed", orderId: "P1", store: "m-1" },
    { id: "s2", kind: "placed", orderId: "P2", store: "m-2" },
  ]);
  const r = await http.handleWebhook("ifood", body, signed(body), deps);
  assert.equal(r.status, 202);
  await r.after();
  assert.deepEqual(byStore.get("m-1").calls.fetch, ["P1"]);
  assert.deepEqual(byStore.get("m-2").calls.fetch, ["P2"]);
  assert.deepEqual(byStore.get("m-1").calls.ack, [["s1"]]);
  assert.deepEqual(byStore.get("m-2").calls.ack, [["s2"]]);
});

test("process: outbox jobs and reconciles use the adapter of their restaurant", async () => {
  const db = fakeDb({ links: [{ restaurantId: "r1", channel: "ifood", storeId: "m-1" }] });
  const adapter = fakeAdapter();
  const scopes = [];
  const adapterFor = (channel, scope) => {
    scopes.push(scope ?? null);
    return adapter;
  };
  db.orders.set("ifood:A", { id: "oA", status: "recebido", channel: "ifood", externalId: "A", syncError: null, restaurantId: "r1" });
  db.outbox.push({ id: "ob1", orderId: "oA", channel: "ifood", action: "confirm", payload: {}, externalId: "A", done: false, error: null, due: true });
  await proc.drainOutbox({ db, adapterFor });
  assert.deepEqual(scopes, [{ restaurantId: "r1" }]);
  scopes.length = 0;
  await proc.reconcileRestaurant("r1", { db, adapterFor });
  assert.deepEqual(scopes, [{ restaurantId: "r1" }]);
});

test("process: one restaurant's lost iFood authorization does not hold back other stores' new orders", async () => {
  const db = fakeDb({
    links: [
      { restaurantId: "r1", channel: "ifood", storeId: "m-1" },
      { restaurantId: "r2", channel: "ifood", storeId: "m-2" },
    ],
  });
  const ago = (ms) => new Date(Date.now() - ms);
  await proc.storeWebhookEvents("ifood", [
    { ...ev("q1", "placed", "Q1"), storeId: "m-1" },
    { ...ev("q2", "placed", "Q2"), storeId: "m-1" },
    { ...ev("q3", "placed", "Q3"), storeId: "m-2" },
  ], { db });
  for (const id of ["q1", "q2", "q3"]) db.events.get("ifood:" + id).receivedAt = ago(60_000);
  const lost = fakeAdapter();
  lost.fetchOrder = async (id) => {
    lost.calls.fetch.push(id);
    throw Object.assign(new Error("MARKETPLACE_UNAVAILABLE"), { code: "MARKETPLACE_UNAVAILABLE", reconnect: true });
  };
  const fine = fakeAdapter();
  const created = await proc.retryPendingPlaced({ db, adapterFor: (channel, scope) => (scope?.storeId === "m-1" ? lost : fine) });
  assert.equal(created, 1);
  assert.deepEqual(lost.calls.fetch, ["Q1"]); // its other order waits for the reconnect
  assert.deepEqual(fine.calls.fetch, ["Q3"]);
});

test("Conectar iFood: before migration 027 no restaurant has its own authorization (the app's token goes on)", async () => {
  const answering = (result) => {
    const chain = { select: () => chain, eq: () => chain, neq: () => chain, maybeSingle: async () => result };
    return { from: () => chain };
  };
  for (const code of ["PGRST205", "42P01"]) {
    const store = cx.createCredentialStore(answering({ data: null, error: { code, message: "missing" } }));
    assert.equal(await store.getCredentials("r1"), null, code);
  }
  // Any other database failure still fails the call (the job retries), never "not connected".
  const down = cx.createCredentialStore(answering({ data: null, error: { code: "57014", message: "timeout" } }));
  await assert.rejects(down.getCredentials("r1"));
  const row = cx.createCredentialStore(
    answering({
      data: { access_token: "a", access_expires_at: "2026-12-22T12:00:00.000Z", refresh_token: "r", broken_at: null },
      error: null,
    }),
  );
  assert.deepEqual(await row.getCredentials("r1"), {
    accessToken: "a",
    accessExpiresAt: Date.parse("2026-12-22T12:00:00.000Z"),
    refreshToken: "r",
    brokenAt: null,
  });
});

test("connect: a refresh refused with another 4xx (a firewall's 403, a 404) is no proof: kept, retried later", async () => {
  for (const status of [403, 404, 422]) {
    const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(status, {}) });
    connected(f.store, f.clock, { ttl: -1 });
    const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
    assert.equal(e.code, "MARKETPLACE_UNAVAILABLE", String(status));
    assert.notEqual(e.reconnect, true, String(status));
    assert.equal(f.store.broken.length, 0, String(status));
    assert.equal(f.store.creds.get("r1").brokenAt, null, String(status));
    assert.equal(f.store.creds.get("r1").leaseUntil, null, String(status));
  }
});

test("connect: an owner who connects again while an old refresh is refused keeps the new connection", async () => {
  const f = connectFake({
    [ORDER_X]: orderX,
    [TOKEN_ROUTE]: async () => {
      // The owner finishes Conectar iFood while this refresh, with the old refresh token, is in flight.
      await f.store.connect("r1", {
        accessToken: box.sealSecret("rtok-new", "dist-secret", "r1:access"),
        accessExpiresAt: f.clock.t + 3 * 3600_000,
        refreshToken: box.sealSecret("ref-new", "dist-secret", "r1:refresh"),
      });
      return res(400, { error: { message: "invalid refresh token" } });
    },
  });
  connected(f.store, f.clock, { ttl: -1 });
  const e = await codeOf(cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x"));
  assert.equal(e.code, "MARKETPLACE_UNAVAILABLE");
  assert.notEqual(e.reconnect, true); // retried, and the retry finds the new connection
  assert.equal(f.store.broken.length, 0);
  assert.equal(f.store.creds.get("r1").brokenAt, null);
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.equal(f.calls.at(-1).headers.Authorization, "Bearer rtok-new");
});

test("connect: a refreshed token whose save fails once is saved on the second try", async () => {
  const f = connectFake({ [ORDER_X]: orderX, [TOKEN_ROUTE]: res(200, { accessToken: "rtok-2", refreshToken: "ref-2", expiresIn: 10800 }) });
  connected(f.store, f.clock, { ttl: -1 });
  const save = f.store.saveRefreshed;
  let failures = 0;
  f.store.saveRefreshed = async (...args) => {
    if (failures++ === 0) throw new Error("database hiccup");
    return save(...args);
  };
  await cx.scopedIfoodAdapter({ restaurantId: "r1" }, f.deps).fetchOrder("x");
  assert.equal(failures, 2);
  assert.equal(box.openSecret(f.store.creds.get("r1").refreshToken, "dist-secret", "r1:refresh"), "ref-2");
  assert.equal(f.calls.filter((c) => c.path.includes("oauth")).length, 1);
});
