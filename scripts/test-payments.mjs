// Payments made on the menu, on the server, end to end: the real TypeScript (src/lib/payments) over the
// real SQL (migrations 030 and 031, in memory) with a stand-in for Mercado Pago. Nothing here calls a real
// service. Each row of the money tables of these is here:
//   docs/superpowers/specs/2026-12-23-s-pix-automatico-design.md · 2026-12-23-t-cartao-online-design.md
import test from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";
import { createTestDatabase } from "./lib/test-db.mjs";
import { rpcClient } from "./lib/pglite-rpc.mjs";
import { fakeMercadoPago } from "./lib/fake-mercadopago.mjs";

const load = loader();
const { startPaymentConnect, takePaymentConnect, finishPaymentConnect, isTestRestaurant } = load("src/lib/payments/connection.ts");
const { restartPayment, syncOrder, sweepPayments } = load("src/lib/payments/engine.ts");
const { handlePaymentWebhook } = load("src/lib/payments/http.ts");
const { createPaymentStore } = load("src/lib/payments/store.ts");
const { chargeProblem, paymentSetup } = load("src/lib/payments/setup.ts");
const { createMercadoPago, mercadoPagoAvailable } = load("src/lib/payments/mercadopago.ts");

const db = await createTestDatabase();
const mp = fakeMercadoPago();
const deps = {
  fetch: mp.fetch,
  env: { ...mp.keys, NEXT_PUBLIC_APP_URL: "https://fomeplay.com.br" },
  now: () => Date.now(),
  store: createPaymentStore(rpcClient(db)),
  sleep: () => new Promise((resolve) => setTimeout(resolve, 40)),
};

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const allDay = JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, open: "00:00", close: "23:59:59" })));
let serial = 0;

// A restaurant of its own for each test, so accounts and charges never mix.
async function house({ key = true, connected = true } = {}) {
  const n = String(++serial).padStart(12, "0");
  const h = {
    id: `1a000000-0000-4000-8000-${n}`,
    owner: `2a000000-0000-4000-8000-${n}`,
    product: `4a000000-0000-4000-8000-${n}`,
    account: String(700000 + serial),
  };
  const category = `3a000000-0000-4000-8000-${n}`;
  await db.query("insert into auth.users values($1)", [h.owner]);
  await db.query(
    "insert into restaurants(id,name,slug,accepting_orders,opening_hours,pickup_enabled,delivery_enabled,auto_accept_orders) values($1,'Casa',$2,true,$3,true,true,false)",
    [h.id, "casa-" + serial, allDay],
  );
  await db.query("insert into restaurant_members values($1,$2,'owner')", [h.id, h.owner]);
  await db.query("update restaurant_billing set plan='profissional',status='ativo' where restaurant_id=$1", [h.id]);
  await db.query("insert into categories(id,restaurant_id,name) values($1,$2,'Lanches')", [category, h.id]);
  await db.query("insert into products(id,restaurant_id,category_id,name,price_cents,published) values($1,$2,$3,'Burger',2500,true)", [h.product, h.id, category]);
  if (key) await db.query("insert into restaurant_pix(restaurant_id,pix_key,merchant_name,merchant_city) values($1,'chave@casa.com','Casa','Curitiba')", [h.id]);
  if (connected) assert.equal(await connect(h), "conectado");
  return h;
}
const connect = async (h, options) => (await connectAnswer(h, options)).result;
async function connectAnswer(h, { account = h.account, code } = {}) {
  const { url } = await startPaymentConnect({ restaurantId: h.id, userId: h.owner }, deps);
  const pending = await takePaymentConnect(new URL(url).searchParams.get("state"), h.owner, deps);
  return finishPaymentConnect(pending, code ?? mp.authorize(account, url), deps);
}
// A pickup order of R$ 50,00, paid by Pix on the menu unless told otherwise.
async function order(h, over = {}) {
  const token = String(++serial + 50000).padStart(64, "0");
  await db.query("insert into guest_sessions(restaurant_id,token_hash,expires_at) values($1,$2,now()+interval '1 hour')", [h.id, token]);
  const payload = {
    name: "Cliente Teste",
    phone: "11988887777",
    marketing_consent: false,
    fulfillment: "retirada",
    payment_method: "pix",
    items: [{ product_id: h.product, quantity: 2, expected_price: 2500, note: "" }],
    ...over,
  };
  return (await one("select place_guest_order($1,$2,$3,$4) as r", [h.id, token, crypto.randomUUID(), JSON.stringify(payload)])).r;
}
// An order whose QR is already on the customer's screen.
async function charged(h) {
  const o = await order(h);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  const [charge] = mp.chargeOf(o.id);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  return { ...o, charge: charge.id };
}
async function state(o) {
  const row = await one("select status,pix_state from orders where id=$1", [o.id]);
  return [row.status, row.pix_state];
}
const payment = (o) => one("select * from order_payments where order_id=$1", [o.id]);
const reason = async (o) => (await one("select cancellation_reason from orders where id=$1", [o.id])).cancellation_reason;
const history = async (o) => (await db.query("select status from order_status_events where order_id=$1 order by created_at", [o.id])).rows.map((r) => r.status);
const overdue = (o) => db.query("update order_payments set expires_at=now()-interval '1 second' where order_id=$1", [o.id]);
// The team, on the board.
async function team(h, sql, params) {
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [h.owner]);
  await db.exec("set role authenticated");
  try {
    return await one(sql, params);
  } finally {
    await db.exec("reset role");
  }
}
const advance = (h, o, from, to, why = null) => team(h, "select advance_order($1,$2,$3,$4,$5,null) as r", [h.id, o.id, from, to, why]);
const cancel = async (h, o) => advance(h, o, (await state(o))[0], "cancelado", "Acabou o pão");
const resolve = (h, o, refund) => team(h, "select resolve_order_pix($1,$2,$3)", [h.id, o.id, refund]);
const status = async (h) => (await team(h, "select payment_status($1) as r", [h.id])).r;

async function deliver(id, options) {
  const n = mp.notice(id, options);
  return handlePaymentWebhook(n.url, n.body, n.headers, deps);
}
const CREATE = /^\/v1\/orders$/;
const READ = /^\/v1\/orders\/ORD/;
const CANCEL = /\/cancel$/;
const REFUND = /\/refund$/;
const callsOf = (method, path, id = "") => mp.calls.filter((c) => c.method === method && path.test(c.path) && c.path.includes(id));

test("the owner connects on Mercado Pago's own page: one use, only that person, tokens sealed", async () => {
  const h = await house({ connected: false });
  const { url } = await startPaymentConnect({ restaurantId: h.id, userId: h.owner }, deps);
  const link = new URL(url);
  const query = Object.fromEntries(link.searchParams);
  // The address without .br first asks for the country, in Spanish.
  assert.equal(link.origin + link.pathname, "https://auth.mercadopago.com.br/authorization");
  assert.equal(query.client_id, "app-1");
  assert.equal(query.response_type, "code");
  assert.equal(query.platform_id, "mp");
  assert.equal(query.redirect_uri, "https://fomeplay.com.br/api/payments/mercadopago/callback");
  assert.equal(query.code_challenge_method, "S256");
  assert.match(query.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(query.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  const kept = await one("select * from payment_connect_states where restaurant_id=$1", [h.id]);
  assert.ok(!JSON.stringify(kept).includes(query.state), "the database keeps only the state's hash");
  assert.match(kept.verifier, /^[A-Za-z0-9_-]{43,128}$/);

  const stranger = "2a000000-0000-4000-8000-00000000dead";
  assert.equal(await takePaymentConnect(query.state, stranger, deps), null);
  const pending = await takePaymentConnect(query.state, h.owner, deps);
  assert.equal(pending.restaurantId, h.id);
  assert.equal(await takePaymentConnect(query.state, h.owner, deps), null, "single use");
  assert.deepEqual(await finishPaymentConnect(pending, mp.authorize(h.account, url), deps), { result: "conectado" });
  const saved = await one("select * from payment_connections where restaurant_id=$1", [h.id]);
  assert.equal(saved.account_id, h.account);
  assert.equal(saved.live_mode, true);
  assert.ok(saved.access_token.startsWith("v1.") && saved.refresh_token.startsWith("v1."));
  assert.ok(!/APP_USR|TG-/.test(saved.access_token + saved.refresh_token));
  const days = (date) => Math.round((date - Date.now()) / 86400000);
  assert.deepEqual([days(saved.access_expires_at), days(saved.renew_after)], [180, 150]);
  assert.deepEqual([(await status(h)).connected, (await status(h)).broken], [true, false]);
});

test("a refused code, a denied authorization and an unknown return never connect", async () => {
  const h = await house({ connected: false });
  assert.deepEqual(await connectAnswer(h, { code: "TG-made-up" }), { result: "recusado", reason: "invalid_grant" });
  assert.equal(await takePaymentConnect("x".repeat(43), h.owner, deps), null);
  assert.equal(await takePaymentConnect("", h.owner, deps), null);
  assert.equal((await status(h)).connected, false);
  mp.next("POST", /oauth/, "timeout");
  await assert.rejects(() => connect(h), /PAYMENT_UNAVAILABLE/);
  assert.equal((await status(h)).connected, false);
});

test("a test account connects only to the test restaurant", async () => {
  const h = await house({ connected: false });
  const tester = "799001";
  mp.testAccount(tester);
  // Its tokens look like any other: the account itself says what it is.
  assert.equal(await connect(h, { account: tester }), "teste");
  mp.next("POST", /oauth/, { status: 200, body: mp.grant(h.account, false).body });
  assert.equal(await connect(h), "teste", "or the authorization does");
  assert.equal((await status(h)).connected, false);

  deps.env.MERCADOPAGO_TEST_RESTAURANT = h.id;
  try {
    assert.equal(await connect(h, { account: tester }), "conectado");
    // The Orders API refuses the credentials test_token asks for.
    assert.ok(!("test_token" in callsOf("POST", /oauth/).at(-1).body));
    assert.equal((await status(h)).live, false);
    const o = await charged(h);
    const sent = callsOf("POST", CREATE).at(-1).body;
    assert.match(sent.payer.email, /@testuser\.com$/);
    assert.equal(sent.payer.first_name, "APRO");
    assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  } finally {
    delete deps.env.MERCADOPAGO_TEST_RESTAURANT;
  }
});

test("the demonstration restaurant takes a real account too, and then charges for real", async () => {
  const h = await house({ connected: false });
  deps.env.MERCADOPAGO_TEST_RESTAURANT = h.id;
  const payer = () => callsOf("POST", CREATE).at(-1).body.payer;
  try {
    assert.equal(await connect(h), "conectado");
    assert.deepEqual([(await status(h)).connected, (await status(h)).live], [true, true]);
    const o = await charged(h);
    assert.match(payer().email, /@fomeplay\.com\.br$/);
    assert.equal(payer().first_name, undefined, "APRO is for fake money");
    mp.pay(o.charge);
    assert.equal((await deliver(o.charge)).status, 200);
    assert.deepEqual(await state(o), ["recebido", "pago"]);
    // Renewing the authorization does not change what the account is.
    mp.expireAccess(h.account);
    const later = await charged(h);
    assert.match(payer().email, /@fomeplay\.com\.br$/);
    mp.pay(later.charge);
    await deliver(later.charge);

    // The charges follow the account, not the restaurant.
    const tester = "799002";
    mp.testAccount(tester);
    assert.equal(await connect(h, { account: tester }), "conectado");
    assert.equal((await status(h)).live, false);
    await charged(h);
    assert.match(payer().email, /@testuser\.com$/);
  } finally {
    delete deps.env.MERCADOPAGO_TEST_RESTAURANT;
  }
});

test("a restaurant that sells for real never asks for a Pix that pays itself, whatever its account is", async () => {
  // The test restaurant became another one while its test account was still connected.
  const h = await house({ connected: false });
  mp.testAccount("799003");
  deps.env.MERCADOPAGO_TEST_RESTAURANT = h.id;
  try {
    assert.equal(await connect(h, { account: "799003" }), "conectado");
  } finally {
    delete deps.env.MERCADOPAGO_TEST_RESTAURANT;
  }
  assert.equal((await status(h)).live, false);
  const o = await order(h);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.equal(callsOf("POST", CREATE).at(-1).body.payer.first_name, undefined);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "manual"], "the fixed key, which the restaurant confirms");
});

