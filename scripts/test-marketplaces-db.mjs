import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTestDatabase } from "./lib/test-db.mjs";

const db = await createTestDatabase();
let count = 0;
const a = "19000000-0000-4000-8000-0000000000b1",
  ownerA = "29000000-0000-4000-8000-0000000000b1";

async function ok(name, fn) {
  await fn();
  console.log("PASS " + name);
  count++;
}
async function root() {
  await db.exec("reset role");
}
async function login(user) {
  await root();
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
  await db.exec("set role authenticated");
}
async function anon() {
  await root();
  await db.query("select set_config('request.jwt.claim.sub','',false)");
  await db.exec("set role anon");
}
async function rejects(fn, code) {
  await assert.rejects(fn, (error) => String(error.message).includes(code));
}

await db.query("insert into auth.users values($1)", [ownerA]);
await db.query(
  "insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa M','mkt-a',true,'America/Sao_Paulo')",
  [a],
);
await db.query("insert into restaurant_members values($1,$2,'owner')", [a, ownerA]);

let seq = 0;
async function guest() {
  seq++;
  const { rows } = await db.query(
    "insert into guest_sessions(restaurant_id,token_hash,expires_at) values($1,$2,now()+interval '1 day') returning id",
    [a, String(seq + 9500).padStart(64, "0")],
  );
  return rows[0].id;
}
// Inserts an order; platform orders omit guest/table.
async function insertOrder({ channel = "propria", externalId = null, guestId = null, fulfillment = "entrega", payment = "dinheiro" } = {}) {
  await root();
  const { rows } = await db.query(
    `insert into orders(restaurant_id,guest_session_id,customer_name,customer_phone,total_cents,status,
      idempotency_key,payload_hash,fulfillment,payment_method,channel,external_id)
     values($1,$2,'Cliente','11988887777',5000,'recebido',$3,'x',$4,$5,$6,$7) returning id`,
    [a, guestId, crypto.randomUUID(), fulfillment, payment, channel, externalId],
  );
  return rows[0].id;
}
const item = (order) =>
  db.query(
    "insert into order_items(restaurant_id,order_id,product_id,product_name,unit_price_cents,quantity) values($1,$2,null,'Combo',1000,1)",
    [a, order],
  );

await ok("own orders keep every existing check", async () => {
  await rejects(() => insertOrder({ channel: "propria", guestId: null }), "orders_channel_guest");
  await rejects(
    async () => insertOrder({ channel: "propria", guestId: await guest(), externalId: "x1" }),
    "orders_channel_external",
  );
  await rejects(() => insertOrder({ channel: "outro", externalId: "x" }), "orders_channel_check");
  assert.ok(await insertOrder({ guestId: await guest() }));
});

await ok("platform order needs external id", async () => {
  await rejects(() => insertOrder({ channel: "ifood" }), "orders_channel_external");
  assert.ok(await insertOrder({ channel: "ifood", externalId: "if-1", payment: "online" }));
  await rejects(() => insertOrder({ channel: "ifood", externalId: "if-2", payment: null }), "orders_fulfillment_payment");
});

await ok("external id unique per channel", async () => {
  await rejects(() => insertOrder({ channel: "ifood", externalId: "if-1", payment: "online" }), "orders_channel_external_uq");
  assert.ok(await insertOrder({ channel: "99food", externalId: "if-1", payment: "online" }));
});

await ok("platform items may omit product", async () => {
  const platform = await insertOrder({ channel: "ifood", externalId: "if-items", payment: "online" });
  await item(platform);
  await rejects(async () => item(await insertOrder({ guestId: await guest() })), "INVALID_INPUT");
});

await ok("platform address may omit zone; status events carry actor kind", async () => {
  const o = await insertOrder({ channel: "99food", externalId: "n-addr", payment: "cartao" });
  await db.query(
    "insert into order_addresses(order_id,restaurant_id,zone_id,zone_name,street,number) values($1,$2,null,'—','Rua A','1')",
    [o, a],
  );
  await db.query("insert into order_status_events(restaurant_id,order_id,status) values($1,$2,'recebido')", [a, o]);
  assert.equal((await db.query("select actor_kind from order_status_events where order_id=$1", [o])).rows[0].actor_kind, "equipe");
  await rejects(
    () => db.query("insert into order_status_events(restaurant_id,order_id,status,actor_kind) values($1,$2,'recebido','x')", [a, o]),
    "actor_kind",
  );
});

await ok("new tables are closed to clients", async () => {
  await db.query("insert into marketplace_links(restaurant_id,channel,external_store_id) values($1,'ifood','st-1')", [a]);
  assert.equal((await db.query("select status from marketplace_links")).rows[0].status, "ativo");
  await login(ownerA);
  for (const table of ["marketplace_links", "marketplace_events", "marketplace_outbox"]) {
    await rejects(() => db.query(`select * from ${table}`), "permission denied");
  }
  await root();
});

// --- Platform orders (create_platform_order / apply_platform_event) ---
const b = "19000000-0000-4000-8000-0000000000b2";
await db.query(
  "insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa N','mkt-b',true,'America/Sao_Paulo')",
  [b],
);
const oddFixture = JSON.parse(
  readFileSync(new URL("../tests/fixtures/ifood/order-odd.normalized.json", import.meta.url), "utf8"),
);
await db.query("insert into marketplace_links(restaurant_id,channel,external_store_id) values($1,'ifood',$2)", [b, oddFixture.storeId]);

let ext = 0;
function platformOrder(overrides = {}) {
  ext++;
  return {
    externalId: "ext-" + ext,
    displayId: String(4800 + ext),
    storeId: "st-1",
    createdAt: "2026-12-18T19:00:00.000Z",
    scheduledFor: null,
    fulfillment: "entrega",
    originalType: "DELIVERY",
    externalLogistics: false,
    customer: { name: "Maria", phone: "11999990000" },
    address: { street: "Rua das Flores", number: "12", complement: "Ap 3", reference: "", neighborhood: "Centro" },
    items: [{ name: "X-Burger", externalCode: "XB", quantity: 2, unitPriceCents: 2000, details: "Sem cebola" }],
    deliveryFeeCents: 500,
    discountCents: 0,
    totalCents: 4500,
    payment: { method: "online", changeForCents: null },
    raw: { id: "ext-" + ext },
    ...overrides,
  };
}
async function createPlatform(order, channel = "ifood", store = order.storeId) {
  await root();
  const { rows } = await db.query("select create_platform_order($1,$2,$3) r", [channel, store, JSON.stringify(order)]);
  return rows[0].r;
}
async function platformEvent(externalId, kind, reason = null, payload = {}, channel = "ifood") {
  await root();
  const { rows } = await db.query("select apply_platform_event($1,$2,$3,$4,$5) r", [
    channel,
    externalId,
    kind,
    reason,
    JSON.stringify(payload),
  ]);
  return rows[0].r;
}
const orderRow = async (id) => (await db.query("select * from orders where id=$1", [id])).rows[0];
const outbox = async (id) =>
  (await db.query("select action from marketplace_outbox where order_id=$1 order by created_at, action", [id])).rows.map((r) => r.action);
async function setStatus(id, status, extra = "") {
  await root();
  await db.query(`update orders set status=$2 ${extra} where id=$1`, [id, status]);
}

await ok("duplicate create returns the same order", async () => {
  const order = platformOrder();
  const first = await createPlatform(order);
  const second = await createPlatform(order);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(
    Number((await db.query("select count(*) from orders where channel='ifood' and external_id=$1", [order.externalId])).rows[0].count),
    1,
  );
  const o = await orderRow(first.id);
  assert.equal(o.restaurant_id, a);
  assert.equal(o.status, "recebido");
  assert.equal(o.external_display_id, order.displayId);
  assert.equal(o.external_store_id, "st-1");
  assert.equal(o.external_logistics, false);
  assert.equal(o.payment_method, "online");
  assert.equal(o.guest_session_id, null);
  // Privacy: only the platform order type is kept from the raw payload.
  assert.deepEqual(o.external_payload, { orderType: "DELIVERY" });
  const events = (await db.query("select status,actor_kind,actor_id from order_status_events where order_id=$1", [first.id])).rows;
  assert.deepEqual(events, [{ status: "recebido", actor_kind: "plataforma", actor_id: null }]);
  assert.deepEqual(await outbox(first.id), ["confirm"]);
  const addr = (await db.query("select zone_id,zone_name,street,number,complement from order_addresses where order_id=$1", [first.id])).rows[0];
  assert.deepEqual(addr, { zone_id: null, zone_name: "Centro", street: "Rua das Flores", number: "12", complement: "Ap 3" });
  const items = (await db.query("select product_id,product_name,external_code,quantity,unit_price_cents,details from order_items where order_id=$1", [first.id])).rows;
  assert.deepEqual(items, [
    { product_id: null, product_name: "X-Burger", external_code: "XB", quantity: 2, unit_price_cents: 2000, details: "Sem cebola" },
  ]);
  // service_role only
  await login(ownerA);
  await rejects(() => db.query("select create_platform_order('ifood','st-1',$1)", [JSON.stringify(platformOrder())]), "permission denied");
  await rejects(() => db.query("select apply_platform_event('ifood',$1,'confirmed',null,'{}')", [order.externalId]), "permission denied");
  await root();
});

await ok("auto-accept off starts waiting", async () => {
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const r = await createPlatform(platformOrder({ fulfillment: "retirada", address: null, deliveryFeeCents: 0, totalCents: 4000 }));
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  const o = await orderRow(r.id);
  assert.equal(o.status, "aguardando_aceite");
  assert.equal(o.fulfillment, "retirada");
  assert.deepEqual(await outbox(r.id), []);
  assert.equal(Number((await db.query("select count(*) from order_addresses where order_id=$1", [r.id])).rows[0].count), 0);
});

await ok("unlinked store is rejected", async () => {
  await rejects(() => createPlatform(platformOrder({ storeId: "nope" })), "STORE_NOT_LINKED");
  await rejects(() => createPlatform(platformOrder(), "99food", "st-1"), "STORE_NOT_LINKED");
  await root();
  await db.query("update marketplace_links set status='desvinculado' where restaurant_id=$1 and channel='ifood'", [a]);
  await rejects(() => createPlatform(platformOrder()), "STORE_NOT_LINKED");
  await root();
  await db.query("update marketplace_links set status='ativo' where restaurant_id=$1 and channel='ifood'", [a]);
});

