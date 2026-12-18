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
  assert.deepEqual(o.external_payload, order.raw);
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
  // Own logistics: pronto sends nothing, saiu_para_entrega sends dispatch.
  const own = await createPlatform(platformOrder());
  await login(ownerA);
  await db.query("select advance_order($1,$2,'recebido','em_preparo')", [a, own.id]);
  await db.query("select advance_order($1,$2,'em_preparo','pronto')", [a, own.id]);
  await rejects(() => db.query("select advance_order($1,$2,'pronto','entregue')", [a, own.id]), "INVALID_TRANSITION");
  await db.query("select advance_order($1,$2,'pronto','saiu_para_entrega')", [a, own.id]);
  await root();
  assert.deepEqual((await outbox(own.id)).sort(), ["confirm", "dispatch", "start_preparation"]);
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

await root();
console.log(`${count} marketplace DB tests passed`);