test("a test account is known by any of its marks, and a real one is never taken for it", async () => {
  const h = await house({ connected: false });
  const marks = [{ nickname: "TESTUSER7990021" }, { email: "test_user_7990031@testuser.com" }, { tags: ["normal", "test_user"] }];
  for (const [i, data] of marks.entries()) {
    mp.testAccount(`79910${i}`, data);
    assert.equal(await connect(h, { account: `79910${i}` }), "teste", JSON.stringify(data));
  }
  mp.describe(h.account, { nickname: "TESTEDOSABOR", email: "testuser.com@example.com" });
  assert.equal(await connect(h), "conectado");
});

test("back from Mercado Pago: the address says how it went and why, and only short codes get in", async () => {
  const pending = { restaurantId: "1a000000-0000-4000-8000-0000000000a1", provider: "mercadopago", verifier: "v" };
  let user = { id: "2a000000-0000-4000-8000-000000000001" };
  let finish = async () => ({ result: "conectado" });
  const { GET } = loader({
    "@/lib/supabase/server": { serverClient: async () => ({ auth: { getUser: async () => ({ data: { user } }) } }), requireMember: async () => ({ supabase: {} }) },
    "@/lib/catalog-cache": { invalidateCatalog: async () => {} },
    "@/lib/payments/server": { paymentDeps: () => ({}) },
    "@/lib/payments/connection": { takePaymentConnect: async (state) => (state === "known" ? pending : null), finishPaymentConnect: (...args) => finish(...args) },
  })("src/app/api/payments/mercadopago/callback/route.ts");
  const back = async (query) => {
    const answer = await GET(new Request(`https://fomeplay.com.br/api/payments/mercadopago/callback${query}`));
    const { pathname, search } = new URL(answer.headers.get("location"));
    return pathname + search;
  };
  const home = `/gestao/${pending.restaurantId}`;
  assert.equal(await back("?state=known&code=TG-1"), `${home}?pix=conectado`);
  assert.equal(await back("?code=TG-1"), "/gestao?pix=expirado&codigo=no_state");
  assert.equal(await back("?state=other&code=TG-1"), "/gestao?pix=expirado&codigo=unknown_state");
  assert.equal(await back("?state=known"), `${home}?pix=cancelado`);
  assert.equal(await back("?state=known&error=access_denied&error_description=Some+text"), `${home}?pix=cancelado&codigo=access_denied`);
  assert.equal(await back("?state=known&error=%3Cb%3E+call+us"), `${home}?pix=cancelado`);
  finish = async () => ({ result: "recusado", reason: "invalid_grant" });
  assert.equal(await back("?state=known&code=TG-1"), `${home}?pix=recusado&codigo=invalid_grant`);
  finish = async () => {
    throw Object.assign(new Error("PAYMENT_UNAVAILABLE"), { name: "PaymentError", kind: "temporary", reason: "no_answer" });
  };
  assert.equal(await back("?state=known&code=TG-1"), `${home}?pix=erro&codigo=no_answer`);
  finish = async () => {
    throw new Error("the database said something long");
  };
  assert.equal(await back("?state=known&code=TG-1"), `${home}?pix=erro`);
  user = null;
  assert.equal(await back("?state=known&code=TG-1"), "/login");
});

test("a real restaurant connects even when the account's data does not come", async () => {
  for (const answer of ["timeout", mp.refusal(403, "forbidden")]) {
    const h = await house({ connected: false });
    mp.next("GET", /users/, answer);
    assert.equal(await connect(h), "conectado");
    assert.equal((await status(h)).live, true);
  }
});

test("paid in time: the order confirms itself, and a repeated notice changes nothing", async () => {
  const h = await house();
  const o = await order(h);
  assert.equal(o.pix_auto, true);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "criando"]);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");

  const sent = callsOf("POST", CREATE).at(-1);
  assert.deepEqual(sent.body, {
    type: "online",
    processing_mode: "automatic",
    external_reference: o.id,
    total_amount: "50.00",
    description: `Pedido ${o.number}`,
    payer: { email: `pedido-${o.id.slice(0, 8)}@fomeplay.com.br` },
    transactions: { payments: [{ amount: "50.00", payment_method: { id: "pix", type: "bank_transfer" }, expiration_time: "PT31M" }] },
  });
  assert.ok(sent.key.startsWith(o.id));
  const [charge] = mp.chargeOf(o.id);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal((await payment(o)).qr_code, charge.qr);

  // Checking while nobody paid concludes nothing.
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  mp.pay(charge.id);
  for (let i = 0; i < 3; i++) assert.equal((await deliver(charge.id)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
  assert.deepEqual(await history(o), ["aguardando_pagamento", "recebido"]);
  // The amount comes from the provider's own record (50.00), never from the notice (0.01).
  assert.equal((await payment(o)).paid_cents, 5000);
  assert.equal(await syncOrder(o.id, 0, deps), "skipped");
});

test("two notices and a check at the same time confirm once", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  const results = await Promise.all([deliver(o.charge), deliver(o.charge), syncOrder(o.id, 0, deps)]);
  assert.deepEqual([results[0].status, results[1].status], [200, 200]);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
  assert.deepEqual(await history(o), ["aguardando_pagamento", "recebido"]);
});