await ok("odd platform data is normalized", async () => {
  const r = await createPlatform(oddFixture);
  assert.equal(r.created, true);
  const o = await orderRow(r.id);
  assert.equal(o.restaurant_id, b);
  assert.equal(o.external_created_at.toISOString(), oddFixture.createdAt);
  assert.equal(o.total_cents, 20099);
  assert.equal(o.delivery_fee_cents, 599);
  assert.equal(o.customer_phone, oddFixture.customer.phone);
  const addr = (await db.query("select street,number,reference,zone_name from order_addresses where order_id=$1", [r.id])).rows[0];
  assert.deepEqual(addr, { street: "Endereço: R", number: "s/n", reference: "Portão azul", zone_name: "Centro" });
  const items = (
    await db.query("select product_name,quantity,unit_price_cents,details from order_items where order_id=$1 order by quantity desc, unit_price_cents desc", [r.id])
  ).rows;
  assert.deepEqual(items, [
    { product_name: "Coxinha", quantity: 20, unit_price_cents: 650, details: "" },
    { product_name: "Coxinha", quantity: 10, unit_price_cents: 650, details: "" },
    { product_name: "Refrigerante lata", quantity: 1, unit_price_cents: 1, details: "(item grátis)" },
  ]);
});

await ok("placement time falls back to now and never lies in the future", async () => {
  const noTime = platformOrder();
  delete noTime.createdAt;
  const missing = await createPlatform(noTime);
  const future = await createPlatform(platformOrder({ createdAt: "2999-01-01T00:00:00.000Z" }));
  for (const id of [missing.id, future.id]) {
    const { rows } = await db.query("select abs(extract(epoch from external_created_at-now())) d from orders where id=$1", [id]);
    assert.ok(Number(rows[0].d) < 60);
  }
  const own = await insertOrder({ guestId: await guest() });
  assert.equal((await orderRow(own)).external_created_at, null);
});

await ok("platform couriers never get dispatch", async () => {
  const r = await createPlatform(platformOrder({ externalLogistics: true }));
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, r.id]);
  await db.query("select advance_order($1,$2,'em_preparo','pronto')", [a, r.id]);
  await db.query("select advance_order($1,$2,'pronto','saiu_para_entrega')", [a, r.id]);
  await root();
  assert.deepEqual((await outbox(r.id)).sort(), ["confirm", "ready", "start_preparation"]);
  // Run siblings: the started order dispatches, the external-logistics sibling does not.
  const mine = await createPlatform(platformOrder());
  const theirs = await createPlatform(platformOrder({ externalLogistics: true }));
  const courier = (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Biu',500) returning id", [a])).rows[0].id;
  const run = (await db.query("insert into delivery_runs(restaurant_id,courier_id) values($1,$2) returning id", [a, courier])).rows[0].id;
  await db.query("update orders set status='pronto',run_id=$2,courier_fee_cents=500 where id=any($1)", [[mine.id, theirs.id], run]);
  await login(ownerA);
  await db.query("select advance_order($1,$2,'pronto','saiu_para_entrega')", [a, mine.id]);
  await root();
  assert.equal((await orderRow(theirs.id)).status, "saiu_para_entrega");
  assert.deepEqual((await outbox(mine.id)).sort(), ["confirm", "dispatch"]);
  assert.deepEqual(await outbox(theirs.id), ["confirm"]);
});

await ok("cash change is kept only for dinheiro", async () => {
  const cash = await createPlatform(platformOrder({ payment: { method: "dinheiro", changeForCents: 10000 } }));
  assert.equal((await orderRow(cash.id)).change_for_cents, 10000);
  const card = await createPlatform(platformOrder({ payment: { method: "cartao", changeForCents: 10000 } }));
  assert.equal((await orderRow(card.id)).change_for_cents, null);
});

await ok("stale event is ignored", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  await setStatus(r.id, "pronto");
  const res = await platformEvent(order.externalId, "confirmed");
  assert.deepEqual(res, { id: r.id, applied: false, status: "pronto" });
  assert.equal((await orderRow(r.id)).status, "pronto");
  await rejects(() => platformEvent("missing-order", "confirmed"), "NOT_FOUND");
  await rejects(() => platformEvent(order.externalId, "weird"), "INVALID_INPUT");
});

await ok("platform confirm moves a waiting order forward without outbox", async () => {
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const order = platformOrder();
  const r = await createPlatform(order);
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  const res = await platformEvent(order.externalId, "confirmed");
  assert.deepEqual(res, { id: r.id, applied: true, status: "recebido" });
  assert.equal((await orderRow(r.id)).estimate_minutes, null);
  assert.deepEqual(await outbox(r.id), []);
  const ev = (await db.query("select actor_kind from order_status_events where order_id=$1 and status='recebido'", [r.id])).rows;
  assert.deepEqual(ev, [{ actor_kind: "plataforma" }]);
  assert.equal((await platformEvent(order.externalId, "ready")).status, "pronto");
  assert.equal((await platformEvent(order.externalId, "preparing")).applied, false);
});

await ok("platform cancel mid-run unwinds the run", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  await root();
  const courier = (
    await db.query("insert into couriers(restaurant_id,name,fee_cents,last_lat,last_lng,last_seen_at) values($1,'Joca',700,-23.5,-46.6,now()) returning id", [a])
  ).rows[0].id;
  const run = (
    await db.query("insert into delivery_runs(restaurant_id,courier_id,status,started_at) values($1,$2,'em_rota',now()) returning id", [a, courier])
  ).rows[0].id;
  await setStatus(r.id, "saiu_para_entrega", ", run_id='" + run + "', courier_fee_cents=700, out_at=now()");
  const res = await platformEvent(order.externalId, "cancelled", "Cliente desistiu");
  assert.deepEqual(res, { id: r.id, applied: true, status: "cancelado" });
  const o = await orderRow(r.id);
  assert.equal(o.status, "cancelado");
  assert.equal(o.cancellation_reason, "Cliente desistiu");
  assert.equal(o.run_id, null);
  assert.equal(o.courier_fee_cents, null);
  assert.equal((await db.query("select status from delivery_runs where id=$1", [run])).rows[0].status, "concluida");
  assert.equal((await db.query("select last_lat from couriers where id=$1", [courier])).rows[0].last_lat, null);
  const ev = (await db.query("select actor_kind,reason from order_status_events where order_id=$1 and status='cancelado'", [r.id])).rows;
  assert.deepEqual(ev, [{ actor_kind: "plataforma", reason: "Cliente desistiu" }]);
  assert.deepEqual(await outbox(r.id), ["confirm"]);
  // A closed order ignores further events; a default reason is used when none is sent.
  assert.equal((await platformEvent(order.externalId, "cancelled")).applied, false);
  const other = platformOrder();
  const r2 = await createPlatform(other);
  await platformEvent(other.externalId, "cancelled", "  ");
  assert.equal((await orderRow(r2.id)).cancellation_reason, "Cancelado pela plataforma");
});

await ok("concluded closes platform pickup", async () => {
  const order = platformOrder({ externalLogistics: true });
  const r = await createPlatform(order);
  await setStatus(r.id, "pronto");
  const res = await platformEvent(order.externalId, "concluded");
  assert.deepEqual(res, { id: r.id, applied: true, status: "entregue" });
  const o = await orderRow(r.id);
  assert.equal(o.status, "entregue");
  assert.ok(o.delivered_at);
});

await ok("board confirm needs no estimate on platform orders", async () => {
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const r = await createPlatform(platformOrder());
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  await login(ownerA);
  await db.query("select advance_order($1,$2,'aguardando_aceite','recebido',null,null)", [a, r.id]);
  await root();
  assert.equal((await orderRow(r.id)).status, "recebido");
  assert.deepEqual(await outbox(r.id), ["confirm"]);
  const own = await insertOrder({ guestId: await guest() });
  await setStatus(own, "aguardando_aceite");
  await login(ownerA);
  await rejects(() => db.query("select advance_order($1,$2,'aguardando_aceite','recebido',null,null)", [a, own]), "INVALID_TRANSITION");
  await root();
});

await ok("board transitions enqueue outbox", async () => {
  const r = await createPlatform(platformOrder({ externalLogistics: true }));
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, r.id]);
  await db.query("select advance_order($1,$2,'em_preparo','pronto')", [a, r.id]);
  await db.query("select advance_order($1,$2,'pronto','entregue')", [a, r.id]);
  await root();
  // Rows created in the same millisecond tie on created_at, so compare as a set.
  assert.deepEqual((await outbox(r.id)).sort(), ["confirm", "ready", "start_preparation"]);
  // Own logistics (026): pronto sends ready, then saiu_para_entrega sends dispatch (iFood: ready before dispatch).
  const own = await createPlatform(platformOrder());
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, own.id]);
  await db.query("select advance_order($1,$2,'em_preparo','pronto')", [a, own.id]);
  await rejects(() => db.query("select advance_order($1,$2,'pronto','entregue')", [a, own.id]), "INVALID_TRANSITION");
  await db.query("select advance_order($1,$2,'pronto','saiu_para_entrega')", [a, own.id]);
  await root();
  assert.deepEqual((await outbox(own.id)).sort(), ["confirm", "dispatch", "ready", "start_preparation"]);
  const sent = (await db.query("select action from marketplace_outbox where order_id=$1 and action in ('ready','dispatch') order by created_at", [own.id])).rows;
  assert.deepEqual(sent.map((r) => r.action), ["ready", "dispatch"]);
  const propria = await insertOrder({ guestId: await guest() });
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, propria]);
  await root();
  assert.deepEqual(await outbox(propria), []);
});

await ok("cancel request is stored and cleared", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  const res = await platformEvent(order.externalId, "cancel_requested", "Demorou demais", { expires_at: "2026-12-18T20:00:00.000Z" });
  assert.deepEqual(res, { id: r.id, applied: true, status: "recebido" });
  assert.deepEqual((await orderRow(r.id)).cancel_request, { reason: "Demorou demais", expires_at: "2026-12-18T20:00:00.000Z" });
  const closed = await platformEvent(order.externalId, "cancel_request_closed");
  assert.deepEqual(closed, { id: r.id, applied: true, status: "recebido" });
  assert.equal((await orderRow(r.id)).cancel_request, null);
  assert.equal((await platformEvent(order.externalId, "cancel_request_closed")).applied, false);
});

