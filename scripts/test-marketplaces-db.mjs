import assert from "node:assert/strict";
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

await root();
console.log(`${count} marketplace DB tests passed`);