test("without any notice, the check finds the payment", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  await sweepPayments({ restaurantId: h.id, minAgeSeconds: 45, budgetMs: 30_000 }, deps);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"], "checked a moment ago");
  await db.query("update order_payments set checked_at=now()-interval '1 minute' where order_id=$1", [o.id]);
  assert.deepEqual(await sweepPayments({ restaurantId: h.id, minAgeSeconds: 45, budgetMs: 30_000 }, deps), { checked: 1, failed: 0 });
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("a notice with a bad signature is refused before anything is read", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  const before = mp.calls.length;
  assert.equal((await deliver(o.charge, { secret: "someone-else" })).status, 401);
  const good = mp.notice(o.charge);
  const other = await charged(h);
  const seen = mp.calls.length;
  // A valid signature does not serve another charge, another moment or another request.
  assert.equal((await handlePaymentWebhook(good.url.replace(o.charge, other.charge), good.body, good.headers, deps)).status, 401);
  for (const broken of [
    {},
    { "x-signature": "ts=1,v1=" },
    { "x-signature": "v1=" + "a".repeat(64) },
    { "x-signature": "ts=1,v1=zz" },
    { "x-signature": good.headers.get("x-signature").replace("ts=", "ts=9"), "x-request-id": good.headers.get("x-request-id") },
    { "x-signature": good.headers.get("x-signature"), "x-request-id": "another" },
  ])
    assert.equal((await handlePaymentWebhook(good.url, good.body, new Headers(broken), deps)).status, 401, JSON.stringify(broken));
  assert.equal((await handlePaymentWebhook(good.url.split("?")[0], good.body, good.headers, deps)).status, 401);
  // Without the secret on the server, nothing passes.
  assert.equal((await handlePaymentWebhook(good.url, good.body, good.headers, { ...deps, env: { ...deps.env, MERCADOPAGO_WEBHOOK_SECRET: "" } })).status, 401);
  assert.equal(mp.calls.length, seen);
  assert.ok(seen > before);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal((await handlePaymentWebhook(good.url, good.body, good.headers, deps)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("a notice is accepted with the id signed in lower case, as the guide says, or as it was sent", async () => {
  const h = await house();
  for (const written of [(id) => id.toLowerCase(), (id) => id]) {
    const o = await charged(h);
    assert.match(o.charge, /[A-Z]/);
    mp.pay(o.charge);
    assert.equal((await deliver(o.charge, { signed: written(o.charge), secret: "someone-else" })).status, 401);
    assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
    assert.equal((await deliver(o.charge, { signed: written(o.charge) })).status, 200);
    assert.deepEqual(await state(o), ["recebido", "pago"]);
  }
});

test("notices about other things are acknowledged and ignored; an oversized one is refused", async () => {
  const h = await house();
  const o = await charged(h);
  const before = mp.calls.length;
  assert.equal((await deliver(o.charge, { type: "payment" })).status, 200);
  assert.equal((await deliver("ORD01NOTOURS")).status, 200);
  assert.equal(mp.calls.length, before);
  const n = mp.notice(o.charge);
  assert.equal((await handlePaymentWebhook(n.url, "x".repeat(300_000), n.headers, deps)).status, 413);
  // The body is only a hint: without a readable one, the signed id is enough.
  mp.pay(o.charge);
  assert.equal((await handlePaymentWebhook(n.url, "not json", n.headers, deps)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("a notice that cannot be checked now is asked again", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  mp.next("GET", READ, "timeout");
  await assert.rejects(() => deliver(o.charge), /PAYMENT_UNAVAILABLE/);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal((await deliver(o.charge)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("another amount is never confirmed: it waits for a person", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge, "49.99");
  assert.equal((await deliver(o.charge)).status, 200);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "divergente"]);
  assert.equal((await payment(o)).paid_cents, 4999);
  // The team cancels: the money goes back.
  await cancel(h, o);
  assert.deepEqual(await state(o), ["cancelado", "devolver"]);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  assert.equal(mp.orders.get(o.charge).status, "refunded");
});

test("nobody paid in 30 minutes: the charge is closed there first, then the order here", async () => {
  const h = await house();
  const o = await charged(h);
  await overdue(o);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.orders.get(o.charge).status, "canceled");
  assert.deepEqual(await state(o), ["cancelado", "cancelado"]);
  assert.equal(await reason(o), "Pix não pago em 30 minutos");

  const expired = await charged(h);
  mp.expire(expired.charge);
  assert.equal((await deliver(expired.charge)).status, 200);
  assert.deepEqual(await state(expired), ["cancelado", "cancelado"]);
});

test("paid in the very last second: the payment wins over the deadline", async () => {
  const h = await house();
  const o = await charged(h);
  await overdue(o);
  mp.next("GET", READ, "then", () => mp.pay(o.charge));
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(callsOf("POST", CANCEL, o.charge).length, 1);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("cancelled before paying: the QR stops working", async () => {
  const h = await house();
  const o = await charged(h);
  await cancel(h, o);
  assert.deepEqual(await state(o), ["cancelado", "cancelar"]);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.orders.get(o.charge).status, "canceled");
  assert.deepEqual(await state(o), ["cancelado", "cancelado"]);
  assert.equal(await reason(o), "Acabou o pão");

  // Cancelled before the charge existed: nothing is created.
  const early = await order(h);
  await cancel(h, early);
  assert.equal(await syncOrder(early.id, 0, deps), "ok");
  assert.deepEqual(await state(early), ["cancelado", "cancelado"]);
  assert.equal(mp.chargeOf(early.id).length, 0);
});

test("cancelled while the charge was being created: it is closed there too", async () => {
  const h = await house();
  const o = await order(h);
  mp.next("POST", CREATE, "then", () => cancel(h, o));
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.chargeOf(o.id)[0].status, "canceled");
  assert.deepEqual(await state(o), ["cancelado", "cancelado"]);
});

test("paid at the instant of the cancellation: the money stays on the board and can go back", async () => {
  const h = await house();
  const o = await charged(h);
  await cancel(h, o);
  mp.next("GET", READ, "then", () => mp.pay(o.charge));
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "pago_cancelado"]);
  await resolve(h, o, true);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);

  // A payment that lands after everything was closed.
  const late = await charged(h);
  await overdue(late);
  await syncOrder(late.id, 0, deps);
  mp.set(late.charge, "processed", "accredited");
  mp.pay(late.charge);
  assert.equal((await deliver(late.charge)).status, 200);
  assert.deepEqual(await state(late), ["cancelado", "pago_cancelado"]);
  await resolve(h, late, false);
  assert.deepEqual(await state(late), ["cancelado", "resolvido"]);
});

test("cancelled after paying: refunded once, even when the answer is lost", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  await deliver(o.charge);
  await cancel(h, o);
  assert.deepEqual(await state(o), ["cancelado", "devolver"]);
  mp.next("POST", REFUND, "timeout");
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["cancelado", "devolver"]);
  mp.next("POST", REFUND, "lost");
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  const keys = callsOf("POST", REFUND, o.charge).map((c) => c.key);
  assert.equal(keys.length, 2, "once refunded, it is not asked again");
  assert.equal(new Set(keys).size, 1, "the same request, never a second refund");
  assert.ok((await payment(o)).refunded_at);
});

test("a refused refund goes to the team, which can try again", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  await deliver(o.charge);
  await cancel(h, o);
  mp.next("POST", REFUND, mp.refusal(400, "insufficient_balance"));
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["cancelado", "devolucao_recusada"]);
  assert.equal((await payment(o)).last_error, "insufficient_balance");
  await resolve(h, o, true);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  const keys = callsOf("POST", REFUND, o.charge).map((c) => c.key);
  assert.equal(new Set(keys).size, 2, "a new request after the refusal");
});

test("a refund asked while Mercado Pago still closes the payment is asked again, not handed to the team", async () => {
  // Seen there on cards refunded right after the approval; it goes through seconds later, with the same key.
  for (const [status, code] of [[422, "unprocessable_entity"], [409, "post_processing_operation_pending"]]) {
    const h = await cardHouse();
    const o = await opened(h);
    mp.pay(o.charge);
    await deliver(o.charge);
    await cancel(h, o);
    mp.next("POST", REFUND, mp.refusal(status, code));
    assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
    assert.deepEqual(await state(o), ["cancelado", "devolver"], code);
    assert.equal(await syncOrder(o.id, 0, deps), "ok");
    assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
    assert.equal(new Set(callsOf("POST", REFUND, o.charge).map((c) => c.key)).size, 1, "the same request");
  }
});

test("a forgotten order cancelled weeks later is still refunded", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  await deliver(o.charge);
  await db.query("update order_payments set created_at=now()-interval '40 days',expires_at=now()-interval '40 days' where order_id=$1", [o.id]);
  await cancel(h, o);
  await sweepPayments({ minAgeSeconds: 45, budgetMs: 30_000 }, deps);
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  assert.equal(callsOf("POST", REFUND, o.charge).length, 1);
});

test("a refund that never gets through is handed to the team after about an hour", async () => {
  const h = await house();
  const o = await charged(h);
  mp.pay(o.charge);
  await deliver(o.charge);
  await cancel(h, o);
  let tries = 0;
  while ((await state(o))[1] === "devolver" && tries < 20) {
    mp.next("POST", REFUND, mp.refusal(500, "internal_error"));
    await syncOrder(o.id, 0, deps);
    tries++;
  }
  assert.equal(tries, 8);
  assert.deepEqual(await state(o), ["cancelado", "devolucao_recusada"]);
});

test("refunded by the restaurant in Mercado Pago's own app", async () => {
  const h = await house();
  const paid = await charged(h);
  mp.pay(paid.charge);
  await deliver(paid.charge);
  mp.refundOutside(paid.charge);
  assert.equal((await deliver(paid.charge)).status, 200);
  assert.deepEqual(await state(paid), ["recebido", "devolvido"], "the order in progress is the restaurant's call");
  assert.equal((await deliver(paid.charge)).status, 200);

  // Cancelled here and refunded there by hand: no second refund.
  const both = await charged(h);
  mp.pay(both.charge);
  await deliver(both.charge);
  await cancel(h, both);
  mp.refundOutside(both.charge);
  assert.equal(await syncOrder(both.id, 0, deps), "ok");
  assert.deepEqual(await state(both), ["cancelado", "devolvido"]);
  assert.equal(callsOf("POST", REFUND, both.charge).length, 0);

  // Paid and returned before we heard of either: that order does not go to the kitchen.
  const unseen = await charged(h);
  mp.pay(unseen.charge);
  mp.refundOutside(unseen.charge);
  assert.equal((await deliver(unseen.charge)).status, 200);
  assert.deepEqual(await state(unseen), ["cancelado", "devolvido"]);
});