await ok("a customer's dispute keeps its id and accept reason; its settlement clears only that request", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  const payload = { at: "2026-12-18T19:55:00.000Z", disputeId: "dsp-9", expiresAt: "2026-12-18T20:02:00.000Z", acceptReason: "PRODUCT_QUALITY" };
  assert.equal((await platformEvent(order.externalId, "cancel_requested", "Comida fria", payload)).applied, true);
  assert.deepEqual((await orderRow(r.id)).cancel_request, {
    reason: "Comida fria", expires_at: "2026-12-18T20:02:00.000Z", dispute_id: "dsp-9", accept_reason: "PRODUCT_QUALITY",
  });
  const settled = await platformEvent(order.externalId, "cancel_request_settled");
  assert.deepEqual(settled, { id: r.id, applied: true, status: "recebido" });
  assert.equal((await orderRow(r.id)).cancel_request, null);
  // Nothing to settle: no-op, and no early refusal is recorded (unlike CARF).
  assert.equal((await platformEvent(order.externalId, "cancel_request_settled")).applied, false);
  assert.equal((await orderRow(r.id)).cancel_request, null);
  // A pending restaurant request is never cleared by a customer's settlement.
  await platformEvent(order.externalId, "merchant_cancel_requested", "Falta de item");
  assert.equal((await platformEvent(order.externalId, "cancel_request_settled")).applied, false);
  assert.equal((await orderRow(r.id)).cancel_request.kind, "merchant");
});

// --- Links, ops helpers and courier cash ---
const ownerB = "29000000-0000-4000-8000-0000000000b2";
await root();
await db.query("insert into auth.users values($1)", [ownerB]);
await db.query("insert into restaurant_members values($1,$2,'owner')", [b, ownerB]);
const setPlan = (rest, plan, status = "ativo") =>
  db.query("update restaurant_billing set plan=$2,status=$3 where restaurant_id=$1", [rest, plan, status]);
const linkRow = async (rest, channel) =>
  (await db.query("select * from marketplace_links where restaurant_id=$1 and channel=$2", [rest, channel])).rows[0];
const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();

await ok("link requires Profissional and unique store", async () => {
  await login(ownerA);
  await rejects(() => db.query("select link_marketplace($1,'99food','99-a')", [a]), "PLAN_REQUIRED");
  await rejects(() => db.query("select set_food99_fee($1,10)", [a]), "PLAN_REQUIRED");
  await root();
  await setPlan(a, "profissional");
  await login(ownerA);
  await db.query("select link_marketplace($1,'99food',' 99-a ')", [a]);
  await root();
  let row = await linkRow(a, "99food");
  assert.equal(row.external_store_id, "99-a");
  assert.equal(row.status, "ativo");
  await login(ownerA);
  // Store already linked (and active) at another restaurant.
  await rejects(() => db.query("select link_marketplace($1,'ifood',$2)", [a, oddFixture.storeId]), "STORE_IN_USE");
  await rejects(() => db.query("select link_marketplace($1,'outro','x')", [a]), "INVALID_INPUT");
  await rejects(() => db.query("select link_marketplace($1,'ifood','   ')", [a]), "INVALID_INPUT");
  await login(ownerB);
  await rejects(() => db.query("select link_marketplace($1,'99food','99-x')", [a]), "FORBIDDEN");
  await rejects(() => db.query("select unlink_marketplace($1,'99food')", [a]), "FORBIDDEN");
  // Unlinking keeps the row; unlinking stays possible after the plan drops.
  await root();
  await setPlan(a, "essencial");
  await login(ownerA);
  await db.query("select unlink_marketplace($1,'99food')", [a]);
  await root();
  row = await linkRow(a, "99food");
  assert.equal(row.status, "desvinculado");
  await setPlan(a, "profissional");
  // A store released by another restaurant can be linked again.
  await setPlan(b, "profissional");
  await login(ownerB);
  await db.query("select link_marketplace($1,'99food','99-a')", [b]);
  await root();
  assert.equal((await linkRow(b, "99food")).status, "ativo");
  assert.equal(await linkRow(a, "99food"), undefined);
  await login(ownerA);
  await rejects(() => db.query("select link_marketplace($1,'99food','99-a')", [a]), "STORE_IN_USE");
  await db.query("select link_marketplace($1,'99food','99-a2')", [a]);
  await root();
  assert.equal((await linkRow(a, "99food")).external_store_id, "99-a2");
  await anon();
  await rejects(() => db.query("select link_marketplace($1,'99food','99-z')", [a]), "permission denied");
  await root();
});

await ok("status lists links and orders still arriving", async () => {
  await root();
  const existing = await createPlatform(platformOrder());
  const ext = (await orderRow(existing.id)).external_id;
  const events = [
    ["ev-p1", a, "placed", { externalOrderId: "pend-1" }, minutesAgo(2)], // counted
    ["ev-p2", a, "placed", { externalOrderId: "pend-2" }, minutesAgo(0)], // too recent
    ["ev-p3", a, "placed", { externalOrderId: ext }, minutesAgo(2)], // order exists
    ["ev-p4", a, "confirmed", { externalOrderId: "pend-4" }, minutesAgo(2)], // not a new order
    ["ev-p5", null, "placed", { externalOrderId: "pend-5" }, minutesAgo(2)], // found by store
    ["ev-p6", a, "placed", { externalOrderId: "pend-6", at: minutesAgo(3) }, minutesAgo(0)], // placed long ago
  ];
  for (const [id, rest, kind, payload, at] of events)
    await db.query(
      "insert into marketplace_events(channel,external_event_id,external_store_id,restaurant_id,kind,payload,received_at) values('ifood',$1,'st-1',$2,$3,$4,$5)",
      [id, rest, kind, JSON.stringify(payload), at],
    );
  await login(ownerA);
  const status = (await db.query("select marketplace_status($1) r", [a])).rows[0].r;
  assert.deepEqual(
    status.map((s) => [s.channel, s.external_store_id, s.status, s.pending_orders]),
    [["99food", "99-a2", "ativo", 0], ["ifood", "st-1", "ativo", 3]],
  );
  assert.ok("last_event_at" in status[0] && "last_error" in status[0]);
  await login(ownerB);
  await rejects(() => db.query("select marketplace_status($1)", [a]), "FORBIDDEN");
  await root();
});

await ok("reconcile claim respects 5 minutes and lease", async () => {
  await root();
  const claim = async (rest = a) => (await db.query("select marketplace_claim_reconcile($1) r", [rest])).rows[0].r;
  assert.equal(await claim(), true);
  assert.equal(await claim(), false); // live lease
  const lease = (await db.query("select extract(epoch from reconciling_until-now()) s from marketplace_links where restaurant_id=$1 and channel='ifood'", [a])).rows[0].s;
  assert.ok(Number(lease) > 100 && Number(lease) <= 120);
  await db.query("select marketplace_finish_reconcile($1,null)", [a]);
  assert.equal((await linkRow(a, "ifood")).reconciling_until, null);
  assert.equal(await claim(), false); // reconciled just now
  await db.query("update marketplace_links set last_reconciled_at=now()-interval '4 minutes' where restaurant_id=$1", [a]);
  assert.equal(await claim(), false);
  await db.query("update marketplace_links set last_reconciled_at=now()-interval '5 minutes 1 second' where restaurant_id=$1", [a]);
  assert.equal(await claim(), true);
  // An expired lease (crashed run) can be taken over.
  await db.query("update marketplace_links set reconciling_until=now()-interval '1 second' where restaurant_id=$1", [a]);
  assert.equal(await claim(), true);
  await db.query("select marketplace_finish_reconcile($1,'HTTP 500')", [a]);
  let row = await linkRow(a, "ifood");
  assert.equal(row.status, "erro");
  assert.equal(row.last_error, "HTTP 500");
  await db.query("update marketplace_links set last_reconciled_at=now()-interval '6 minutes' where restaurant_id=$1", [a]);
  assert.equal(await claim(), true);
  await db.query("select marketplace_finish_reconcile($1,null)", [a]);
  row = await linkRow(a, "ifood");
  assert.equal(row.status, "ativo");
  assert.equal(row.last_error, null);
  assert.ok(row.last_reconciled_at);
  // No active link: nothing to claim.
  const lonely = "19000000-0000-4000-8000-0000000000b3";
  await db.query("insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa O','mkt-c',true,'America/Sao_Paulo')", [lonely]);
  assert.equal(await claim(lonely), false);
  await login(ownerA);
  await rejects(() => db.query("select marketplace_claim_reconcile($1)", [a]), "permission denied");
  await rejects(() => db.query("select marketplace_finish_reconcile($1,null)", [a]), "permission denied");
  await root();
});

await ok("auto-accept due after 6 minutes only", async () => {
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const due = await createPlatform(platformOrder({ createdAt: minutesAgo(7) })); // arrived late: created_at is now
  const early = await createPlatform(platformOrder({ createdAt: minutesAgo(5) }));
  const accepted = await createPlatform(platformOrder({ createdAt: minutesAgo(9) }));
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  await setStatus(accepted.id, "recebido");
  // Without a placement time the local creation time counts.
  const fallback = await insertOrder({ channel: "ifood", externalId: "no-time", payment: "online" });
  await setStatus(fallback, "aguardando_aceite", ", external_created_at=null, created_at=now()-interval '7 minutes'");
  const own = await insertOrder({ guestId: await guest() });
  await setStatus(own, "aguardando_aceite", ", created_at=now()-interval '20 minutes'");
  const ids = (await db.query("select * from marketplace_due_auto_accept(1000) id")).rows.map((r) => r.id);
  assert.ok(ids.includes(due.id));
  assert.ok(ids.includes(fallback));
  assert.ok(!ids.includes(early.id));
  assert.ok(!ids.includes(accepted.id));
  assert.ok(!ids.includes(own));
  assert.equal((await db.query("select * from marketplace_due_auto_accept(1) id")).rows.length, 1);
  await login(ownerA);
  await rejects(() => db.query("select * from marketplace_due_auto_accept(10)"), "permission denied");
  await root();
});

