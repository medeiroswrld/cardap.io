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
  assert.equal(st.outboxAction("pronto", own), null);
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

test("ifood: token is cached across calls and refreshed after expires_in - 60s", async () => {
  const { adapter, calls, clock } = makeFake({ "GET /order/v1.0/orders/x": res(200, strip(json(FX + "order-own.raw.json"))) });
  await adapter.fetchOrder("x");
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 1);
  assert.equal(calls.find((c) => c.path.includes("orders")).headers.Authorization, "Bearer tok-1");
  clock.t += (3600 - 61) * 1000;
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 1);
  clock.t += 2000;
  await adapter.fetchOrder("x");
  assert.equal(calls.filter((c) => c.path.includes("oauth")).length, 2);
});

for (const name of ["own", "ifood-logistics", "takeout", "scheduled", "cash", "odd"]) {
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

test("ifood: invalid quantity throws MARKETPLACE_REJECTED, missing logistics flag is false, change only for cash", async () => {
  const base = strip(json(FX + "order-own.raw.json"));
  for (const q of [0, 1.5, -2, "2", null]) {
    const bad = { ...base, items: [{ ...base.items[0], quantity: q }] };
    const { adapter } = makeFake({ "GET /order/v1.0/orders/o-own-1": res(200, bad) });
    const e = await codeOf(adapter.fetchOrder("o-own-1"));
    assert.equal(e?.code, "MARKETPLACE_REJECTED", String(q));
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
  assert.deepEqual(evs[2], { id: "ev-3", storeId: "m-1", externalOrderId: "o-own-1", kind: "cancel_requested", reason: "Cliente desistiu", at: "2026-12-02T12:05:00.000Z" });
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
    ["PLC", "CFM", "PRS", "RTP", "DSP", "CON", "CAN", "CAR", "ZZZ"].map((c) => [c, adapter.parseWebhook([mk(c)])[0].kind]),
  );
  assert.deepEqual(kinds, { PLC: "placed", CFM: "confirmed", PRS: "preparing", RTP: "ready", DSP: "dispatched", CON: "concluded", CAN: "cancelled", CAR: "cancel_requested", ZZZ: "other" });
  assert.equal(adapter.parseWebhook(mk("PLC")).length, 1); // single object
  assert.equal(adapter.parseWebhook([mk("CAN", { metadata: { reason: "Loja fechada" } })])[0].reason, "Loja fechada");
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
  }
});

test("ifood: cancellation helpers and store access", async () => {
  const f = makeFake({
    "GET /order/v1.0/orders/o1/cancellationReasons": res(200, [{ cancelCodeId: "501", description: "Falta de item" }]),
    "POST /order/v1.0/orders/o1/requestCancellation": res(202),
    "POST /order/v1.0/orders/o1/acceptCancellation": res(202),
    "POST /order/v1.0/orders/o1/denyCancellation": res(202),
    "GET /merchant/v1.0/merchants/ok": res(200, {}),
    "GET /merchant/v1.0/merchants/no": res(403, { message: "forbidden" }),
    "GET /merchant/v1.0/merchants/down": res(503),
  });
  assert.deepEqual(await f.adapter.cancellationReasons("o1"), [{ code: "501", label: "Falta de item" }]);
  await f.adapter.requestCancel("o1", "501", "Falta de item");
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { cancellationCode: "501", reason: "Falta de item" });
  await f.adapter.answerCancelRequest("o1", true);
  assert.ok(f.calls.at(-1).path.endsWith("acceptCancellation"));
  await f.adapter.answerCancelRequest("o1", false);
  assert.ok(f.calls.at(-1).path.endsWith("denyCancellation"));
  assert.equal(await f.adapter.checkStoreAccess("ok"), true);
  assert.equal(await f.adapter.checkStoreAccess("no"), false);
  assert.equal((await codeOf(f.adapter.checkStoreAccess("down")))?.code, "MARKETPLACE_UNAVAILABLE");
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