test("a lost answer when creating never makes a second charge", async () => {
  const h = await house();
  const o = await order(h);
  mp.next("POST", CREATE, "lost");
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "criando"]);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.chargeOf(o.id).length, 1);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  // The same key was used with another request (a deploy in between): the charge is found by the order.
  const again = await order(h);
  mp.next("POST", CREATE, "lost");
  await syncOrder(again.id, 0, deps);
  mp.next("POST", CREATE, mp.refusal(409, "idempotency_key_already_used"));
  assert.equal(await syncOrder(again.id, 0, deps), "ok");
  assert.equal(mp.chargeOf(again.id).length, 1);
  assert.equal((await payment(again)).external_id, mp.chargeOf(again.id)[0].id);
});

test("a charge created without its QR gets it on the next check", async () => {
  const h = await house();
  const o = await order(h);
  mp.lag();
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  const [charge] = mp.chargeOf(o.id);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "criando"]);
  assert.equal((await payment(o)).external_id, charge.id);
  mp.ready(charge.id);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal((await payment(o)).qr_code, mp.orders.get(charge.id).qr);
  assert.equal(callsOf("POST", CREATE).filter((c) => c.body.external_reference === o.id).length, 1);
});

test("a notice that arrives before we recorded the charge still counts", async () => {
  const h = await house();
  const o = await order(h);
  mp.next("POST", CREATE, "then", async () => {
    const [charge] = mp.chargeOf(o.id);
    mp.pay(charge.id);
    assert.equal((await deliver(charge.id)).status, 200);
    assert.deepEqual(await state(o), ["recebido", "pago"]);
  });
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["recebido", "pago"]);
  assert.equal(callsOf("POST", CANCEL, mp.chargeOf(o.id)[0].id).length, 0);
});

test("a notice about a charge that was born refused does not end the order", async () => {
  // Mercado Pago tells us before its own answer to the creation, and again later.
  const refusedAtBirth = (h, o, qr = null) => {
    const id = `ORD01DEAD${String(++serial).padStart(6, "0")}`;
    mp.next("POST", CREATE, mp.refusal(402, "failed"), async () => {
      mp.orders.set(id, { id, type: "online", processing_mode: "automatic", external_reference: o.id, total_amount: "50.00", total_paid_amount: null, user_id: h.account, status: "failed", status_detail: "failed", qr });
      assert.equal((await deliver(id)).status, 200);
    });
    return async (expected) => {
      assert.equal((await deliver(id)).status, 200);
      assert.deepEqual([await state(o), (await payment(o)).external_id], [["aguardando_pagamento", expected], null]);
    };
  };
  const h = await house({ key: false });
  const o = await order(h);
  const stands = refusedAtBirth(h, o, "a code nobody can pay");
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  await stands("criando");
  assert.equal(await syncOrder(o.id, 0, deps), "ok", "without a fixed key, it keeps trying");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  const withKey = await house();
  const fixed = await order(withKey);
  const goesOn = refusedAtBirth(withKey, fixed);
  await syncOrder(fixed.id, 0, deps);
  await goesOn("manual");

  const c = await cardHouse({ key: false });
  const card = await opened(c);
  const back = refusedAtBirth(c, card);
  assert.equal(await again(card, "pix"), "unavailable");
  await back("recusado");
  assert.equal(await again(card), "ok");
  assert.match((await payment(card)).qr_code, PAGE);
});

test("when Mercado Pago fails, the customer pays with the fixed key and the restaurant confirms", async () => {
  const h = await house();
  const refused = await order(h);
  mp.next("POST", CREATE, mp.refusal(400, "invalid_profile_status"));
  assert.equal(await syncOrder(refused.id, 0, deps), "unavailable");
  assert.deepEqual(await state(refused), ["aguardando_pagamento", "manual"], "a refusal does not wait");

  for (const failure of ["timeout", mp.refusal(429, "local_rate_limited"), mp.refusal(500, "internal_error"), mp.refusal(423, "locked")]) {
    const o = await order(h);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await state(o), ["aguardando_pagamento", "criando"]);
      mp.next("POST", CREATE, failure);
      assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
    }
    assert.deepEqual(await state(o), ["aguardando_pagamento", "manual"]);
    await advance(h, o, "aguardando_pagamento", "recebido");
    assert.deepEqual(await state(o), ["recebido", "manual"]);
  }
});

test("without a fixed key it keeps trying until the 30 minutes end", async () => {
  const h = await house({ key: false });
  const o = await order(h);
  for (let i = 0; i < 4; i++) {
    mp.next("POST", CREATE, mp.refusal(500, "internal_error"));
    assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  }
  assert.deepEqual(await state(o), ["aguardando_pagamento", "criando"]);
  assert.equal((await payment(o)).last_error, "internal_error");
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  const never = await order(h);
  mp.next("POST", CREATE, mp.refusal(400, "pix_key_missing"));
  await syncOrder(never.id, 0, deps);
  await overdue(never);
  const before = mp.calls.length;
  assert.equal(await syncOrder(never.id, 0, deps), "ok");
  assert.equal(mp.calls.length, before);
  assert.deepEqual(await state(never), ["cancelado", "cancelado"]);
  assert.equal(await reason(never), "O Pix não pôde ser gerado");
});

test("an expired authorization is renewed once and the call goes on", async () => {
  const h = await house();
  const orders = [await order(h), await order(h), await order(h)];
  mp.expireAccess(h.account);
  const renewals = () => mp.calls.filter((c) => c.path === "/oauth/token" && c.body.grant_type === "refresh_token").length;
  const before = renewals();
  assert.deepEqual(await Promise.all(orders.map((o) => syncOrder(o.id, 0, deps))), ["ok", "ok", "ok"]);
  assert.equal(renewals() - before, 1);
  for (const o of orders) assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  // Past its own date it is renewed before the call, not after a refusal.
  await db.query("update payment_connections set access_expires_at=now()-interval '1 minute' where account_id=$1", [h.account]);
  const o = await order(h);
  const from = mp.calls.length;
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(mp.calls.slice(from).map((c) => c.path), ["/oauth/token", "/v1/orders"]);
});

test("an authorization taken back stops the automatic Pix and asks to connect again", async () => {
  const h = await house();
  const open = await charged(h);
  const fresh = await order(h);
  const paid = await charged(h);
  mp.pay(paid.charge);
  await deliver(paid.charge);
  await cancel(h, paid);
  mp.revoke(h.account);
  assert.equal(await syncOrder(fresh.id, 0, deps), "unavailable");
  assert.deepEqual(await state(fresh), ["aguardando_pagamento", "manual"], "the fixed key takes over");
  assert.equal((await status(h)).broken, true);
  // A new order goes straight to the fixed key.
  const next = await order(h);
  assert.equal(next.pix_auto, false);
  // The refund cannot be made by us any more: the team sees it.
  assert.equal(await syncOrder(paid.id, 0, deps), "unavailable");
  assert.deepEqual(await state(paid), ["cancelado", "devolucao_recusada"]);
  // An open charge nobody can check stays for a person to decide, even past its time.
  await overdue(open);
  assert.equal(await syncOrder(open.id, 0, deps), "unavailable");
  assert.deepEqual(await state(open), ["aguardando_pagamento", "pendente"]);
  // Cancelled: its QR may still be alive there, so it waits for the owner to connect again.
  await cancel(h, open);
  assert.equal(await syncOrder(open.id, 0, deps), "unavailable");
  assert.deepEqual(await state(open), ["cancelado", "cancelar"]);

  assert.equal(await connect(h), "conectado");
  assert.equal((await status(h)).broken, false);
  assert.equal((await order(h)).pix_auto, true);
  assert.equal(await syncOrder(open.id, 0, deps), "ok");
  assert.deepEqual(await state(open), ["cancelado", "cancelado"]);
  assert.equal(mp.orders.get(open.charge).status, "canceled");
});

test("our own keys failing never disconnects a restaurant", async () => {
  const h = await house();
  mp.expireAccess(h.account);
  const o = await order(h);
  const wrong = { ...deps, env: { ...deps.env, MERCADOPAGO_CLIENT_ID: "someone-else" } };
  assert.equal(await syncOrder(o.id, 0, wrong), "unavailable");
  assert.equal((await status(h)).broken, false);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  // Keys taken out of the server: a new order gets the fixed key at once, and an open QR stays open.
  const none = { ...deps, env: { ...deps.env, MERCADOPAGO_CLIENT_SECRET: "" } };
  assert.equal(mercadoPagoAvailable(none.env), false);
  const next = await order(h);
  assert.equal(await syncOrder(next.id, 0, none), "unavailable");
  assert.deepEqual(await state(next), ["aguardando_pagamento", "manual"]);
  assert.equal(await syncOrder(o.id, 0, none), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal((await status(h)).broken, false);
});

test("confirmed by hand while the QR is open: nobody can pay it twice", async () => {
  const h = await house();
  const o = await charged(h);
  await advance(h, o, "aguardando_pagamento", "recebido");
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.orders.get(o.charge).status, "canceled");
  assert.deepEqual(await state(o), ["recebido", "cancelado"]);

  // The customer had really paid: it is only marked as paid.
  const paid = await charged(h);
  await advance(h, paid, "aguardando_pagamento", "recebido");
  mp.pay(paid.charge);
  assert.equal(await syncOrder(paid.id, 0, deps), "ok");
  assert.deepEqual(await state(paid), ["recebido", "pago"]);
  assert.deepEqual(await history(paid), ["aguardando_pagamento", "recebido"]);
});