await ok("outbox backoff and sync_error", async () => {
  const r = await createPlatform(platformOrder());
  const row = (await db.query("select id from marketplace_outbox where order_id=$1", [r.id])).rows[0];
  const claimed = (await db.query("select * from marketplace_claim_outbox(1000)")).rows;
  const mine = claimed.find((x) => x.id === row.id);
  assert.equal(mine.attempts, 1);
  assert.equal(mine.action, "confirm");
  const wait = async () =>
    Number((await db.query("select extract(epoch from next_attempt_at-now()) s from marketplace_outbox where id=$1", [row.id])).rows[0].s);
  let s = await wait();
  assert.ok(s > 55 && s <= 60, String(s));
  // Not due again until the backoff passes.
  assert.ok(!(await db.query("select * from marketplace_claim_outbox(1000)")).rows.some((x) => x.id === row.id));
  await db.query("update marketplace_outbox set next_attempt_at=now() where id=$1", [row.id]);
  await db.query("select * from marketplace_claim_outbox(1000)");
  s = await wait();
  assert.ok(s > 115 && s <= 120, String(s));
  await db.query("update marketplace_outbox set next_attempt_at=now(),attempts=7 where id=$1", [row.id]);
  await db.query("select * from marketplace_claim_outbox(1000)");
  s = await wait();
  assert.ok(s > 3595 && s <= 3600, String(s));
  // Failure marks the order; success clears it and finishes the row.
  await db.query("select marketplace_outbox_done($1,'Pedido já cancelado')", [row.id]);
  assert.equal((await orderRow(r.id)).sync_error, "Pedido já cancelado");
  let out = (await db.query("select done_at,last_error from marketplace_outbox where id=$1", [row.id])).rows[0];
  assert.equal(out.done_at, null);
  assert.equal(out.last_error, "Pedido já cancelado");
  await db.query("select marketplace_outbox_done($1,null)", [row.id]);
  assert.equal((await orderRow(r.id)).sync_error, null);
  out = (await db.query("select done_at,last_error from marketplace_outbox where id=$1", [row.id])).rows[0];
  assert.ok(out.done_at);
  assert.equal(out.last_error, null);
  await db.query("update marketplace_outbox set next_attempt_at=now()-interval '1 hour' where id=$1", [row.id]);
  assert.ok(!(await db.query("select * from marketplace_claim_outbox(1000)")).rows.some((x) => x.id === row.id));
  await login(ownerA);
  await rejects(() => db.query("select * from marketplace_claim_outbox(1)"), "permission denied");
  await rejects(() => db.query("select marketplace_outbox_done($1,null)", [row.id]), "permission denied");
  await root();
});

await ok("raw events are purged after 7 days", async () => {
  await db.query(
    "insert into marketplace_events(channel,external_event_id,kind,received_at) values('ifood','old-1','placed',now()-interval '8 days'),('ifood','new-1','placed',now()-interval '6 days')",
  );
  const n = (await db.query("select purge_marketplace_events() n")).rows[0].n;
  assert.ok(n >= 1);
  const left = (await db.query("select external_event_id from marketplace_events where external_event_id in ('old-1','new-1')")).rows;
  assert.deepEqual(left, [{ external_event_id: "new-1" }]);
  await login(ownerA);
  await rejects(() => db.query("select purge_marketplace_events()"), "permission denied");
  await root();
});

await ok("online platform orders add no courier cash", async () => {
  await root();
  const courier = (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Caixa',0) returning id", [a])).rows[0].id;
  const run = (await db.query("insert into delivery_runs(restaurant_id,courier_id,status,started_at) values($1,$2,'em_rota',now()) returning id", [a, courier])).rows[0].id;
  const online = (await createPlatform(platformOrder({ totalCents: 4500 }))).id;
  const cash = (await createPlatform(platformOrder({ totalCents: 3000, payment: { method: "dinheiro", changeForCents: null } }))).id;
  const own = await insertOrder({ guestId: await guest() }); // 5000 in dinheiro
  await db.query("update orders set status='entregue',run_id=$2,out_at=now(),delivered_at=now() where id=any($1)", [[online, cash, own], run]);
  const f = (
    await db.query(
      "select * from courier_day_figures($1,$2,(now() at time zone 'America/Sao_Paulo')::date,false,false)",
      [a, courier],
    )
  ).rows[0];
  assert.equal(f.deliveries, 3);
  assert.equal(f.cash_received_cents, 8000);
  assert.equal(f.cash_to_return_cents, 8000);
});

await ok("origin report keys platform orders by channel", async () => {
  await root();
  const n99 = await insertOrder({ channel: "99food", externalId: "origin-99", payment: "online" });
  await db.query("update orders set status='entregue',origin='instagram' where id=$1", [n99]);
  await login(ownerA);
  const month = (await db.query("select (now() at time zone 'America/Sao_Paulo')::date::text d")).rows[0].d;
  const rows = (await db.query("select origin_report($1,$2::date) r", [a, month])).rows[0].r;
  const by = Object.fromEntries(rows.map((x) => [x.origin, x]));
  await root();
  const counts = Object.fromEntries(
    (await db.query("select channel,count(*)::int n from orders where restaurant_id=$1 and status='entregue' group by channel", [a])).rows.map(
      (x) => [x.channel, x.n],
    ),
  );
  assert.ok(counts.ifood >= 2);
  assert.equal(by.ifood.orders, counts.ifood);
  assert.equal(by["99food"].orders, 1);
  assert.equal(by.ifood.channel, "ifood");
  assert.equal(by["99food"].channel, "99food");
  assert.equal(by.direto.channel, undefined); // own rows keep their shape
  assert.equal(by.direto.orders, counts.propria);
  assert.equal(by.instagram, undefined);
});

await ok("auto accept at six minutes enqueues confirm", async () => {
  await root();
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const due = await createPlatform(platformOrder({ createdAt: minutesAgo(6) }));
  const early = await createPlatform(platformOrder({ createdAt: minutesAgo(5) }));
  const raced = await createPlatform(platformOrder({ createdAt: minutesAgo(8) }));
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  const accept = async (id) => (await db.query("select platform_auto_accept($1) r", [id])).rows[0].r;
  assert.equal(await accept(due.id), true);
  const o = await orderRow(due.id);
  assert.equal(o.status, "recebido");
  assert.equal(o.auto_accepted, true);
  const events = (await db.query("select status,reason,actor_kind,actor_id from order_status_events where order_id=$1 order by created_at,status", [due.id])).rows;
  assert.deepEqual(events.at(-1), { status: "recebido", reason: "Aceito automaticamente", actor_kind: "plataforma", actor_id: null });
  assert.deepEqual(await outbox(due.id), ["confirm"]);
  // Second call (or a board accept first) is a no-op: no duplicate event or outbox row.
  assert.equal(await accept(due.id), false);
  assert.deepEqual(await outbox(due.id), ["confirm"]);
  // Not yet due.
  assert.equal(await accept(early.id), false);
  assert.equal((await orderRow(early.id)).status, "aguardando_aceite");
  // Board accepted it after the due list was read.
  await setStatus(raced.id, "recebido");
  assert.equal(await accept(raced.id), false);
  assert.equal((await orderRow(raced.id)).auto_accepted, false);
  // Own orders are never auto-accepted here.
  const own = await insertOrder({ guestId: await guest() });
  await setStatus(own, "aguardando_aceite", ", created_at=now()-interval '20 minutes'");
  assert.equal(await accept(own), false);
  assert.equal(await accept("00000000-0000-4000-8000-000000000000"), false);
  await login(ownerA);
  await rejects(() => db.query("select platform_auto_accept($1)", [due.id]), "permission denied");
  await root();
});

await ok("outbox backoff caps without overflow and gives up after 20 attempts", async () => {
  await root();
  const r = await createPlatform(platformOrder());
  const row = (await db.query("select id from marketplace_outbox where order_id=$1", [r.id])).rows[0];
  await db.query("update marketplace_outbox set next_attempt_at=now(),attempts=5000 where id=$1", [row.id]);
  // No overflow: a huge attempt count still waits 60 minutes.
  const claimed = (await db.query("select * from marketplace_claim_outbox(1000)")).rows.find((x) => x.id === row.id);
  assert.equal(claimed.attempts, 5001);
  await db.query("update marketplace_outbox set next_attempt_at=now(),attempts=18 where id=$1", [row.id]);
  await db.query("select * from marketplace_claim_outbox(1000)"); // attempt 19
  await db.query("select marketplace_outbox_done($1,'HTTP 503')", [row.id]);
  let out = (await db.query("select next_attempt_at<now()+interval '2 hours' soon from marketplace_outbox where id=$1", [row.id])).rows[0];
  assert.equal(out.soon, true);
  await db.query("update marketplace_outbox set next_attempt_at=now() where id=$1", [row.id]);
  await db.query("select * from marketplace_claim_outbox(1000)"); // attempt 20
  await db.query("select marketplace_outbox_done($1,'HTTP 503')", [row.id]);
  out = (await db.query("select done_at,last_error,attempts,next_attempt_at='infinity'::timestamptz dead from marketplace_outbox where id=$1", [row.id])).rows[0];
  assert.equal(out.attempts, 20);
  assert.equal(out.dead, true);
  assert.equal(out.done_at, null);
  assert.equal(out.last_error, "HTTP 503");
  assert.equal((await orderRow(r.id)).sync_error, "HTTP 503");
  assert.ok(!(await db.query("select * from marketplace_claim_outbox(1000)")).rows.some((x) => x.id === row.id));
  await db.query("select marketplace_outbox_done($1,null)", [row.id]);
});

await ok("platform cancel or conclusion closes the order's open outbox rows", async () => {
  await root();
  for (const kind of ["cancelled", "concluded"]) {
    const order = platformOrder();
    const r = await createPlatform(order); // auto-accept on: confirm queued
    const row = (await db.query("select id from marketplace_outbox where order_id=$1", [r.id])).rows[0];
    await db.query("select * from marketplace_claim_outbox(1000)");
    await db.query("select marketplace_outbox_done($1,'Falha')", [row.id]);
    assert.equal((await orderRow(r.id)).sync_error, "Falha");
    await platformEvent(order.externalId, kind);
    const o = await orderRow(r.id);
    assert.equal(o.sync_error, null, kind);
    const left = (await db.query("select count(*)::int n from marketplace_outbox where order_id=$1 and done_at is null", [r.id])).rows[0].n;
    assert.equal(left, 0, kind);
  }
  // A progress event leaves the queue alone.
  const order = platformOrder();
  const r = await createPlatform(order);
  await platformEvent(order.externalId, "preparing");
  assert.equal((await db.query("select count(*)::int n from marketplace_outbox where order_id=$1 and done_at is null", [r.id])).rows[0].n, 1);
});

await ok("rejected outbox sends give up after 3 attempts, unavailable after 20", async () => {
  await root();
  const r = await createPlatform(platformOrder());
  const row = (await db.query("select id from marketplace_outbox where order_id=$1", [r.id])).rows[0];
  const dead = async () =>
    (await db.query("select next_attempt_at='infinity'::timestamptz d from marketplace_outbox where id=$1", [row.id])).rows[0].d;
  const attempt = async (rejected) => {
    await db.query("update marketplace_outbox set next_attempt_at=now() where id=$1", [row.id]);
    await db.query("select * from marketplace_claim_outbox(1000)");
    await db.query("select marketplace_outbox_done($1,'Pedido já cancelado',$2)", [row.id, rejected]);
  };
  await attempt(true);
  await attempt(true);
  assert.equal(await dead(), false);
  await attempt(false); // attempt 3 unavailable: keeps retrying
  assert.equal(await dead(), false);
  await attempt(true); // attempt 4 rejected: gives up
  assert.equal(await dead(), true);
  assert.equal((await orderRow(r.id)).sync_error, "Pedido já cancelado");
  assert.equal((await db.query("select done_at from marketplace_outbox where id=$1", [row.id])).rows[0].done_at, null);
  // Exactly 3 rejected attempts give up.
  const r2 = await createPlatform(platformOrder());
  const row2 = (await db.query("select id from marketplace_outbox where order_id=$1", [r2.id])).rows[0];
  await db.query("update marketplace_outbox set attempts=2,next_attempt_at=now() where id=$1", [row2.id]);
  await db.query("select * from marketplace_claim_outbox(1000)");
  await db.query("select marketplace_outbox_done($1,'x',true)", [row2.id]);
  assert.equal((await db.query("select next_attempt_at='infinity'::timestamptz d from marketplace_outbox where id=$1", [row2.id])).rows[0].d, true);
  await db.query("select marketplace_outbox_done($1,null)", [row.id]);
  await db.query("select marketplace_outbox_done($1,null)", [row2.id]);
});

// --- Task 7: board-side close, retry_sync, per-order claim, failed imports ---
const openRows = async (id) =>
  (await db.query("select id,attempts,next_attempt_at<=now() due,next_attempt_at='infinity'::timestamptz dead,last_error from marketplace_outbox where order_id=$1 and done_at is null order by created_at", [id])).rows;
async function failRow(rowId, error = "Falha", rejected = false) {
  await root();
  await db.query("update marketplace_outbox set next_attempt_at=now() where id=$1", [rowId]);
  await db.query("select * from marketplace_claim_outbox(1000,(select order_id from marketplace_outbox where id=$1))", [rowId]);
  await db.query("select marketplace_outbox_done($1,$2,$3)", [rowId, error, rejected]);
}

await ok("board cancel or refuse of a platform order closes its outbox and clears sync_error", async () => {
  const r = await createPlatform(platformOrder());
  const other = await createPlatform(platformOrder());
  const [row] = await openRows(r.id);
  await failRow(row.id, "Plataforma fora do ar");
  const [otherRow] = await openRows(other.id);
  await failRow(otherRow.id, "Outro erro");
  assert.equal((await orderRow(r.id)).sync_error, "Plataforma fora do ar");
  // apply_order_transition itself (service role) still closes the queue; end users are refused below.
  await root();
  await db.query("select apply_order_transition($1,$2,'recebido','cancelado','Cliente desistiu',null,null,null)", [a, r.id]);
  assert.deepEqual(await openRows(r.id), []);
  assert.equal((await orderRow(r.id)).sync_error, null);
  // Other orders keep their queue.
  assert.equal((await openRows(other.id)).length, 1);
  assert.equal((await orderRow(other.id)).sync_error, "Outro erro");

  // Refusing a waiting order closes given-up rows too.
  const w = await createPlatform(platformOrder());
  await setStatus(w.id, "aguardando_aceite", ",sync_error='Recusado pela plataforma'");
  await db.query("update marketplace_outbox set next_attempt_at='infinity',last_error='Recusado pela plataforma' where order_id=$1", [w.id]);
  await db.query("select apply_order_transition($1,$2,'aguardando_aceite','recusado','Sem entregador',null,null,null)", [a, w.id]);
  assert.deepEqual(await openRows(w.id), []);
  assert.equal((await orderRow(w.id)).sync_error, null);
  assert.equal((await orderRow(w.id)).status, "recusado");

  // Own orders: cancel unchanged, sync_error untouched.
  const own = await insertOrder({ guestId: await guest() });
  await setStatus(own, "recebido", ",sync_error=null");
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','cancelado','Cliente desistiu')", [a, own]);
  await root();
  const ownRow = await orderRow(own);
  assert.equal(ownRow.status, "cancelado");
  assert.equal(ownRow.cancellation_reason, "Cliente desistiu");
  assert.equal(ownRow.sync_error, null);
  await db.query("select marketplace_outbox_done($1,null)", [otherRow.id]);
});

await ok("retry helper makes one order's failed and given-up rows due with fresh attempts", async () => {
  const r = await createPlatform(platformOrder());
  const other = await createPlatform(platformOrder());
  const [row] = await openRows(r.id);
  for (let i = 0; i < 3; i++) await failRow(row.id, "Recusado", true);
  assert.equal((await openRows(r.id))[0].dead, true);
  const [otherRow] = await openRows(other.id);
  await failRow(otherRow.id, "Outro");
  // A row already sent stays sent.
  await db.query("insert into marketplace_outbox(restaurant_id,order_id,channel,action,done_at) values($1,$2,'ifood','start_preparation',now())", [a, r.id]);
  await root();
  assert.equal((await db.query("select marketplace_retry_outbox($1,$2) n", [b, r.id])).rows[0].n, 0); // other restaurant
  assert.equal((await db.query("select marketplace_retry_outbox($1,$2) n", [a, r.id])).rows[0].n, 1);
  const [after] = await openRows(r.id);
  assert.equal(after.attempts, 0);
  assert.equal(after.due, true);
  assert.equal(after.dead, false);
  assert.equal(after.last_error, "Recusado"); // still shown until it is really sent
  assert.equal((await db.query("select count(*)::int n from marketplace_outbox where order_id=$1 and done_at is not null", [r.id])).rows[0].n, 1);
  const untouched = (await openRows(other.id))[0];
  assert.equal(untouched.attempts, 1);
  assert.equal(untouched.due, false);
  // The claim can be limited to that order.
  await db.query("update marketplace_outbox set next_attempt_at=now() where id=$1", [otherRow.id]);
  const claimed = (await db.query("select * from marketplace_claim_outbox(1000,$1)", [r.id])).rows;
  assert.deepEqual(claimed.map((x) => x.id), [row.id]);
  assert.equal((await openRows(other.id))[0].due, true);
  await login(ownerA);
  await rejects(() => db.query("select marketplace_retry_outbox($1,$2)", [a, r.id]), "permission denied");
  await root();
  await db.query("select marketplace_outbox_done($1,null)", [row.id]);
  await db.query("select marketplace_outbox_done($1,null)", [otherRow.id]);
});

await ok("marketplace_status counts placed events that could not be imported", async () => {
  await root();
  const failed = async () =>
    (await db.query("select marketplace_status($1) r", [a])).rows[0].r.find((s) => s.channel === "ifood").failed_orders;
  // marketplace_status checks membership, so read it as the owner.
  const asOwner = async () => {
    await login(ownerA);
    const n = await failed();
    await root();
    return n;
  };
  const before = await asOwner();
  await db.query(
    `insert into marketplace_events(channel,external_event_id,external_store_id,restaurant_id,kind,payload,processed_at,error)
     values('ifood','fail-1','st-1',$1,'placed','{"externalOrderId":"gone-1"}',now(),'Pedido inválido'),
           ('ifood','fail-old','st-1',$1,'placed','{"externalOrderId":"gone-2"}',now(),'Pedido inválido')`,
    [a],
  );
  await db.query("update marketplace_events set received_at=now()-interval '2 days' where external_event_id='fail-old'");
  assert.equal(await asOwner(), before + 1);
  // Imported later (e.g. by hand or a retry): no longer counted.
  await createPlatform(platformOrder({ externalId: "gone-1" }));
  assert.equal(await asOwner(), before);
});

await ok("members cannot cancel or refuse platform orders; the platform path can; own orders unchanged", async () => {
  const r = await createPlatform(platformOrder());
  const w = await createPlatform(platformOrder());
  await setStatus(w.id, "aguardando_aceite");
  await login(ownerA);
  await rejects(() => db.query("select advance_order($1,$2,'recebido','cancelado','Cliente desistiu')", [a, r.id]), "PLATFORM_ORDER_ACTION");
  await rejects(() => db.query("select advance_order($1,$2,'aguardando_aceite','recusado','Sem entregador')", [a, w.id]), "PLATFORM_ORDER_ACTION");
  // Other transitions of platform orders still work for members.
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, r.id]);
  await root();
  assert.equal((await orderRow(r.id)).status, "em_preparo");
  assert.equal((await orderRow(w.id)).status, "aguardando_aceite");
  // Service path (after the platform accepted): cancels from any open state and closes the queue.
  const res = await platformEvent((await orderRow(r.id)).external_id, "cancelled", "Falta de item");
  assert.equal(res.applied, true);
  const row = await orderRow(r.id);
  assert.equal(row.status, "cancelado");
  assert.equal(row.cancellation_reason, "Falta de item");
  assert.deepEqual(await openRows(r.id), []);
  assert.equal((await platformEvent((await orderRow(w.id)).external_id, "cancelled", "Sem entregador")).applied, true);
  assert.equal((await orderRow(w.id)).status, "cancelado");
  // Repeating it (e.g. the platform's own event arriving later) is a no-op.
  assert.equal((await platformEvent(row.external_id, "cancelled", "x")).applied, false);
  // Own orders: members still cancel and refuse.
  const own = await insertOrder({ guestId: await guest() });
  const ownWait = await insertOrder({ guestId: await guest() });
  await setStatus(ownWait, "aguardando_aceite");
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','cancelado','Cliente desistiu')", [a, own]);
  await db.query("select advance_order($1,$2,'aguardando_aceite','recusado','Sem estoque')", [a, ownWait]);
  await root();
  assert.equal((await orderRow(own)).status, "cancelado");
  assert.equal((await orderRow(ownWait)).status, "recusado");
});