test("an answer about another order is never used", async () => {
  const h = await house();
  const o = await charged(h);
  const other = await charged(h);
  mp.pay(other.charge);
  mp.next("GET", READ, { status: 200, body: { ...mp.orders.get(other.charge), id: o.charge } });
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  // user_id may be the owner of the application instead of the restaurant (the reference says both), so
  // it decides nothing: the restaurant's own authorization only reads the restaurant's charges.
  mp.next("GET", READ, { status: 200, body: { ...mp.orders.get(o.charge), status: "processed", status_detail: "accredited", total_paid_amount: "50.00", user_id: "999" } });
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("a dispute or a status we do not know concludes nothing", async () => {
  const h = await house();
  const o = await charged(h);
  for (const [status, detail] of [["charged_back", "in_process"], ["charged_back", "settled"], ["something_new", "whatever"]]) {
    mp.set(o.charge, status, detail);
    assert.equal(await syncOrder(o.id, 0, deps), "ok");
    assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  }
  await overdue(o);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"], "a person decides");
});

test("the routine goes on when one order fails, and stops when its time is over", async () => {
  const h = await house();
  const orders = [];
  for (let i = 0; i < 7; i++) orders.push(await order(h));
  mp.next("POST", CREATE, "timeout");
  assert.deepEqual(await sweepPayments({ restaurantId: h.id, minAgeSeconds: 45, budgetMs: 30_000 }, deps), { checked: 7, failed: 1 });
  const states = (await Promise.all(orders.map(state))).map(([, pix]) => pix).sort();
  assert.deepEqual(states, ["criando", ...Array(6).fill("pendente")]);
  const late = await order(h);
  assert.deepEqual(await sweepPayments({ restaurantId: h.id, minAgeSeconds: 45, budgetMs: 0 }, deps), { checked: 0, failed: 0 });
  assert.deepEqual(await state(late), ["aguardando_pagamento", "criando"]);
});

test("authorizations are renewed a month ahead by the routine", async () => {
  const h = await house();
  await db.query("update payment_connections set renew_after=now()+interval '1 day'");
  await db.query("update payment_connections set renew_after=now()-interval '1 minute' where restaurant_id=$1", [h.id]);
  const before = await one("select access_token from payment_connections where restaurant_id=$1", [h.id]);
  mp.next("POST", /oauth/, "timeout");
  await sweepPayments({ minAgeSeconds: 45, budgetMs: 30_000 }, deps);
  let row = await one("select * from payment_connections where restaurant_id=$1", [h.id]);
  assert.equal(row.access_token, before.access_token);
  assert.equal(row.broken_at, null);
  assert.ok(row.renew_after > new Date(Date.now() + 30 * 60_000), "tries again later, not every minute");
  await db.query("update payment_connections set renew_after=now()-interval '1 minute' where restaurant_id=$1", [h.id]);
  await sweepPayments({ minAgeSeconds: 45, budgetMs: 30_000 }, deps);
  row = await one("select * from payment_connections where restaurant_id=$1", [h.id]);
  assert.notEqual(row.access_token, before.access_token);
  assert.ok(row.renew_after > new Date(Date.now() + 100 * 86400000));
  assert.equal(row.refreshing_until, null);
  assert.ok((await charged(h)).charge);
});

test("a new account waits for the open Pix of the previous one", async () => {
  const h = await house();
  const o = await charged(h);
  assert.equal(await connect(h, { account: "999001" }), "andamento");
  assert.equal(await connect(h), "conectado", "the same account may always connect again");
  mp.pay(o.charge);
  await deliver(o.charge);
  assert.equal(await connect(h, { account: "999001" }), "conectado");
  // A charge of the old account cannot be checked with the new one.
  await cancel(h, o);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["cancelado", "devolucao_recusada"]);
});

// ---------------------------------------------------------------------------
// The card, paid on Mercado Pago's own page (migration 031)
// ---------------------------------------------------------------------------

const PAGE = /^https:\/\/www\.mercadopago\.com\.br\/checkout\/v1\/redirect\?order_id=ORD/;
const EMAIL = "cliente@exemplo.com.br";
async function cardHouse(options) {
  const h = await house(options);
  await team(h, "select set_online_card($1,true)", [h.id]);
  return h;
}
const cardOrder = (h) => order(h, { payment_method: "cartao_online", payer_email: EMAIL });
// An order whose payment page is already on the customer's screen.
async function opened(h) {
  const o = await cardOrder(h);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  return { ...o, charge: (await payment(o)).external_id };
}
async function refusedCard(h) {
  const o = await opened(h);
  mp.refuseCard(o.charge);
  assert.equal((await deliver(o.charge)).status, 200);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  return o;
}
const again = (o, method = "cartao_online") => restartPayment(o.id, method, deps);
const method = async (o) => (await one("select payment_method from orders where id=$1", [o.id])).payment_method;
const createdFor = (o) => callsOf("POST", CREATE).filter((c) => c.body.external_reference === o.id);

test("by card, the customer gets Mercado Pago's page, which gets only what it asks for", async () => {
  const h = await cardHouse();
  await db.query("update restaurants set name='Pizzaria São João & Filhos' where id=$1", [h.id]);
  const { slug } = await one("select slug from restaurants where id=$1", [h.id]);
  const o = await opened(h);
  const page = `https://fomeplay.com.br/r/${slug}/pedido/${o.id}`;
  assert.deepEqual(createdFor(o)[0].body, {
    type: "online",
    processing_mode: "manual",
    capture_mode: "automatic",
    external_reference: o.id,
    total_amount: "50.00",
    description: `Pedido ${o.number}`,
    expiration_time: "PT31M",
    payer: { email: EMAIL, first_name: "Cliente", last_name: "Teste", phone: { area_code: "11", number: "988887777" } },
    items: [{ title: `Pedido ${o.number} - Pizzaria São João & Filhos`, quantity: 1, unit_price: "50.00" }],
    config: {
      statement_descriptor: "PIZZARIA SAO",
      online: { success_url: `${page}?pagamento=feito`, pending_url: `${page}?pagamento=feito`, failure_url: `${page}?pagamento=voltou`, auto_return: "approved" },
      payment_method: { max_installments: 1, not_allowed_types: ["ticket", "bank_transfer", "digital_currency"] },
    },
  });
  assert.match((await payment(o)).qr_code, PAGE);
});

test("in the test environment the card page gets a test e-mail and nobody's name", async () => {
  const h = await cardHouse({ connected: false }).catch(() => null);
  assert.equal(h, null, "there is nothing to turn on before connecting");
  const t = await house({ connected: false });
  mp.testAccount(t.account);
  deps.env.MERCADOPAGO_TEST_RESTAURANT = t.id;
  try {
    assert.equal(await connect(t), "conectado");
    await team(t, "select set_online_card($1,true)", [t.id]);
    const o = await opened(t);
    const { payer } = createdFor(o)[0].body;
    assert.deepEqual(Object.keys(payer), ["email"]);
    assert.match(payer.email, /@testuser\.com$/);
  } finally {
    delete deps.env.MERCADOPAGO_TEST_RESTAURANT;
  }
});

test("paid by card: the order confirms itself, once, and the e-mail is erased", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"], "a page nobody used concludes nothing");
  mp.pay(o.charge);
  for (let i = 0; i < 2; i++) assert.equal((await deliver(o.charge)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
  assert.deepEqual(await history(o), ["aguardando_pagamento", "recebido"]);
  const row = await payment(o);
  assert.deepEqual([row.paid_cents, row.payer_email], [5000, null]);
  // Without any notice, the check finds it too.
  const quiet = await opened(h);
  mp.pay(quiet.charge);
  assert.equal(await syncOrder(quiet.id, 0, deps), "ok");
  assert.deepEqual(await state(quiet), ["recebido", "pago"]);
});

test("cancelled after paying by card: the whole amount goes back, once", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  mp.pay(o.charge);
  await deliver(o.charge);
  await cancel(h, o);
  mp.next("POST", REFUND, "lost");
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  assert.equal(callsOf("POST", REFUND, o.charge).length, 1);
});

test("a refused card leaves the order standing, and another card takes its place", async () => {
  const h = await cardHouse();
  const o = await refusedCard(h);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  assert.equal(createdFor(o).length, 1, "the next step is the customer's");
  const { expires_at } = await payment(o);

  assert.equal(await again(o), "ok");
  assert.equal(callsOf("POST", CANCEL, o.charge).length, 0, "a refused charge has nothing to cancel");
  const second = await payment(o);
  assert.notEqual(second.external_id, o.charge);
  assert.match(second.qr_code, PAGE);
  assert.deepEqual([second.past_ids, second.expires_at], [[o.charge], expires_at]);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);

  await deliver(o.charge);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"], "a late notice about the first card");
  mp.pay(second.external_id);
  await deliver(second.external_id);
  await deliver(o.charge);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("a refused card later paid and returned in Mercado Pago's own app never reaches the kitchen", async () => {
  const h = await cardHouse();
  const o = await refusedCard(h);
  mp.refundOutside(o.charge);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["cancelado", "devolvido"]);
  assert.deepEqual(await history(o), ["aguardando_pagamento", "cancelado"]);
  assert.equal(await reason(o), "O pagamento com cartão foi estornado");
});

test("a page closed at Mercado Pago before its time also lets the customer try again", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  mp.expire(o.charge);
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  assert.equal(await again(o), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
});

test("from the card to Pix: the card's charge is closed there before the Pix exists", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  const from = mp.calls.length;
  assert.equal(await again(o, "pix"), "ok");
  const posts = mp.calls.slice(from).filter((c) => c.method === "POST").map((c) => c.path);
  assert.deepEqual(posts, [`/v1/orders/${o.charge}/cancel`, "/v1/orders"]);
  assert.equal(mp.orders.get(o.charge).status, "canceled");
  const row = await payment(o);
  const pix = mp.orders.get(row.external_id);
  assert.deepEqual([row.qr_code, await method(o)], [pix.qr, "pix"]);
  await deliver(o.charge);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  mp.pay(pix.id);
  await deliver(pix.id);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
  assert.equal((await payment(o)).payer_email, null);
  // From a refused card as well, and a Pix never goes back to the card.
  const other = await refusedCard(h);
  assert.equal(await again(other, "pix"), "ok");
  const { external_id } = await payment(other);
  assert.equal(await again(other, "cartao_online"), "ok");
  assert.deepEqual([(await payment(other)).external_id, await method(other)], [external_id, "pix"]);
});