await ok("claim_reconcile returns false without locking when nothing is due", async () => {
  await root();
  const c = "19000000-0000-4000-8000-0000000000b9";
  await db.query("insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa O','mkt-z',true,'America/Sao_Paulo')", [c]);
  const claim = async () => (await db.query("select marketplace_claim_reconcile($1) r", [c])).rows[0].r;
  assert.equal(await claim(), false); // no links
  await db.query("insert into marketplace_links(restaurant_id,channel,external_store_id,last_reconciled_at) values($1,'ifood','st-c',now()-interval '1 minute')", [c]);
  // Reconciled a minute ago: not due. (PGlite has one connection, so lock waits cannot be observed;
  // the source check at the end asserts the pre-check runs before any FOR UPDATE.)
  assert.equal(await claim(), false);
  await db.query("update marketplace_links set last_reconciled_at=now()-interval '6 minutes' where restaurant_id=$1", [c]);
  assert.equal(await claim(), true);
  assert.equal(await claim(), false); // lease taken
  await db.query("update marketplace_links set status='desvinculado' where restaurant_id=$1", [c]);
  assert.equal(await claim(), false);
  const src = (await db.query("select prosrc from pg_proc where proname='marketplace_claim_reconcile'")).rows[0].prosrc;
  assert.ok(src.indexOf("not exists") >= 0 && src.indexOf("not exists") < src.indexOf("for update"), "pre-check before any lock");
});

// --- Final review fixes ---
await ok("only the order type is kept from the platform payload", async () => {
  const withRaw = await createPlatform(
    platformOrder({ originalType: "INDOOR", raw: { id: "x", customer: { name: "Maria", documentNumber: "123" }, delivery: { deliveryAddress: { streetName: "Rua" } } } }),
  );
  assert.deepEqual((await orderRow(withRaw.id)).external_payload, { orderType: "INDOOR" });
  const noType = await createPlatform(platformOrder({ originalType: "" }));
  assert.equal((await orderRow(noType.id)).external_payload, null);
  const src = (await db.query("select prosrc from pg_proc where proname='create_platform_order'")).rows[0].prosrc;
  assert.ok(!src.includes("'raw'"), "the raw payload is never stored");
});

await ok("store comes from the event or, without one, from the order; a mismatch is refused", async () => {
  const fromOrder = await createPlatform(platformOrder(), "ifood", "");
  assert.equal(fromOrder.created, true);
  assert.equal((await orderRow(fromOrder.id)).external_store_id, "st-1");
  const nullStore = await createPlatform(platformOrder(), "ifood", null);
  assert.equal(nullStore.created, true);
  await rejects(() => createPlatform(platformOrder({ storeId: "st-1" }), "ifood", oddFixture.storeId), "INVALID_INPUT");
  // Event store only (order without storeId) still works.
  const eventOnly = await createPlatform(platformOrder({ storeId: "" }), "ifood", "st-1");
  assert.equal(eventOnly.created, true);
  await rejects(() => createPlatform(platformOrder({ storeId: "" }), "ifood", ""), "STORE_NOT_LINKED");
});

// The cancelled event of an order (events of one test often share created_at).
const cancelEvent = async (id) =>
  (await db.query("select status,actor_kind,actor_id,reason from order_status_events where order_id=$1 and status='cancelado'", [id])).rows;

await ok("a restaurant cancel waits for the platform, keeps the staff actor and reason", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  const pending = await platformEvent(order.externalId, "merchant_cancel_requested", "Falta de item");
  assert.deepEqual(pending, { id: r.id, applied: true, status: "recebido" });
  // p_actor goes through the 6-argument form.
  await root();
  await db.query("select apply_platform_event('ifood',$1,'merchant_cancel_requested','Falta de item','{}',$2)", [order.externalId, ownerA]);
  let o = await orderRow(r.id);
  assert.equal(o.status, "recebido");
  assert.equal(o.cancel_request.kind, "merchant");
  assert.equal(o.cancel_request.reason, "Falta de item");
  assert.equal(o.cancel_request.actor_id, ownerA);
  assert.ok(o.cancel_request.requested_at);
  // CAR echoing our own request does not turn it into a customer request.
  assert.equal((await platformEvent(order.externalId, "cancel_requested", "eco")).applied, false);
  assert.equal((await orderRow(r.id)).cancel_request.kind, "merchant");
  // The platform's CAN applies it with the staff reason and actor.
  const done = await platformEvent(order.externalId, "cancelled");
  assert.deepEqual(done, { id: r.id, applied: true, status: "cancelado" });
  o = await orderRow(r.id);
  assert.equal(o.cancellation_reason, "Falta de item");
  assert.equal(o.cancel_request, null);
  assert.deepEqual(await cancelEvent(r.id), [{ status: "cancelado", actor_kind: "equipe", actor_id: ownerA, reason: "Falta de item" }]);
  // A platform-initiated cancel has no actor.
  const other = platformOrder();
  const r2 = await createPlatform(other);
  await platformEvent(other.externalId, "cancelled", "Cliente desistiu");
  assert.deepEqual(await cancelEvent(r2.id), [{ status: "cancelado", actor_kind: "plataforma", actor_id: null, reason: "Cliente desistiu" }]);
  // Answering a customer request (staff accept) records the actor through p_actor.
  const third = platformOrder();
  const r3 = await createPlatform(third);
  await root();
  await db.query("select apply_platform_event('ifood',$1,'cancelled','Pedido do cliente','{}',$2)", [third.externalId, ownerA]);
  assert.deepEqual(await cancelEvent(r3.id), [{ status: "cancelado", actor_kind: "equipe", actor_id: ownerA, reason: "Pedido do cliente" }]);
});

await ok("a refused restaurant cancel clears the pending marker and flags the refusal", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  await platformEvent(order.externalId, "merchant_cancel_requested", "Sem entregador");
  const refused = await platformEvent(order.externalId, "cancel_request_closed", "Pedido já saiu");
  assert.deepEqual(refused, { id: r.id, applied: true, status: "recebido" });
  const o = await orderRow(r.id);
  assert.equal(o.status, "recebido");
  assert.equal(o.cancel_request.kind, "merchant_refused");
  assert.equal(o.cancel_request.reason, "Sem entregador");
  assert.equal(o.cancel_request.platform_reason, "Pedido já saiu");
  // A second CARF is a no-op; a later customer request replaces the notice.
  assert.equal((await platformEvent(order.externalId, "cancel_request_closed")).applied, false);
  assert.equal((await platformEvent(order.externalId, "cancel_requested", "Cliente desistiu")).applied, true);
  assert.deepEqual((await orderRow(r.id)).cancel_request, { reason: "Cliente desistiu", expires_at: null });
  // Customer request flow unchanged: CARF closes it.
  assert.equal((await platformEvent(order.externalId, "cancel_request_closed")).applied, true);
  assert.equal((await orderRow(r.id)).cancel_request, null);
});

await ok("a pending refusal is never auto-accepted and a stale request stays pending", async () => {
  await db.query("update restaurants set auto_accept_orders=false where id=$1", [a]);
  const waiting = platformOrder({ createdAt: minutesAgo(7) });
  const w = await createPlatform(waiting);
  await db.query("update restaurants set auto_accept_orders=true where id=$1", [a]);
  await platformEvent(waiting.externalId, "merchant_cancel_requested", "Sem estoque");
  const due = (await db.query("select * from marketplace_due_auto_accept(1000) id")).rows.map((x) => x.id);
  assert.ok(!due.includes(w.id));
  assert.equal((await db.query("select platform_auto_accept($1) r", [w.id])).rows[0].r, false);
  assert.equal((await orderRow(w.id)).status, "aguardando_aceite");
  // Restaurant-scoped due list.
  await db.query("update orders set cancel_request=null where id=$1", [w.id]);
  assert.ok((await db.query("select * from marketplace_due_auto_accept(1000,$1) id", [a])).rows.some((x) => x.id === w.id));
  assert.ok(!(await db.query("select * from marketplace_due_auto_accept(1000,$1) id", [b])).rows.some((x) => x.id === w.id));
  await platformEvent(waiting.externalId, "merchant_cancel_requested", "Sem estoque");

  // A stale request stays pending: nothing in SQL cancels without the platform.
  await db.query("update orders set cancel_request=jsonb_set(cancel_request,'{requested_at}',to_jsonb(now()-interval '40 minutes')) where id=$1", [w.id]);
  const src = (await db.query("select string_agg(prosrc,' ') s from pg_proc where proname like 'marketplace%' or proname='apply_platform_event'")).rows[0].s;
  assert.ok(!src.includes("resolve_stale"), "no local auto-cancel");
  assert.equal((await db.query("select count(*)::int n from pg_proc where proname='marketplace_resolve_stale_cancels'")).rows[0].n, 0);
  const o = await orderRow(w.id);
  assert.equal(o.status, "aguardando_aceite");
  assert.equal(o.cancel_request.kind, "merchant");
});