test("a notice about the charge left behind, while the new one is being created, is not taken for it", async () => {
  const h = await cardHouse();
  for (const next of ["pix", "cartao_online"]) {
    const o = next === "pix" ? await opened(h) : await refusedCard(h);
    let heard = false;
    mp.next("POST", CREATE, "then", async () => {
      assert.equal((await payment(o)).external_id, null);
      assert.equal((await deliver(o.charge)).status, 200);
      heard = true;
    });
    assert.equal(await again(o, next), "ok");
    assert.ok(heard);
    const row = await payment(o);
    assert.ok(row.external_id && row.external_id !== o.charge);
    assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  }
});

test("paid at the second the customer asks for Pix: that payment stands and no Pix is made", async () => {
  const h = await cardHouse();
  // Just before our read, and between our read and our cancellation.
  for (const arrange of [(o) => mp.pay(o.charge), (o) => mp.next("GET", READ, "then", () => mp.pay(o.charge))]) {
    const o = await opened(h);
    arrange(o);
    assert.equal(await again(o, "pix"), "ok");
    assert.deepEqual(await state(o), ["recebido", "pago"]);
    assert.deepEqual([createdFor(o).length, await method(o)], [1, "cartao_online"]);
  }
});

test("a charge left behind that turns out paid is returned whole, and the order is not touched", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  await again(o, "pix");
  mp.pay(o.charge);
  mp.next("POST", REFUND, "timeout");
  await assert.rejects(() => deliver(o.charge), /PAYMENT_UNAVAILABLE/);
  for (let i = 0; i < 2; i++) assert.equal((await deliver(o.charge)).status, 200);
  assert.equal(mp.orders.get(o.charge).status, "refunded");
  assert.equal(callsOf("POST", REFUND, o.charge).length, 2);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  // Refused (no balance): the notice repeated hours later is a new request, not the same "no" again.
  const poor = await opened(h);
  await again(poor, "pix");
  mp.pay(poor.charge);
  const notice = async (hours) => {
    const n = mp.notice(poor.charge);
    return handlePaymentWebhook(n.url, n.body, n.headers, { ...deps, now: () => Date.now() + hours * 3_600_000 });
  };
  mp.next("POST", REFUND, mp.refusal(400, "insufficient_balance"));
  await assert.rejects(() => notice(0), /PAYMENT_UNAVAILABLE/);
  assert.equal((await notice(6)).status, 200);
  assert.equal(mp.orders.get(poor.charge).status, "refunded");
  assert.equal(new Set(callsOf("POST", REFUND, poor.charge).map((c) => c.key)).size, 2);
});

test("two taps at the same time make one new charge", async () => {
  const h = await cardHouse();
  const o = await refusedCard(h);
  assert.deepEqual(await Promise.all([again(o), again(o)]), ["ok", "ok"]);
  assert.equal(mp.chargeOf(o.id).length, 2);
  assert.match((await payment(o)).qr_code, PAGE);
  const p = await opened(h);
  assert.equal(await again(p), "ok");
  assert.equal((await payment(p)).external_id, p.charge, "the page that is open serves any card");
  assert.deepEqual(await Promise.all([again(p, "pix"), again(p, "pix")]), ["ok", "ok"]);
  assert.equal(mp.chargeOf(p.id).length, 2);
  assert.deepEqual(await state(p), ["aguardando_pagamento", "pendente"]);
});

test("a card payment under review waits, and the truth counts whenever it comes", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  mp.review(o.charge);
  await deliver(o.charge);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  assert.equal(await again(o, "pix"), "unavailable");
  assert.deepEqual([createdFor(o).length, await method(o)], [1, "cartao_online"]);
  // Past its time it still cannot be closed there: the order waits for the team or for the answer.
  await overdue(o);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  const late = await opened(h);
  mp.review(late.charge);
  await overdue(late);
  mp.pay(late.charge);
  await deliver(late.charge);
  assert.deepEqual(await state(late), ["recebido", "pago"]);
  await cancel(h, o);
  mp.pay(o.charge);
  await deliver(o.charge);
  assert.deepEqual(await state(o), ["cancelado", "pago_cancelado"]);
});

test("under review, cancelled by the team and with the authorization gone: the money shows up when the owner connects again", async () => {
  const h = await cardHouse();
  const o = await opened(h);
  mp.review(o.charge);
  await overdue(o);
  await cancel(h, o);
  mp.revoke(h.account);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  mp.pay(o.charge);
  await assert.rejects(() => deliver(o.charge), /PAYMENT_UNAVAILABLE/);
  // Weeks later, with every try used up and without another notice.
  await db.query("update order_payments set attempts=200,checked_at=now() where order_id=$1", [o.id]);
  assert.equal(await syncOrder(o.id, 0, deps), "skipped");
  assert.equal(await connect(h), "conectado");
  await sweepPayments({ restaurantId: h.id, minAgeSeconds: 45, budgetMs: 25_000 }, deps);
  assert.deepEqual(await state(o), ["cancelado", "pago_cancelado"]);
});

test("nobody paid by card in 30 minutes: closed there first, then here, with the card's own reason", async () => {
  const h = await cardHouse();
  const waiting = await opened(h);
  const refused = await refusedCard(h);
  for (const o of [waiting, refused]) {
    await overdue(o);
    assert.equal(await syncOrder(o.id, 0, deps), "ok");
    assert.deepEqual(await state(o), ["cancelado", "cancelado"]);
    assert.equal(await reason(o), "Pagamento com cartão não concluído em 30 minutos");
    assert.equal((await payment(o)).payer_email, null);
  }
  assert.equal(mp.orders.get(waiting.charge).status, "canceled");
  const late = await refusedCard(h);
  await overdue(late);
  assert.equal(await again(late), "ok");
  assert.deepEqual(await state(late), ["cancelado", "cancelado"], "a new try does not bring the time back");
  assert.equal(createdFor(late).length, 1);
});

test("the team cancels while the page is open or the card was refused: nobody can pay it any more", async () => {
  const h = await cardHouse();
  for (const o of [await opened(h), await refusedCard(h)]) {
    await cancel(h, o);
    assert.deepEqual(await state(o), ["cancelado", "cancelar"]);
    assert.equal(await syncOrder(o.id, 0, deps), "ok");
    assert.deepEqual(await state(o), ["cancelado", "cancelado"]);
    assert.notEqual(mp.orders.get(o.charge).status, "created");
    assert.equal(await reason(o), "Acabou o pão");
  }
});

test("when the page cannot be opened, the customer decides: the fixed key never enters a card order", async () => {
  const h = await cardHouse();
  const down = async (o) => {
    for (let i = 0; i < 3; i++) {
      mp.next("POST", CREATE, mp.refusal(500, "internal_error"));
      assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
    }
    assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  };
  const o = await cardOrder(h);
  await down(o);
  const calls = mp.calls.length;
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.equal(mp.calls.length, calls, "nothing is asked until the customer does");
  assert.equal(await again(o), "ok");
  assert.match((await payment(o)).qr_code, PAGE);

  const refused = await cardOrder(h);
  mp.next("POST", CREATE, mp.refusal(400, "property_value"));
  assert.equal(await syncOrder(refused.id, 0, deps), "unavailable");
  assert.deepEqual(await state(refused), ["aguardando_pagamento", "recusado"], "no is no at the first time");
  assert.equal(await again(refused, "pix"), "ok");
  assert.deepEqual([(await state(refused))[1], await method(refused)], ["pendente", "pix"]);

  const left = await cardOrder(h);
  await down(left);
  await overdue(left);
  assert.equal(await syncOrder(left.id, 0, deps), "ok");
  assert.deepEqual(await state(left), ["cancelado", "cancelado"]);
  assert.equal(await reason(left), "Pagamento com cartão não concluído em 30 minutos");
});

test("an authorization taken back: the card waits for the customer, and Pix goes on with the fixed key", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  mp.revoke(h.account);
  assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  assert.equal((await status(h)).broken, true);
  assert.equal(await again(o, "pix"), "unavailable");
  assert.deepEqual([await state(o), await method(o)], [["aguardando_pagamento", "manual"], "pix"]);
});

test("a card refused before the authorization was gone: Pix is still a way out, and the order still ends", async () => {
  const left = async (options) => {
    const h = await cardHouse(options);
    const o = await refusedCard(h);
    mp.revoke(h.account);
    return o;
  };
  const withKey = await left();
  await again(withKey, "pix");
  assert.deepEqual([await state(withKey), await method(withKey)], [["aguardando_pagamento", "manual"], "pix"]);
  const without = await left({ key: false });
  await again(without, "pix");
  assert.deepEqual([await state(without), await method(without)], [["aguardando_pagamento", "recusado"], "cartao_online"]);
  const untouched = await left();
  assert.equal(await syncOrder(untouched.id, 0, deps), "ok");
  assert.deepEqual([await state(untouched), (await payment(untouched)).attempts], [["aguardando_pagamento", "recusado"], 0]);
  await overdue(untouched);
  assert.equal(await syncOrder(untouched.id, 0, deps), "ok");
  assert.deepEqual(await state(untouched), ["cancelado", "cancelado"]);
});

test("a page opened while another server was giving up does not leave the customer without the card", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  // The other server's request was refused, and it only gives up when this one is already asking again.
  mp.next("POST", CREATE, "then", () => deps.store.refuse(o.id, null));
  await syncOrder(o.id, 0, deps);
  const [stray] = mp.chargeOf(o.id);
  assert.deepEqual([await state(o), (await payment(o)).external_id], [["aguardando_pagamento", "recusado"], stray.id]);
  assert.equal(await again(o), "ok");
  const page = await payment(o);
  assert.deepEqual([await state(o), page.past_ids, mp.orders.get(stray.id).status], [["aguardando_pagamento", "pendente"], [stray.id], "canceled"]);
  assert.notEqual(page.external_id, stray.id);
});

test("Pix chosen instead of the card, and Mercado Pago makes none: the fixed key or, without one, the card again", async () => {
  const none = mp.refusal(400, "pix_key_not_found");
  const keyless = await cardHouse({ key: false });
  for (const start of [opened, refusedCard]) {
    const o = await start(keyless);
    mp.next("POST", CREATE, none);
    assert.equal(await again(o, "pix"), "unavailable");
    assert.deepEqual([await state(o), await method(o)], [["aguardando_pagamento", "recusado"], "cartao_online"], "never left without a way to pay");
    assert.equal(await again(o), "ok");
    const row = await payment(o);
    assert.match(row.qr_code, PAGE);
    assert.deepEqual([row.payer_email, row.past_ids], [EMAIL, [o.charge]]);
    assert.equal(createdFor(o).at(-1).body.payer.email, EMAIL);
    mp.pay(row.external_id);
    await deliver(row.external_id);
    assert.deepEqual(await state(o), ["recebido", "pago"]);
    assert.equal((await payment(o)).payer_email, null);
  }
  // A Pix we never heard of does not become the card's page.
  const lost = await opened(keyless);
  for (let i = 0; i < 3; i++) mp.next("POST", CREATE, "lost");
  await again(lost, "pix");
  for (let i = 0; i < 2; i++) await syncOrder(lost.id, 0, deps);
  assert.deepEqual([await state(lost), await method(lost)], [["aguardando_pagamento", "recusado"], "cartao_online"]);
  assert.equal((await deliver(mp.chargeOf(lost.id).at(-1).id)).status, 200);
  assert.deepEqual([(await payment(lost)).external_id, (await payment(lost)).qr_code], [null, null]);

  const h = await cardHouse();
  const o = await opened(h);
  mp.next("POST", CREATE, none);
  assert.equal(await again(o, "pix"), "unavailable");
  assert.deepEqual([await state(o), await method(o)], [["aguardando_pagamento", "manual"], "pix"]);
  assert.equal((await payment(o)).payer_email, null, "nothing else will need it");
  // An order that never was the card's keeps trying, as before.
  const pix = await order(keyless);
  mp.next("POST", CREATE, none);
  assert.equal(await syncOrder(pix.id, 0, deps), "unavailable");
  assert.deepEqual([await state(pix), await method(pix)], [["aguardando_pagamento", "criando"], "pix"]);
});

test("a page whose answers were lost, left for Pix, is never taken for the Pix", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  for (let i = 0; i < 3; i++) {
    mp.next("POST", CREATE, "lost");
    assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
  }
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  const [page] = mp.chargeOf(o.id);
  let heard = false;
  mp.next("POST", CREATE, "then", async () => {
    assert.equal((await deliver(page.id)).status, 200);
    heard = true;
  });
  assert.equal(await again(o, "pix"), "ok");
  assert.ok(heard);
  const row = await payment(o);
  assert.equal(row.qr_code, mp.orders.get(row.external_id).qr);
  assert.notEqual(row.external_id, page.id);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
});

test("a lost answer asks for the same page again; a used key opens another", async () => {
  const h = await cardHouse();
  const lost = await cardOrder(h);
  mp.next("POST", CREATE, "lost");
  assert.equal(await syncOrder(lost.id, 0, deps), "unavailable");
  assert.equal(await syncOrder(lost.id, 0, deps), "ok");
  assert.equal(mp.chargeOf(lost.id).length, 1);
  assert.match((await payment(lost)).qr_code, PAGE);
  const used = await cardOrder(h);
  mp.next("POST", CREATE, mp.refusal(409, "idempotency_key_already_used"));
  assert.equal(await syncOrder(used.id, 0, deps), "unavailable");
  assert.equal(await syncOrder(used.id, 0, deps), "ok");
  assert.equal(new Set(createdFor(used).map((c) => c.key)).size, 2);
  assert.match((await payment(used)).qr_code, PAGE);
});

test("a notice that arrives before we recorded the page does not leave the customer without it", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  mp.next("POST", CREATE, "then", async () => {
    assert.equal((await deliver(mp.chargeOf(o.id)[0].id)).status, 200);
    assert.equal((await payment(o)).external_id, null);
  });
  assert.equal(await syncOrder(o.id, 0, deps), "ok");
  assert.match((await payment(o)).qr_code, PAGE);
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
  // Money always counts, recorded or not.
  const paid = await cardOrder(h);
  mp.next("POST", CREATE, "lost");
  await syncOrder(paid.id, 0, deps);
  const [page] = mp.chargeOf(paid.id);
  mp.pay(page.id);
  assert.equal((await deliver(page.id)).status, 200);
  assert.deepEqual([await state(paid), (await payment(paid)).external_id], [["recebido", "pago"], page.id]);
});

test("the customer is only ever sent to an address of Mercado Pago", async () => {
  const h = await cardHouse();
  const strange = [undefined, "", "http://www.mercadopago.com.br/x", "https://mercadopago.com.br.exemplo.com/x", "https://exemplo.com/?mercadopago.com.br", "https://xmercadopago.com.br/", "javascript:alert(1)"];
  for (const checkout_url of strange) {
    const o = await cardOrder(h);
    mp.next("POST", CREATE, { status: 201, body: { id: "ORDX", status: "created", external_reference: o.id, checkout_url } });
    assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
    assert.deepEqual([(await payment(o)).qr_code, (await state(o))[1]], [null, "criando"]);
    assert.equal(await syncOrder(o.id, 0, deps), "ok");
    assert.match((await payment(o)).qr_code, PAGE);
  }
});

test("a Pix whose key was already used never takes the card's page for its own charge", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  // The page was created and we never heard of it; then the customer chose Pix.
  mp.next("POST", CREATE, "lost");
  await syncOrder(o.id, 0, deps);
  for (let i = 0; i < 2; i++) {
    mp.next("POST", CREATE, mp.refusal(500, "internal_error"));
    await syncOrder(o.id, 0, deps);
  }
  assert.deepEqual(await state(o), ["aguardando_pagamento", "recusado"]);
  mp.next("POST", CREATE, mp.refusal(409, "idempotency_key_already_used"));
  assert.equal(await again(o, "pix"), "unavailable");
  assert.equal((await payment(o)).external_id, null);
});

test("the setup check names what is wrong on the server, and never a value", async () => {
  const client = rpcClient(db);
  const setup = (env, db = client) => paymentSetup({ ...deps, env }, db);
  const done = { faltam: [], mercado_pago: "aceito", migracao_030: true, migracao_031: true };
  assert.deepEqual(await setup(deps.env), done);
  // Nothing there, the example's text, or a space that came along with the key.
  const wrong = { ...deps.env, MERCADOPAGO_CLIENT_ID: "app 1", MERCADOPAGO_CLIENT_SECRET: "COLE_AQUI", MERCADOPAGO_WEBHOOK_SECRET: "", MERCADOPAGO_TEST_RESTAURANT: '"casa"' };
  const asked = callsOf("POST", /oauth/).length;
  assert.deepEqual(await setup(wrong), {
    ...done,
    faltam: ["MERCADOPAGO_CLIENT_SECRET", "MERCADOPAGO_WEBHOOK_SECRET", "MERCADOPAGO_CLIENT_ID", "MERCADOPAGO_TEST_RESTAURANT"],
    mercado_pago: "sem_chaves",
  });
  assert.equal(callsOf("POST", /oauth/).length, asked, "nothing to ask without the keys");
  assert.equal((await setup({ ...deps.env, MERCADOPAGO_CLIENT_SECRET: "another-secret" })).mercado_pago, "invalid_client");
  mp.next("POST", /oauth/, "timeout");
  assert.equal((await setup(deps.env)).mercado_pago, "no_answer");

  const without = (names) => ({ rpc: async (name, args) => (names.includes(name) ? { error: { code: "PGRST202" } } : client.rpc(name, args)) });
  assert.deepEqual(await setup(deps.env, without(["restaurant_card_enabled"])), { ...done, migracao_031: false });
  assert.deepEqual(await setup(deps.env, without(["restaurant_card_enabled", "payment_account"])), { ...done, migracao_030: false, migracao_031: false });
  // The database did not answer: nobody knows.
  assert.deepEqual(await setup(deps.env, { rpc: async () => ({ error: { code: "57014" } }) }), { ...done, migracao_030: null, migracao_031: null });
});