await ok("stale request: 'Foi cancelado' cancels with the staff actor; 'Seguir com o pedido' clears it with an audit row", async () => {
  await root();
  const gone = platformOrder();
  const g = await createPlatform(gone);
  await db.query("select apply_platform_event('ifood',$1,'merchant_cancel_requested','Loja fechando','{}',$2)", [gone.externalId, ownerA]);
  await db.query("update orders set cancel_request=jsonb_set(cancel_request,'{requested_at}',to_jsonb(now()-interval '20 minutes')) where id=$1", [g.id]);
  // "Foi cancelado" = the route's service-role call with the staff member as actor.
  await db.query("select apply_platform_event('ifood',$1,'cancelled','Loja fechando','{}',$2)", [gone.externalId, ownerA]);
  assert.equal((await orderRow(g.id)).status, "cancelado");
  assert.deepEqual(await cancelEvent(g.id), [{ status: "cancelado", actor_kind: "equipe", actor_id: ownerA, reason: "Loja fechando" }]);

  const keep = platformOrder();
  const k = await createPlatform(keep);
  await platformEvent(keep.externalId, "merchant_cancel_requested", "Sem entregador");
  // Other restaurant's owner: refused; own orders and orders without a request: refused.
  await login(ownerB);
  await rejects(() => db.query("select marketplace_keep_order($1,$2)", [b, k.id]), "NOT_FOUND");
  await rejects(() => db.query("select marketplace_keep_order($1,$2)", [a, k.id]), "FORBIDDEN");
  await root();
  const own = await insertOrder({ guestId: await guest() });
  const plain = await createPlatform(platformOrder());
  await login(ownerA);
  await rejects(() => db.query("select marketplace_keep_order($1,$2)", [a, own]), "NOT_FOUND");
  await rejects(() => db.query("select marketplace_keep_order($1,$2)", [a, plain.id]), "STALE_ORDER");
  const res = (await db.query("select marketplace_keep_order($1,$2) r", [a, k.id])).rows[0].r;
  assert.deepEqual(res, { id: k.id, status: "recebido", cleared: "merchant" });
  await root();
  const after = await orderRow(k.id);
  assert.equal(after.status, "recebido");
  assert.equal(after.cancel_request, null);
  const audit = (await db.query("select status,actor_kind,actor_id,reason from order_status_events where order_id=$1 and reason like 'Cancelamento sem resposta%'", [k.id])).rows;
  assert.deepEqual(audit, [{ status: "recebido", actor_kind: "equipe", actor_id: ownerA, reason: "Cancelamento sem resposta da plataforma: pedido segue" }]);
  // The refusal notice is dismissed the same way, without an audit row.
  await platformEvent(keep.externalId, "merchant_cancel_requested", "De novo");
  await platformEvent(keep.externalId, "cancel_request_closed", "Não");
  await login(ownerA);
  assert.equal((await db.query("select marketplace_keep_order($1,$2) r", [a, k.id])).rows[0].r.cleared, "merchant_refused");
  await anon();
  await rejects(() => db.query("select marketplace_keep_order($1,$2)", [a, k.id]), "permission denied");
  await root();
  assert.equal((await orderRow(k.id)).cancel_request, null);
  assert.equal((await db.query("select count(*)::int n from order_status_events where order_id=$1 and reason like 'Cancelamento sem resposta%'", [k.id])).rows[0].n, 1);
});

await ok("a refusal that arrives before our request is recorded, and the request then ends refused", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  // CARF by webhook first (no request recorded yet).
  assert.equal((await platformEvent(order.externalId, "cancel_request_closed", "Pedido em rota")).applied, false); // hidden
  let o = await orderRow(r.id);
  assert.equal(o.cancel_request.kind, "merchant_refused");
  assert.equal(o.cancel_request.early, true);
  // Then the board route records the request: it ends refused, not pending.
  const res = await platformEvent(order.externalId, "merchant_cancel_requested", "Falta de item");
  assert.deepEqual(res, { id: r.id, applied: false, status: "recebido", refused: true });
  o = await orderRow(r.id);
  assert.equal(o.cancel_request.kind, "merchant_refused");
  assert.equal(o.cancel_request.early, false);
  assert.equal(o.cancel_request.reason, "Falta de item");
  assert.equal(o.cancel_request.platform_reason, "Pedido em rota");
  // A retry after that refusal goes pending as usual.
  await platformEvent(order.externalId, "merchant_cancel_requested", "Falta de item");
  assert.equal((await orderRow(r.id)).cancel_request.kind, "merchant");
  // An early refusal older than 5 minutes does not swallow a new request.
  const other = platformOrder();
  const r2 = await createPlatform(other);
  await platformEvent(other.externalId, "cancel_request_closed");
  await db.query("update orders set cancel_request=jsonb_set(cancel_request,'{at}',to_jsonb(now()-interval '6 minutes')) where id=$1", [r2.id]);
  await platformEvent(other.externalId, "merchant_cancel_requested", "Outro motivo");
  assert.equal((await orderRow(r2.id)).cancel_request.kind, "merchant");
});

await ok("outbox has an index for the per-order claim check", async () => {
  const idx = (await db.query("select indexdef from pg_indexes where indexname='marketplace_outbox_order'")).rows[0].indexdef;
  assert.match(idx, /\(order_id, created_at\)/);
});

await ok("outbox rows of one order go out in order; given-up rows do not hold them back", async () => {
  await root();
  const r = await createPlatform(platformOrder()); // confirm queued
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, r.id]);
  await root();
  await db.query("update marketplace_outbox set created_at=now()-interval '1 minute' where order_id=$1 and action='confirm'", [r.id]);
  const claim = async (...args) => (await db.query(`select * from marketplace_claim_outbox(${args.map((_, i) => "$" + (i + 1)).join(",")})`, args)).rows;
  let got = await claim(1000, r.id);
  assert.deepEqual(got.map((x) => x.action), ["confirm"]);
  // confirm failed and is waiting to retry: start_preparation still waits.
  await db.query("select marketplace_outbox_done($1,'HTTP 503')", [got[0].id]);
  await db.query("update marketplace_outbox set next_attempt_at=now() where order_id=$1 and action='start_preparation'", [r.id]);
  assert.deepEqual(await claim(1000, r.id), []);
  // confirm sent: start_preparation goes.
  await db.query("update marketplace_outbox set next_attempt_at=now() where order_id=$1 and action='confirm'", [r.id]);
  got = await claim(1000, r.id);
  assert.deepEqual(got.map((x) => x.action), ["confirm"]);
  await db.query("select marketplace_outbox_done($1,null)", [got[0].id]);
  got = await claim(1000, r.id);
  assert.deepEqual(got.map((x) => x.action), ["start_preparation"]);
  await db.query("select marketplace_outbox_done($1,null)", [got[0].id]);
  // A given-up row does not freeze later actions.
  await login(ownerA);
  await db.query("select advance_order($1,$2,'em_preparo','pronto')", [a, r.id]);
  await root();
  const r2 = await createPlatform(platformOrder());
  await db.query("update marketplace_outbox set next_attempt_at='infinity',created_at=now()-interval '1 minute' where order_id=$1", [r2.id]);
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, r2.id]);
  await root();
  assert.deepEqual((await claim(1000, r2.id)).map((x) => x.action), ["start_preparation"]);
  // Restaurant-scoped claim only returns that restaurant's rows.
  const rb = await createPlatform({ ...oddFixture, externalId: "odd-claim" });
  const mine = await claim(1000, null, b);
  assert.ok(mine.length >= 1 && mine.every((x) => x.restaurant_id === b));
  assert.ok(mine.some((x) => x.order_id === rb.id));
  await db.query("update marketplace_outbox set done_at=now() where order_id = any($1)", [[r.id, r2.id, rb.id]]);
});

await ok("outbox_done locks the order before its outbox row", async () => {
  const src = (await db.query("select prosrc from pg_proc where proname='marketplace_outbox_done'")).rows[0].prosrc;
  const lock = src.indexOf("from orders where id=v_order");
  assert.ok(lock > 0 && lock < src.indexOf("update marketplace_outbox"), "order lock first");
  await db.query("select marketplace_outbox_done('00000000-0000-4000-8000-000000000000',null)"); // unknown id: no-op
});

await ok("erasing a customer clears their platform orders' payload and item details", async () => {
  await root();
  const phone = "11977776666";
  const contact = (
    await db.query("insert into contacts(restaurant_id,name,phone) values($1,'Rita',$2) returning id", [a, phone])
  ).rows[0].id;
  const p = await createPlatform(
    platformOrder({
      customer: { name: "Rita", phone },
      items: [{ name: "Pizza", externalCode: null, quantity: 1, unitPriceCents: 4500, details: "Sem cebola; tocar campainha da Rita" }],
      info: { document: "12345678909", deliveryNotes: "Casa da Rita, portão azul" },
    }),
  );
  assert.equal((await orderRow(p.id)).external_info.document, "12345678909");
  const other = await createPlatform(platformOrder({ customer: { name: "Outra", phone: "11911112222" } }));
  await setStatus(p.id, "entregue");
  await login(ownerA);
  const res = (await db.query("select crm_erase_customer($1,$2) r", [a, contact])).rows[0].r;
  await root();
  assert.ok(res.orders_affected >= 1);
  const o = await orderRow(p.id);
  assert.equal(o.customer_name, "Cliente removido");
  assert.equal(o.customer_phone, "");
  assert.equal(o.external_payload, null);
  assert.equal(o.external_info, null);
  assert.deepEqual((await db.query("select details from order_items where order_id=$1", [p.id])).rows, [{ details: "" }]);
  assert.equal(Number((await db.query("select count(*) from order_addresses where order_id=$1", [p.id])).rows[0].count), 0);
  // Another customer's platform order is untouched.
  assert.deepEqual((await orderRow(other.id)).external_payload, { orderType: "DELIVERY" });
  assert.deepEqual((await db.query("select details from order_items where order_id=$1", [other.id])).rows, [{ details: "Sem cebola" }]);
});

// --- 026: iFood homologation ---
await ok("external_info keeps the platform display data (nulls stripped); none stays null", async () => {
  const info = {
    paymentDetail: "Crédito VISA",
    cashDueCents: null,
    document: "12345678909",
    pickupCode: "4321",
    deliveryNotes: "Deixar na portaria",
    notes: null,
    benefits: [{ label: "Desconto no pedido", valueCents: 500, sponsors: [{ name: "iFood", valueCents: 300 }, { name: "Loja", valueCents: 200 }] }],
  };
  const r = await createPlatform(platformOrder({ info }));
  const o = await orderRow(r.id);
  assert.deepEqual(o.external_info, {
    paymentDetail: "Crédito VISA",
    document: "12345678909",
    pickupCode: "4321",
    deliveryNotes: "Deixar na portaria",
    benefits: info.benefits,
  });
  assert.equal(o.delivery_code_required, false);
  const plain = await createPlatform(platformOrder());
  assert.equal((await orderRow(plain.id)).external_info, null);
  const odd = await createPlatform(platformOrder({ info: "x" }));
  assert.equal((await orderRow(odd.id)).external_info, null);
  await rejects(() => db.query("update orders set external_info='[1]' where id=$1", [r.id]), "orders_external_info_object");
});

await ok("delivery code request flags the order; unknown order is NOT_FOUND; service_role only", async () => {
  const order = platformOrder();
  const r = await createPlatform(order);
  await root();
  const res = (await db.query("select marketplace_delivery_code_requested('ifood',$1) r", [order.externalId])).rows[0].r;
  assert.deepEqual(res, { id: r.id, applied: true, status: "recebido" });
  assert.equal((await orderRow(r.id)).delivery_code_required, true);
  // Repeated event: same answer.
  assert.equal((await db.query("select marketplace_delivery_code_requested('ifood',$1) r", [order.externalId])).rows[0].r.applied, true);
  await rejects(() => db.query("select marketplace_delivery_code_requested('ifood','nope')"), "NOT_FOUND");
  await rejects(() => db.query("select marketplace_delivery_code_requested('99food',$1)", [order.externalId]), "NOT_FOUND");
  await rejects(() => db.query("select marketplace_delivery_code_requested('outro','x')"), "INVALID_INPUT");
  await rejects(() => db.query("select marketplace_delivery_code_requested('ifood','  ')"), "INVALID_INPUT");
  await login(ownerA);
  await rejects(() => db.query("select marketplace_delivery_code_requested('ifood',$1)", [order.externalId]), "permission denied");
  await root();
});

await ok("courier app sees the delivery code flag, notes and cash due; target checks the courier's run", async () => {
  await root();
  const courier = (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Zé',500) returning id", [a])).rows[0].id;
  const other = (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Lia',500) returning id", [a])).rows[0].id;
  await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,$3,'web')", [courier, a, "h-ze"]);
  await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,$3,'web')", [other, a, "h-lia"]);
  const coded = platformOrder({
    payment: { method: "dinheiro", changeForCents: 10000 },
    info: { paymentDetail: "Dinheiro", cashDueCents: 4500, deliveryNotes: "Portão azul", document: "12345678909" },
  });
  const c = await createPlatform(coded);
  await db.query("select marketplace_delivery_code_requested('ifood',$1)", [coded.externalId]);
  const theirs = await createPlatform(platformOrder({ externalLogistics: true }));
  await db.query("update orders set delivery_code_required=true where id=$1", [theirs.id]);
  const own = await insertOrder({ guestId: await guest() });
  const run = (await db.query("insert into delivery_runs(restaurant_id,courier_id) values($1,$2) returning id", [a, courier])).rows[0].id;
  await db.query("update orders set status='pronto',run_id=$2,courier_fee_cents=500 where id=any($1)", [[c.id, theirs.id, own], run]);

  const me = (await db.query("select courier_me('h-ze') r")).rows[0].r;
  const byId = Object.fromEntries(me.run.orders.map((o) => [o.id, o]));
  assert.equal(byId[c.id].delivery_code_required, true);
  assert.equal(byId[c.id].delivery_notes, "Portão azul");
  assert.equal(byId[c.id].cash_due_cents, 4500);
  assert.equal("document" in byId[c.id], false);
  assert.equal(JSON.stringify(me).includes("12345678909"), false);
  // Platform courier and own orders never ask for the code.
  assert.equal(byId[theirs.id].delivery_code_required, false);
  assert.equal(byId[own].delivery_code_required, false);
  assert.equal(byId[own].delivery_notes, null);
  assert.equal(byId[own].cash_due_cents, null);

  // Not out yet: stale screen.
  await rejects(() => db.query("select courier_delivery_code_target('h-ze',$1)", [c.id]), "RUN_NOT_ACTIVE");
  await db.query("select courier_start_run('h-ze',$1)", [run]);
  assert.equal((await orderRow(c.id)).status, "saiu_para_entrega");
  const target = (await db.query("select courier_delivery_code_target('h-ze',$1) r", [c.id])).rows[0].r;
  assert.deepEqual(target, { channel: "ifood", external_id: coded.externalId, restaurant_id: a, required: true });
  assert.equal((await db.query("select courier_delivery_code_target('h-ze',$1) r", [own])).rows[0].r.required, false);
  // Another courier's order, or a bad token.
  await rejects(() => db.query("select courier_delivery_code_target('h-lia',$1)", [c.id]), "RUN_NOT_ACTIVE");
  await rejects(() => db.query("select courier_delivery_code_target('nope',$1)", [c.id]), "COURIER_TOKEN_INVALID");
  await login(ownerA);
  await rejects(() => db.query("select courier_delivery_code_target('h-ze',$1)", [c.id]), "permission denied");
  await root();
});

// --- 027: Conectar iFood (each restaurant's own authorization) ---
const credentials = async (rest) =>
  (await db.query("select count(*)::int n from marketplace_credentials where restaurant_id=$1", [rest])).rows[0].n;
const claim = async (rest) => (await db.query("select * from marketplace_claim_credentials($1,'ifood',20)", [rest])).rows;

await ok("027: the connection tables and the refresh lease are service role only", async () => {
  await root();
  await db.query(
    "insert into marketplace_credentials(restaurant_id,channel,access_token,access_expires_at,refresh_token) values($1,'ifood','sealed-a',now(),'sealed-r')",
    [a],
  );
  await db.query(
    "insert into marketplace_connect_codes(restaurant_id,channel,verifier,expires_at) values($1,'ifood','v',now()+interval '10 minutes')",
    [a],
  );
  for (const who of [() => login(ownerA), anon]) {
    await who();
    await rejects(() => db.query("select * from marketplace_credentials"), "permission denied");
    await rejects(() => db.query("select * from marketplace_connect_codes"), "permission denied");
    await rejects(() => db.query("select * from marketplace_claim_credentials($1,'ifood',20)", [a]), "permission denied");
  }
  await root();
  await rejects(
    () => db.query("insert into marketplace_credentials(restaurant_id,channel,access_token,access_expires_at,refresh_token) values($1,'99food','x',now(),'y')", [b]),
    "check",
  );
  // One refresh at a time: the claim hands the row out once, then nothing while the lease runs.
  const first = await claim(a);
  assert.equal(first.length, 1);
  assert.equal(first[0].refresh_token, "sealed-r");
  assert.ok(first[0].refreshing_until);
  assert.equal((await claim(a)).length, 0);
  // An expired lease (a server that died mid-refresh) can be claimed again.
  await db.query("update marketplace_credentials set refreshing_until=now()-interval '1 second' where restaurant_id=$1", [a]);
  assert.equal((await claim(a)).length, 1);
  // A connection the platform refused is never refreshed again.
  await db.query("update marketplace_credentials set refreshing_until=null,broken_at=now() where restaurant_id=$1", [a]);
  assert.equal((await claim(a)).length, 0);
  assert.equal((await claim(b)).length, 0);
});

await ok("027: unlinking drops the restaurant's iFood authorization, even before a store was picked", async () => {
  await root();
  await setPlan(a, "profissional");
  await login(ownerA);
  await db.query("select link_marketplace($1,'ifood','m-connect-a')", [a]);
  await login(ownerB);
  await rejects(() => db.query("select unlink_marketplace($1,'ifood')", [a]), "FORBIDDEN");
  await login(ownerA);
  await db.query("select unlink_marketplace($1,'ifood')", [a]);
  await root();
  assert.equal(await credentials(a), 0);
  assert.equal((await db.query("select count(*)::int n from marketplace_connect_codes where restaurant_id=$1", [a])).rows[0].n, 0);
  assert.equal((await linkRow(a, "ifood")).status, "desvinculado");
  // Connected but no store linked yet (no link row at all): unlinking still clears the connection.
  await db.query("delete from marketplace_links where restaurant_id=$1 and channel='ifood'", [a]);
  await db.query(
    "insert into marketplace_credentials(restaurant_id,channel,access_token,access_expires_at,refresh_token) values($1,'ifood','x',now(),'y')",
    [a],
  );
  await login(ownerA);
  await db.query("select unlink_marketplace($1,'ifood')", [a]);
  await root();
  assert.equal(await credentials(a), 0);
  // Nothing to unlink at all.
  await login(ownerA);
  await rejects(() => db.query("select unlink_marketplace($1,'ifood')", [a]), "NOT_FOUND");
  await root();
});

// --- 028: Conectar iFood polling (every 30 s) ---
const polls = async (limit = 10) => (await db.query("select id from marketplace_claim_polls($1) as t(id)", [limit])).rows.map((r) => r.id);
const setCredentials = (rest, sql) => db.query(`update marketplace_credentials set ${sql} where restaurant_id=$1`, [rest]);

await ok("028: the polling claim hands each connected restaurant out once every 20 seconds", async () => {
  await root();
  await setPlan(a, "profissional");
  await login(ownerA);
  await db.query("select link_marketplace($1,'ifood','m-poll-a')", [a]);
  await root();
  // b authorized the app but has no iFood link: nothing to poll.
  await db.query("update marketplace_links set status='desvinculado' where restaurant_id=$1 and channel='ifood'", [b]);
  for (const r of [a, b])
    await db.query(
      "insert into marketplace_credentials(restaurant_id,channel,access_token,access_expires_at,refresh_token) values($1,'ifood','x',now(),'y')",
      [r],
    );
  for (const who of [() => login(ownerA), anon]) {
    await who();
    await rejects(() => polls(), "permission denied");
  }
  await root();
  assert.deepEqual(await polls(), [a]);
  // Claimed: not again within 20 seconds, whatever calls.
  assert.deepEqual(await polls(), []);
  assert.ok((await db.query("select polled_at from marketplace_credentials where restaurant_id=$1", [a])).rows[0].polled_at);
  await setCredentials(a, "polled_at=now()-interval '21 seconds'");
  assert.deepEqual(await polls(), [a]);
  // The limit, then the least recently polled first.
  await setCredentials(a, "polled_at=null");
  assert.deepEqual(await polls(0), []);
  // A refused authorization is never polled (the owner connects again).
  await setCredentials(a, "broken_at=now()");
  assert.deepEqual(await polls(), []);
  // Unlinked: no polling either.
  await setCredentials(a, "broken_at=null");
  await db.query("update marketplace_links set status='desvinculado' where restaurant_id=$1 and channel='ifood'", [a]);
  assert.deepEqual(await polls(), []);
  // A link with an error is still polled: the error may be passing.
  await db.query("update marketplace_links set status='erro' where restaurant_id=$1 and channel='ifood'", [a]);
  assert.deepEqual(await polls(), [a]);
});

await root();
console.log(`${count} marketplace DB tests passed`);