test("the owner reads why Mercado Pago did not create the latest charge", async () => {
  const h = await cardHouse();
  const client = rpcClient(db);
  // As the board has them: the newest first, whatever way they are paid.
  const board = "select id,pix_state,payment_method,to_json(created_at) as created_at from orders where restaurant_id=$1 order by orders.created_at desc";
  const problem = async (from = client, restaurant = h) =>
    chargeProblem(from, (await db.query(board, [restaurant.id])).rows, (await status(restaurant)).connected_at);
  assert.equal(await problem(), null, "no order yet");

  const first = await order(h);
  assert.equal(await problem(), null, "still being created");
  mp.next("POST", CREATE, mp.refusal(400, "account_without_key"));
  await syncOrder(first.id, 0, deps);
  assert.deepEqual(await state(first), ["aguardando_pagamento", "manual"]);
  assert.deepEqual(await problem(), { code: "account_without_key", card: false });
  await order(h, { payment_method: "dinheiro" });
  assert.deepEqual(await problem(), { code: "account_without_key", card: false }, "cash says nothing about it");
  // Only a help: the owner's panel opens without it.
  await assert.rejects(() => problem(rpcClient(db, "authenticated")), { code: "42501" });

  const unpaid = await charged(h);
  assert.equal(await problem(), null, "the next one worked");
  await overdue(unpaid);
  await syncOrder(unpaid.id, 0, deps);
  assert.deepEqual(await state(unpaid), ["cancelado", "cancelado"]);
  assert.equal(await problem(), null, "a customer who did not pay is no problem of the account");
  const card = await cardOrder(h);
  mp.next("POST", CREATE, mp.refusal(400, "unsupported_properties"));
  await syncOrder(card.id, 0, deps);
  const closed = { code: "unsupported_properties", card: true };
  assert.deepEqual(await problem(), closed);
  // The checks that follow have nothing to do, however many they are: they leave the reason, do not space
  // themselves out and do not hold the customer who tries another card.
  for (let check = 0; check < 5; check++) assert.equal(await syncOrder(card.id, 0, deps), "ok");
  assert.deepEqual(await problem(), closed);
  assert.deepEqual([(await payment(card)).attempts, (await payment(card)).lease_until], [1, null]);
  assert.equal(await restartPayment(card.id, "cartao_online", deps), "ok");
  assert.deepEqual(await state(card), ["aguardando_pagamento", "pendente"]);
  assert.equal(await problem(), null, "the other card opened");
  const late = await cardOrder(h);
  mp.next("POST", CREATE, mp.refusal(400, "unsupported_properties"));
  await syncOrder(late.id, 0, deps);
  await syncOrder(late.id, 0, deps);
  await overdue(late);
  await syncOrder(late.id, 0, deps);
  assert.deepEqual(await state(late), ["cancelado", "cancelado"]);
  assert.deepEqual(await problem(), closed, "still there when nobody paid in time");
  // A charge that exists and could not be checked now is another matter.
  const refused = await refusedCard(h);
  mp.next("GET", READ, mp.refusal(500, "internal_error"));
  assert.equal(await syncOrder(refused.id, 0, deps), "unavailable");
  assert.equal((await payment(refused)).last_error, "internal_error");
  assert.equal(await problem(), null);

  // Without a fixed key we keep trying until the 30 minutes end, and the owner may only look after that.
  const keyless = await house({ key: false });
  const ended = await order(keyless);
  mp.next("POST", CREATE, mp.refusal(400, "account_without_key"));
  await syncOrder(ended.id, 0, deps);
  assert.deepEqual(await state(ended), ["aguardando_pagamento", "criando"]);
  assert.deepEqual(await problem(client, keyless), { code: "account_without_key", card: false });
  await overdue(ended);
  await syncOrder(ended.id, 0, deps);
  assert.deepEqual(await state(ended), ["cancelado", "cancelado"]);
  assert.deepEqual(await problem(client, keyless), { code: "account_without_key", card: false });
  // It was the account, or the authorization, of that moment: connected again, there is nothing to say yet.
  await connect(keyless);
  assert.equal(await problem(client, keyless), null);
});

test("a reason that cannot be read now never holds the customer, who tries another card", async () => {
  const h = await cardHouse();
  const o = await cardOrder(h);
  mp.next("POST", CREATE, mp.refusal(400, "unsupported_properties"));
  await syncOrder(o.id, 0, deps);
  const down = { select: () => down, eq: () => down, maybeSingle: async () => ({ data: null, error: { code: "57014" } }) };
  const blind = { ...deps, store: createPaymentStore({ ...rpcClient(db), from: () => down }) };
  assert.equal(await syncOrder(o.id, 0, blind), "ok");
  assert.equal((await payment(o)).lease_until, null);
  // The tap has nothing to read: the reason goes away with the card that did not open.
  const unread = { ...deps, store: createPaymentStore({ ...rpcClient(db), from: () => assert.fail("read") }) };
  assert.equal(await restartPayment(o.id, "cartao_online", unread), "ok");
  assert.deepEqual(await state(o), ["aguardando_pagamento", "pendente"]);
});

test("the owner is told the code that says why there was no charge, wherever Mercado Pago writes it", async () => {
  // The answer of its policies, for an account it has not released for this API: outside the list of errors.
  const policies = { blocked_by: "PolicyAgent", message: "At least one policy returned UNAUTHORIZED.", code: "PA_UNAUTHORIZED_RESULT_FROM_POLICIES", status: 403 };
  // Every charge that did not go through is "failed": the reason comes after the payment's number.
  const failed = (...details) => ({ errors: [{ code: "failed", message: "The following transactions failed", details }] });
  for (const [http, body, code] of [
    [403, policies, "PA_UNAUTHORIZED_RESULT_FROM_POLICIES"],
    [402, failed("PAY01K1VTM2TYBDXGMB1CWA74YS4D: invalid_users_involved"), "invalid_users_involved"],
    [402, failed("PAY01K1VTM2TYBDXGMB1CWA74YS4D: a text that is not a code"), "failed"],
    // Something of the customer's never passes for a code.
    [402, failed("payer.first_name: Maria"), "failed"],
    [402, failed(), "failed"],
  ]) {
    const h = await house();
    const o = await order(h);
    mp.next("POST", CREATE, { status: http, body });
    assert.equal(await syncOrder(o.id, 0, deps), "unavailable");
    assert.deepEqual(await state(o), ["aguardando_pagamento", "manual"]);
    assert.equal((await payment(o)).last_error, code);
    assert.equal((await status(h)).broken, false);
  }
});

test("the app's number and the test restaurant are known without configuring them", () => {
  const env = { ...deps.env, MERCADOPAGO_CLIENT_ID: undefined };
  assert.equal(mercadoPagoAvailable(env), true);
  const numberOf = (env) => new URL(createMercadoPago({ ...deps, env }).authorizeUrl({ state: "s", challenge: "c" })).searchParams.get("client_id");
  assert.equal(numberOf(env), "6424010646628417");
  assert.equal(numberOf(deps.env), "app-1", "unless the server says another");
  const demo = "52edae74-8b07-46cb-b506-cd20c203bdfe";
  assert.equal(isTestRestaurant(demo, {}), true, "Brasa Burger, the demonstration menu");
  assert.equal(isTestRestaurant("1a000000-0000-4000-8000-000000000001", {}), false);
  assert.equal(isTestRestaurant(demo, { MERCADOPAGO_TEST_RESTAURANT: "1a000000-0000-4000-8000-000000000001" }), false);
});

test("before migration 031 the automatic Pix goes on as it was", async () => {
  const client = rpcClient(db);
  const older = {
    from: client.from,
    rpc: async (name, args) => {
      if (/^(refuse|restart)_order_payment$/.test(name)) return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
      const answer = await client.rpc(name, args);
      if (Array.isArray(answer.data)) answer.data.forEach((row) => ["card", "past"].forEach((column) => delete row[column]));
      return answer;
    },
  };
  const old = { ...deps, store: createPaymentStore(older) };
  const h = await house();
  const o = await order(h);
  assert.equal(await syncOrder(o.id, 0, old), "ok");
  const [charge] = mp.chargeOf(o.id);
  mp.pay(charge.id);
  const n = mp.notice(charge.id);
  assert.equal((await handlePaymentWebhook(n.url, n.body, n.headers, old)).status, 200);
  assert.deepEqual(await state(o), ["recebido", "pago"]);
});

test("before migration 030 nothing breaks", async () => {
  const missing = { rpc: async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } }) };
  const old = { ...deps, store: createPaymentStore(missing) };
  assert.deepEqual(await sweepPayments({ minAgeSeconds: 45, budgetMs: 30_000 }, old), { checked: 0, failed: 0 });
  assert.equal(await syncOrder(crypto.randomUUID(), 0, old), "skipped");
});

test("no error, answer or stored failure carries a token or a key", async () => {
  const h = await house();
  const o = await order(h);
  const leak = "APP_USR-secret-in-the-answer";
  mp.next("POST", CREATE, { status: 400, body: { errors: [{ code: `bad ${leak}`, message: leak }] } });
  await syncOrder(o.id, 0, deps);
  assert.equal((await payment(o)).last_error, "http_400");
  mp.next("POST", /oauth/, { status: 400, body: { message: leak } });
  const error = await connect(h).catch((e) => e);
  const shown = JSON.stringify([error.message, error.reason, error.stack, Object.values(error)]);
  assert.ok(!shown.includes(leak) && !shown.includes("app-secret"));
});
