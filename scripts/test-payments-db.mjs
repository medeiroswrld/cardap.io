// Migrations 030 and 031: the automatic Pix and the card paid on the menu, at the database level. Each row
// of the money tables of docs/superpowers/specs/2026-12-23-{s-pix-automatico,t-cartao-online}-design.md
// has a check here.
import assert from "node:assert/strict";
import { applyMigration, createTestDatabase } from "./lib/test-db.mjs";

const db = await createTestDatabase();
let count = 0;
const a = "1a000000-0000-4000-8000-0000000000a1",
  b = "1a000000-0000-4000-8000-0000000000b1",
  owner = "2a000000-0000-4000-8000-0000000000a1",
  staff = "2a000000-0000-4000-8000-0000000000a2",
  stranger = "2a000000-0000-4000-8000-0000000000c1",
  category = "3a000000-0000-4000-8000-0000000000a1",
  categoryB = "3a000000-0000-4000-8000-0000000000b1",
  product = "4a000000-0000-4000-8000-0000000000a1",
  productB = "4a000000-0000-4000-8000-0000000000b1",
  table = "6a000000-0000-4000-8000-0000000000a1",
  zone = "9a000000-0000-4000-8000-0000000000a1";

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
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
// A server call: the functions of 030 are service_role only.
async function server(sql, params) {
  await root();
  await db.exec("set role service_role");
  try {
    return await one(sql, params);
  } finally {
    await root();
  }
}

const allDay = JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, open: "00:00", close: "23:59:59" })));
await db.query("insert into auth.users values($1),($2),($3)", [owner, staff, stranger]);
await db.query(
  `insert into restaurants(id,name,slug,accepting_orders,opening_hours,pickup_enabled,delivery_enabled,delivery_min_order_cents,auto_accept_orders)
   values($1,'Casa A','pag-a',true,$3,true,true,0,false),($2,'Casa B','pag-b',true,$3,true,true,0,false)`,
  [a, b, allDay],
);
await db.query("insert into restaurant_members values($1,$2,'owner'),($3,$2,'owner'),($1,$4,'operations')", [a, owner, b, staff]);
await db.query("insert into categories(id,restaurant_id,name) values($1,$2,'Lanches'),($3,$4,'Lanches')", [category, a, categoryB, b]);
await db.query(
  "insert into products(id,restaurant_id,category_id,name,price_cents,published) values($1,$2,$3,'Burger',2500,true),($4,$5,$6,'Burger',2500,true)",
  [product, a, category, productB, b, categoryB],
);
await db.query("insert into dining_tables(id,restaurant_id,number) values($1,$2,1)", [table, a]);
await db.query("insert into delivery_zones(id,restaurant_id,name,fee_cents,estimate_minutes,active) values($1,$2,'Centro',700,40,true)", [zone, a]);
async function plan(restaurant, name) {
  await root();
  await db.query("update restaurant_billing set plan=$2,status='ativo' where restaurant_id=$1", [restaurant, name]);
}
await plan(a, "profissional");
await plan(b, "profissional");

let session = 0;
async function guest(restaurant = a) {
  await root();
  session++;
  const token = String(session + 30000).padStart(64, "0");
  await db.query("insert into guest_sessions(restaurant_id,token_hash,expires_at) values($1,$2,now()+interval '1 hour')", [restaurant, token]);
  return token;
}
const pickup = (over = {}) => ({
  name: "Cliente Teste",
  phone: "11988887777",
  marketing_consent: false,
  fulfillment: "retirada",
  payment_method: "pix",
  items: [{ product_id: product, quantity: 2, expected_price: 2500, note: "" }],
  ...over,
});
async function place(over = {}, { restaurant = a, key = crypto.randomUUID(), token } = {}) {
  const session = token ?? (await guest(restaurant));
  await root();
  const payload = pickup(restaurant === b ? { items: [{ product_id: productB, quantity: 2, expected_price: 2500, note: "" }], ...over } : over);
  return (await one("select place_guest_order($1,$2,$3,$4) as r", [restaurant, session, key, JSON.stringify(payload)])).r;
}
async function advance(user, order, expected, status, reason = null, estimate = null) {
  await login(user);
  try {
    return (await one("select advance_order($1,$2,$3,$4,$5,$6) as r", [a, order, expected, status, reason, estimate])).r;
  } finally {
    await root();
  }
}
async function state(order) {
  await root();
  const row = await one("select o.status,o.pix_state,o.cancellation_reason from orders o where o.id=$1", [order]);
  return [row.status, row.pix_state];
}
const payment = async (order) => {
  await root();
  return one("select * from order_payments where order_id=$1", [order]);
};
const events = async (order) => {
  await root();
  return (await db.query("select status from order_status_events where order_id=$1 order by created_at,status", [order])).rows.map((r) => r.status);
};
const connect = (restaurant = a, account = "111", refresh = "r1") =>
  server("select save_payment_connection($1,'mercadopago',$2,true,'sealed-access',now()+interval '180 days',$3,now()+interval '150 days')", [
    restaurant,
    account,
    refresh,
  ]);
const record = async (order, id, qr = "00020126QR") => (await server("select record_order_charge($1,$2,$3) as r", [order, id, qr])).r;
const settle = async (order, id, cents = 5000) => (await server("select settle_order_payment($1,$2,$3) as r", [order, id, cents])).r;
const close = async (order, reason = "Pix não pago em 30 minutos") => (await server("select close_order_payment($1,$2) as r", [order, reason])).r;
const refunded = async (order, done, error = null) => (await server("select finish_order_refund($1,$2,$3) as r", [order, done, error])).r;
const find = (id, reference = null) => server("select * from find_order_payment('mercadopago',$1,$2)", [id, reference]);
async function claim({ limit = 10, lease = 30, age = 0, restaurant = null, order = null } = {}) {
  await root();
  await db.exec("set role service_role");
  const { rows } = await db.query("select * from claim_order_payments($1,$2,$3,$4,$5)", [limit, lease, age, restaurant, order]);
  await root();
  return rows;
}
let serial = 0;
// An order with its charge on the customer's screen.
async function charged(over) {
  const order = await place(over);
  const id = `ORD${++serial}`;
  assert.equal(await record(order.id, id), "pendente");
  return { ...order, charge: id };
}

await ok("without a connection nothing changes: fixed key waits for the click, no key is Pix on delivery", async () => {
  const plain = await place();
  assert.deepEqual([plain.status, plain.pix_auto], ["aguardando_aceite", false]);
  await db.query("insert into restaurant_pix(restaurant_id,pix_key,merchant_name,merchant_city) values($1,'chave@casa.com','Casa A','Curitiba')", [a]);
  const manual = await place();
  assert.deepEqual([manual.status, manual.pix_auto], ["aguardando_pagamento", false]);
  assert.deepEqual(await state(manual.id), ["aguardando_pagamento", null]);
  assert.equal(await payment(manual.id), undefined);
  assert.equal((await advance(staff, manual.id, "aguardando_pagamento", "recebido")).status, "recebido");
  await db.query("delete from restaurant_pix");
});

await ok("tables and server functions are closed to clients", async () => {
  await connect();
  const order = await place();
  for (const enter of [() => login(owner), anon]) {
    await enter();
    for (const name of ["payment_connections", "payment_connect_states", "order_payments"])
      await rejects(() => db.query(`select * from ${name}`), "permission denied");
    for (const call of [
      `settle_order_payment('${order.id}','x',5000)`,
      `record_order_charge('${order.id}','x','qr')`,
      `close_order_payment('${order.id}','motivo')`,
      `use_manual_pix('${order.id}')`,
      `finish_order_refund('${order.id}',true)`,
      `claim_order_payments(1,1,0)`,
      `find_order_payment('mercadopago','x')`,
      `fail_order_payment('${order.id}','x')`,
      `release_order_payment('${order.id}')`,
      `payment_account('mercadopago','111')`,
      `claim_payment_account('mercadopago','111')`,
      `save_payment_connection('${a}','mercadopago','9',true,'a',now(),'r',now())`,
      `save_payment_tokens('mercadopago','111','a',now(),'r',now())`,
      `break_payment_account('mercadopago','111','r1')`,
      `release_payment_account('mercadopago','111')`,
      `payment_accounts_to_renew()`,
      `payments_open('${a}')`,
      `start_payment_connect('${a}','${owner}','mercadopago',repeat('a',64),'v',now())`,
      `take_payment_connect(repeat('a',64),'${owner}')`,
      `refuse_order_payment('${order.id}','x')`,
      `restart_order_payment('${order.id}','x','pix')`,
    ])
      await rejects(() => db.query(`select ${call}`), "permission denied");
  }
  await anon();
  await rejects(() => db.query("select payment_status($1)", [a]), "permission denied");
  await rejects(() => db.query("select disconnect_payments($1)", [a]), "permission denied");
  await rejects(() => db.query("select resolve_order_pix($1,$2,true)", [a, order.id]), "permission denied");
  await rejects(() => db.query("select set_online_card($1,true)", [a]), "permission denied");
  await close(order.id);
});

await ok("members see whether it is connected, never the account or the tokens", async () => {
  await login(staff);
  const { r } = await one("select payment_status($1) as r", [a]);
  assert.deepEqual(Object.keys(r).sort(), ["broken", "card", "connected", "connected_at", "live", "provider"]);
  assert.deepEqual([r.connected, r.provider, r.live, r.broken, r.card], [true, "mercadopago", true, false, false]);
  assert.deepEqual((await (await login(owner), one("select payment_status($1) as r", [b]))).r, { connected: false, card: false });
  await login(stranger);
  await rejects(() => db.query("select payment_status($1)", [a]), "FORBIDDEN");
});

await ok("the menu offers Pix with a working connection only on Profissional", async () => {
  await anon();
  const enabled = async () => (await one("select restaurant_pix_enabled($1) as r", [a])).r;
  assert.equal(await enabled(), true);
  await plan(a, "essencial");
  await anon();
  assert.equal(await enabled(), false);
  const order = await place();
  assert.deepEqual([order.status, order.pix_auto], ["aguardando_aceite", false]);
  await plan(a, "profissional");
});

await ok("a new Pix order gets its charge in the same transaction, for 30 minutes", async () => {
  const order = await place();
  assert.deepEqual([order.status, order.pix_auto], ["aguardando_pagamento", true]);
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "criando"]);
  const row = await one(
    "select provider,account_id,amount_cents,external_id,expires_at-created_at=interval '30 minutes' as half_hour from order_payments where order_id=$1",
    [order.id],
  );
  assert.deepEqual(row, { provider: "mercadopago", account_id: "111", amount_cents: 5000, external_id: null, half_hour: true });
  await close(order.id);
});

await ok("cash, card and table orders never get a charge", async () => {
  for (const payment_method of ["dinheiro", "cartao"]) {
    const order = await place({ payment_method });
    assert.deepEqual([order.status, order.pix_auto], ["aguardando_aceite", false]);
  }
  const dineIn = await place({ fulfillment: undefined, payment_method: undefined, table_id: table });
  assert.deepEqual([dineIn.status, dineIn.pix_auto], ["recebido", false]);
});

await ok("sending the same order twice answers the first one", async () => {
  const token = await guest(),
    key = crypto.randomUUID();
  const first = await place({}, { token, key });
  const again = await place({}, { token, key });
  assert.equal(again.id, first.id);
  assert.equal(again.pix_auto, true);
  await close(first.id);
});

await ok("paid in time: confirmed once, with the zone's estimate", async () => {
  const order = await charged({
    fulfillment: "entrega",
    expected_fee_cents: 700,
    address: { zone_id: zone, street: "Rua das Flores", number: "120", complement: "", reference: "" },
  });
  assert.equal(await settle(order.id, order.charge, 5700), "confirmado");
  assert.deepEqual(await state(order.id), ["recebido", "pago"]);
  assert.equal((await one("select estimate_minutes from orders where id=$1", [order.id])).estimate_minutes, 40);
  const row = await payment(order.id);
  assert.equal(row.paid_cents, 5700);
  assert.ok(row.paid_at);
  // The same notice again, and even one with another amount: nothing changes.
  assert.equal(await settle(order.id, order.charge, 5700), "repetido");
  assert.equal(await settle(order.id, order.charge, 1), "repetido");
  assert.deepEqual(await state(order.id), ["recebido", "pago"]);
  assert.deepEqual(await events(order.id), ["aguardando_pagamento", "recebido"]);
  assert.equal((await payment(order.id)).paid_cents, 5700);
});

await ok("a payment of another charge never confirms this order", async () => {
  const order = await charged();
  await rejects(() => settle(order.id, "ORDother"), "NOT_FOUND");
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "pendente"]);
  await close(order.id);
});

await ok("another amount is not confirmed; the restaurant decides", async () => {
  const accepted = await charged();
  assert.equal(await settle(accepted.id, accepted.charge, 4000), "divergente");
  assert.deepEqual(await state(accepted.id), ["aguardando_pagamento", "divergente"]);
  assert.equal((await advance(staff, accepted.id, "aguardando_pagamento", "recebido")).status, "recebido");
  assert.deepEqual(await state(accepted.id), ["recebido", "divergente"]);
  const refusedAmount = await charged();
  await settle(refusedAmount.id, refusedAmount.charge, 4000);
  await advance(staff, refusedAmount.id, "aguardando_pagamento", "cancelado", "Valor errado");
  assert.deepEqual(await state(refusedAmount.id), ["cancelado", "devolver"]);
  assert.equal(await refunded(refusedAmount.id, true), "devolvido");
});

await ok("not paid in time: cancelled with the reason, and the coupon and CRM never counted it", async () => {
  await root();
  await db.query("insert into coupons(restaurant_id,code,kind,value) values($1,'PIX10','percent',10)", [a]);
  const contact = "11977776666";
  const order = await charged({ phone: contact, coupon_code: "PIX10", expected_discount_cents: 500 });
  const figures = async () => {
    await login(owner);
    const stats = (await one("select coupon_stats($1) as r", [a])).r;
    const id = (await one("select id from contacts where phone=$1", [contact])).id;
    const customer = (await one("select crm_customer($1,$2) as r", [a, id])).r;
    await root();
    return [stats.PIX10?.uses ?? 0, customer.orders_count, customer.spent_cents, customer.favorites.length, customer.fulfillment_mix.retirada];
  };
  assert.deepEqual(await figures(), [0, 0, 0, 0, 0]);
  assert.equal(await close(order.id), "cancelado");
  assert.deepEqual(await state(order.id), ["cancelado", "cancelado"]);
  assert.equal((await one("select cancellation_reason from orders where id=$1", [order.id])).cancellation_reason, "Pix não pago em 30 minutos");
  assert.equal(await close(order.id), "repetido");
  assert.deepEqual(await events(order.id), ["aguardando_pagamento", "cancelado"]);
  assert.deepEqual(await figures(), [0, 0, 0, 0, 0]);
  const paid = await charged({ phone: contact, coupon_code: "PIX10", expected_discount_cents: 500 });
  await settle(paid.id, paid.charge, 4500);
  assert.deepEqual(await figures(), [1, 1, 4500, 1, 1]);
});

await ok("cancelled before the payment: the charge is still to be cancelled at the provider", async () => {
  const order = await charged();
  await advance(staff, order.id, "aguardando_pagamento", "cancelado", "Acabou o pão");
  assert.deepEqual(await state(order.id), ["cancelado", "cancelar"]);
  const [claimed] = await claim({ order: order.id });
  assert.deepEqual([claimed.pix_state, claimed.order_status, claimed.external_id], ["cancelar", "cancelado", order.charge]);
  assert.equal(claimed.order_number, order.number);
  assert.equal(await close(order.id), "cancelado");
  assert.deepEqual(await state(order.id), ["cancelado", "cancelado"]);
  assert.equal((await one("select cancellation_reason from orders where id=$1", [order.id])).cancellation_reason, "Acabou o pão");
});

await ok("cancelled after the payment: refund to be made, once, then refunded", async () => {
  const order = await charged();
  await settle(order.id, order.charge);
  await advance(staff, order.id, "recebido", "cancelado", "Acabou o gás");
  assert.deepEqual(await state(order.id), ["cancelado", "devolver"]);
  const [claimed] = await claim({ order: order.id });
  assert.deepEqual([claimed.pix_state, claimed.key_round, claimed.amount_cents], ["devolver", 1, 5000]);
  assert.equal(await refunded(order.id, true), "devolvido");
  assert.ok((await payment(order.id)).refunded_at);
  assert.equal(await refunded(order.id, true), "devolvido");
  assert.equal(await refunded(order.id, false, "tarde"), "devolvido");
  assert.equal(await settle(order.id, order.charge), "repetido");
});

await ok("a refused refund stays on the board: try again with a new key, or settle it outside", async () => {
  const order = await charged();
  await settle(order.id, order.charge);
  await advance(staff, order.id, "recebido", "cancelado", "Acabou o gás");
  assert.equal(await refunded(order.id, false, "sem_saldo"), "devolucao_recusada");
  const resolve = async (user, refund) => {
    await login(user);
    try {
      await db.query("select resolve_order_pix($1,$2,$3)", [a, order.id, refund]);
    } finally {
      await root();
    }
  };
  await rejects(() => resolve(stranger, true), "FORBIDDEN");
  await resolve(staff, true);
  assert.deepEqual(await state(order.id), ["cancelado", "devolver"]);
  assert.equal((await payment(order.id)).key_round, 2);
  await rejects(() => resolve(staff, true), "STALE_ORDER");
  await refunded(order.id, false, "sem_saldo");
  await resolve(staff, false);
  assert.deepEqual(await state(order.id), ["cancelado", "resolvido"]);
  assert.equal((await claim({ order: order.id })).length, 0);
  // Refunded later in the provider's own app: the truth wins.
  assert.equal(await refunded(order.id, true), "devolvido");
});

await ok("paid at the instant of the cancellation: the order stays cancelled and the money is shown", async () => {
  for (const closed of [false, true]) {
    const order = await charged();
    await advance(staff, order.id, "aguardando_pagamento", "cancelado", "Fechamos");
    if (closed) await close(order.id);
    assert.equal(await settle(order.id, order.charge), "pago_cancelado");
    assert.deepEqual(await state(order.id), ["cancelado", "pago_cancelado"]);
    assert.deepEqual(await events(order.id), ["aguardando_pagamento", "cancelado"]);
  }
});

await ok("confirmed by hand first: the late payment or the expiry only closes the Pix", async () => {
  const paid = await charged();
  await advance(staff, paid.id, "aguardando_pagamento", "recebido");
  assert.deepEqual(await state(paid.id), ["recebido", "pendente"]);
  assert.equal(await settle(paid.id, paid.charge), "pago");
  assert.deepEqual(await state(paid.id), ["recebido", "pago"]);
  const unpaid = await charged();
  await advance(staff, unpaid.id, "aguardando_pagamento", "recebido");
  assert.equal(await close(unpaid.id), "cancelado");
  assert.deepEqual(await state(unpaid.id), ["recebido", "cancelado"]);
  assert.deepEqual(await events(unpaid.id), ["aguardando_pagamento", "recebido"]);
});

await ok("refunded by the restaurant in the provider's app: shown, the order goes on", async () => {
  const order = await charged();
  await settle(order.id, order.charge);
  assert.equal(await refunded(order.id, true), "devolvido");
  assert.deepEqual(await state(order.id), ["recebido", "devolvido"]);
});

await ok("the fixed key takes over only while no charge exists", async () => {
  const manual = async (order) => (await server("select use_manual_pix($1) as r", [order])).r;
  const order = await place();
  assert.equal(await manual(order.id), false, "no fixed key registered");
  await db.query("insert into restaurant_pix(restaurant_id,pix_key,merchant_name,merchant_city) values($1,'chave@casa.com','Casa A','Curitiba')", [a]);
  assert.equal(await manual(order.id), true);
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "manual"]);
  assert.equal((await claim({ order: order.id })).length, 0);
  assert.equal((await advance(staff, order.id, "aguardando_pagamento", "recebido")).status, "recebido");
  const withCharge = await charged();
  assert.equal(await manual(withCharge.id), false);
  // Created without the code yet (asynchronous at the provider): it may still show up there.
  const halfway = await place();
  assert.equal(await record(halfway.id, "ORDhalf", null), "criando");
  assert.equal(await manual(halfway.id), false);
  assert.equal(await record(halfway.id, "ORDhalf", "00020126QR"), "pendente");
  await db.query("delete from restaurant_pix");
  await close(withCharge.id);
  await close(halfway.id);
});

await ok("a charge that arrives after the order was closed is cancelled at the provider", async () => {
  const order = await place();
  await advance(staff, order.id, "aguardando_pagamento", "cancelado", "Fechamos");
  assert.equal(await close(order.id), "cancelado");
  assert.equal(await record(order.id, "ORDlate"), "cancelar");
  assert.equal((await claim({ order: order.id }))[0].external_id, "ORDlate");
  await close(order.id);
  // And a second charge never replaces the first.
  await rejects(() => record(order.id, "ORDsecond"), "STATE_CONFLICT");
});

await ok("work is taken once at a time, with waits that grow after failures", async () => {
  const order = await charged();
  assert.equal((await claim({ order: order.id })).length, 1);
  assert.equal((await claim({ order: order.id })).length, 0, "leased");
  await server("select release_order_payment($1)", [order.id]);
  assert.equal((await claim({ order: order.id, age: 15 })).length, 0, "checked just now");
  assert.equal((await claim({ order: order.id })).length, 1);
  assert.equal((await server("select fail_order_payment($1,'timeout') as r", [order.id])).r, 1);
  assert.equal((await payment(order.id)).key_round, 0, "same key after a lost answer");
  assert.equal((await claim({ restaurant: a })).length, 0, "waits after a failure");
  await db.query("update order_payments set checked_at=now()-interval '10 seconds' where order_id=$1", [order.id]);
  assert.equal((await claim({ order: order.id, age: 5 })).length, 0, "the customer's screen waits too");
  await db.query("update order_payments set checked_at=now()-interval '31 seconds' where order_id=$1", [order.id]);
  assert.equal((await claim({ restaurant: b })).length, 0);
  assert.equal((await claim({ restaurant: a })).length, 1);
  await server("select fail_order_payment($1,'refused',true)", [order.id]);
  const row = await payment(order.id);
  assert.deepEqual([row.attempts, row.key_round, row.last_error], [2, 1, "refused"]);
  await db.query("update order_payments set created_at=now()-interval '8 days',checked_at=null where order_id=$1", [order.id]);
  assert.equal((await claim()).length, 0, "given up after a week");
  await close(order.id);
});

await ok("a refund or a cancellation is owed however old the order is, an unpaid charge only for a week", async () => {
  const aged = async (id, days) => {
    await root();
    await db.query("update order_payments set created_at=now()-make_interval(days=>$2) where order_id=$1", [id, days]);
  };
  const claimed = async (id) => (await claim({ order: id })).map((row) => row.pix_state);
  const paid = await charged();
  await settle(paid.id, paid.charge);
  await aged(paid.id, 40);
  await advance(staff, paid.id, "recebido", "cancelado", "Pedido esquecido");
  assert.deepEqual(await claimed(paid.id), ["devolver"]);
  await refunded(paid.id, true);
  const waiting = await charged();
  await aged(waiting.id, 6);
  assert.deepEqual(await claimed(waiting.id), ["pendente"]);
  await aged(waiting.id, 8);
  await root();
  await db.query("update order_payments set lease_until=null,checked_at=null where order_id=$1", [waiting.id]);
  assert.deepEqual(await claimed(waiting.id), []);
  await advance(staff, waiting.id, "aguardando_pagamento", "cancelado", "Cliente sumiu");
  await root();
  await db.query("update order_payments set attempts=200 where order_id=$1", [waiting.id]);
  assert.deepEqual(await claimed(waiting.id), [], "not for ever: about a week of failures");
  await root();
  await db.query("update order_payments set attempts=199 where order_id=$1", [waiting.id]);
  assert.deepEqual(await claimed(waiting.id), ["cancelar"]);
  await close(waiting.id);
});

await ok("while the customer has no code yet, the next try comes sooner", async () => {
  const order = await place();
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "criando"]);
  assert.equal((await claim({ order: order.id })).length, 1);
  await server("select fail_order_payment($1,'timeout')", [order.id]);
  await db.query("update order_payments set checked_at=now()-interval '4 seconds' where order_id=$1", [order.id]);
  assert.equal((await claim({ order: order.id, age: 5 })).length, 0);
  await db.query("update order_payments set checked_at=now()-interval '6 seconds' where order_id=$1", [order.id]);
  assert.equal((await claim({ order: order.id, age: 5 })).length, 1);
  await close(order.id);
});

await ok("a notice finds its charge by id, or by the order when it outran our record", async () => {
  const order = await place();
  assert.equal(await find("ORDfast"), undefined);
  assert.equal((await find("ORDfast", order.id)).order_id, order.id);
  await record(order.id, "ORDfast");
  assert.equal((await find("ORDfast")).order_id, order.id);
  assert.equal(await find("ORDforged", order.id), undefined, "another id never matches a recorded charge");
  await settle(order.id, "ORDfast");
  assert.equal((await find("ORDfast")).pix_state, "pago");
});

await ok("connection state is single use, for the same user, for a while", async () => {
  const start = (hash, minutes = 10) =>
    server(`select start_payment_connect($1,$2,'mercadopago',$3,'sealed-verifier',now()+interval '${minutes} minutes')`, [a, owner, hash]);
  const take = (hash, user) => server("select * from take_payment_connect($1,$2)", [hash, user]);
  const first = "1".repeat(64),
    second = "2".repeat(64);
  await start(first);
  await start(second);
  assert.equal(await take(first, owner), undefined, "a new attempt replaces the old one");
  assert.equal(await take(second, stranger), undefined);
  assert.equal((await take(second, owner)).restaurant_id, a);
  assert.equal(await take(second, owner), undefined);
  await start(first, -1);
  assert.equal(await take(first, owner), undefined, "expired");
});

await ok("restaurants of one account share the tokens; one renews at a time", async () => {
  await connect(b, "111", "r2");
  const account = () => server("select * from payment_account('mercadopago','111')");
  const tokens = async () =>
    (await db.query("select refresh_token from payment_connections where account_id='111' order by restaurant_id")).rows.map((r) => r.refresh_token);
  await root();
  assert.deepEqual(await tokens(), ["r2", "r2"], "the newest authorization serves both");
  const lease = () => server("select * from claim_payment_account('mercadopago','111',20)");
  assert.equal((await lease()).refresh_token, "r2");
  assert.equal(await lease(), undefined);
  await server("select save_payment_tokens('mercadopago','111','new-access',now()+interval '180 days','r3',now()+interval '150 days')");
  assert.deepEqual(await tokens(), ["r3", "r3"]);
  // A reconnection during a renewal wins: the renewal's answer is dropped.
  await lease();
  await connect(a, "111", "r4");
  await server("select save_payment_tokens('mercadopago','111','stale',now(),'stale',now())");
  assert.deepEqual(await tokens(), ["r4", "r4"]);
  assert.equal((await account()).access_token, "sealed-access");
  const due = async () => server("select * from payment_accounts_to_renew(5)");
  assert.equal(await due(), undefined);
  await db.query("update payment_connections set renew_after=now()-interval '1 day'");
  assert.deepEqual(await due(), { provider: "mercadopago", account_id: "111" });
  await lease();
  await server("select release_payment_account('mercadopago','111',now()+interval '6 hours')");
  assert.equal(await due(), undefined);
  assert.ok(await lease(), "released");
  await server("select release_payment_account('mercadopago','111')");
});

await ok("a refused authorization stops new charges; connecting again brings them back", async () => {
  const broke = async (refresh) => (await server("select break_payment_account('mercadopago','111',$1) as r", [refresh])).r;
  assert.equal(await broke("old"), false, "a token renewed meanwhile is not broken");
  assert.equal(await broke("r4"), true);
  assert.equal(await broke("r4"), false);
  await login(owner);
  assert.equal((await one("select payment_status($1) as r", [a])).r.broken, true);
  await anon();
  assert.equal((await one("select restaurant_pix_enabled($1) as r", [a])).r, false);
  const order = await place();
  assert.deepEqual([order.status, order.pix_auto], ["aguardando_aceite", false], "Pix on delivery, as without a connection");
  await connect(a, "111", "r5");
  assert.deepEqual([(await place()).pix_auto, (await place({}, { restaurant: b })).pix_auto], [true, true]);
});

// --- The card paid on the menu (migration 031). Spec: docs/superpowers/specs/2026-12-23-t-cartao-online-design.md

const byCard = (over = {}) => ({ payment_method: "cartao_online", payer_email: "cliente@exemplo.com.br", ...over });
const PAGE = "https://www.mercadopago.com.br/checkout/v1/redirect?order_id=";
async function setCard(enabled, { user = owner, restaurant = a } = {}) {
  await login(user);
  try {
    await db.query("select set_online_card($1,$2)", [restaurant, enabled]);
  } finally {
    await root();
  }
}
const refuse = async (order, id = null) => (await server("select refuse_order_payment($1,$2) as r", [order, id])).r;
const restart = async (order, id, method) => (await server("select restart_order_payment($1,$2,$3) as r", [order, id, method])).r;
// A card order whose payment page is already on the customer's screen.
async function cardCharged(over) {
  const order = await place(byCard(over));
  const id = `ORDCARD${++serial}`;
  assert.equal(await record(order.id, id, PAGE + id), "pendente");
  return { ...order, charge: id };
}

await ok("the owner turns the card on; the menu offers it only with a working connection on Profissional", async () => {
  const offered = async (restaurant = a) => {
    await anon();
    return (await one("select restaurant_card_enabled($1) as r", [restaurant])).r;
  };
  assert.equal(await offered(), false, "off until the owner says so");
  await rejects(() => place(byCard()), "INVALID_PAYMENT");
  for (const user of [staff, stranger]) await rejects(() => setCard(true, { user }), "FORBIDDEN");
  await setCard(true);
  assert.equal(await offered(), true);
  await login(staff);
  assert.equal((await one("select payment_status($1) as r", [a])).r.card, true);
  // Another restaurant of the same account decides for itself.
  assert.equal(await offered(b), false);
  await rejects(() => place(byCard(), { restaurant: b }), "INVALID_PAYMENT");
  await plan(a, "essencial");
  assert.equal(await offered(), false);
  await rejects(() => place(byCard()), "INVALID_PAYMENT");
  await plan(a, "profissional");
  await root();
  await db.query("update payment_connections set broken_at=now() where restaurant_id=$1", [a]);
  assert.equal(await offered(), false);
  await rejects(() => place(byCard()), "INVALID_PAYMENT");
  await connect(a, "111", "r5");
  assert.equal(await offered(), true, "connecting again keeps the owner's choice");
  await setCard(false);
  await rejects(() => place(byCard()), "INVALID_PAYMENT");
  assert.equal((await place()).pix_auto, true, "Pix does not depend on it");
  await setCard(true);
  // Without a connection there is nothing to turn on; a table never pays on the menu.
  await db.query("update restaurant_members set role='owner' where restaurant_id=$1 and user_id=$2", [b, owner]);
  await db.query("begin");
  await db.query("delete from payment_connections where restaurant_id=$1", [b]);
  await db.query("select set_config('request.jwt.claim.sub',$1,true)", [owner]);
  await rejects(() => db.query("select set_online_card($1,true)", [b]), "NOT_FOUND");
  await db.query("rollback");
  const dineIn = await place({ ...byCard(), fulfillment: undefined, table_id: table });
  assert.deepEqual([dineIn.status, dineIn.pix_auto], ["recebido", false]);
});

await ok("a card order waits for its payment, and the e-mail stays on the server until it ends", async () => {
  for (const payer_email of [undefined, "", "sem-arroba", "nome@dominio", "com espaco@exemplo.com", "x".repeat(120) + "@exemplo.com"])
    await rejects(() => place(byCard({ payer_email })), "INVALID_CUSTOMER");
  const order = await place(byCard({ payer_email: " cliente@exemplo.com.br " }));
  assert.deepEqual([order.status, order.pix_auto], ["aguardando_pagamento", true]);
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "criando"]);
  assert.equal((await payment(order.id)).payer_email, "cliente@exemplo.com.br");
  const [claimed] = await claim({ order: order.id });
  assert.deepEqual(claimed.card, {
    email: "cliente@exemplo.com.br",
    name: "Cliente Teste",
    phone: "11988887777",
    restaurant: "Casa A",
    slug: "pag-a",
  });
  await close(order.id);
  assert.equal((await payment(order.id)).payer_email, null);
  // A Pix order never keeps one, whatever was sent.
  const pix = await place({ payer_email: "cliente@exemplo.com.br" });
  assert.equal((await payment(pix.id)).payer_email, null);
  assert.equal((await claim({ order: pix.id }))[0].card, null);
  await close(pix.id);
});

await ok("paid by card: confirmed once, and cancelling gives the money back", async () => {
  const order = await cardCharged();
  assert.equal(await settle(order.id, order.charge), "confirmado");
  assert.equal(await settle(order.id, order.charge), "repetido");
  assert.deepEqual(await state(order.id), ["recebido", "pago"]);
  assert.equal((await payment(order.id)).payer_email, null);
  await advance(staff, order.id, "recebido", "cancelado", "Acabou o gás");
  assert.deepEqual(await state(order.id), ["cancelado", "devolver"]);
  assert.equal(await refunded(order.id, true), "devolvido");
});

await ok("a refused card leaves the order standing until the customer pays or the time ends", async () => {
  const order = await cardCharged();
  assert.equal(await refuse(order.id, "ORDoutra"), "pendente", "another charge says nothing about this one");
  assert.equal(await refuse(order.id, order.charge), "recusado");
  assert.equal(await refuse(order.id, order.charge), "recusado");
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "recusado"]);
  assert.equal((await server("select payments_open($1) as r", [a])).r, true, "the account is still needed");
  assert.equal((await claim({ order: order.id }))[0].pix_state, "recusado", "still looked after");
  assert.equal(await settle(order.id, order.charge), "confirmado", "the provider has the last word");
  assert.equal(await refuse(order.id, order.charge), "pago");

  const late = await cardCharged();
  await refuse(late.id, late.charge);
  assert.equal(await close(late.id, "Pagamento com cartão não concluído em 30 minutos"), "cancelado");
  assert.deepEqual(await state(late.id), ["cancelado", "cancelado"]);
  assert.equal((await payment(late.id)).payer_email, null);

  const dropped = await cardCharged();
  await refuse(dropped.id, dropped.charge);
  await advance(staff, dropped.id, "aguardando_pagamento", "cancelado", "Fechamos");
  assert.deepEqual(await state(dropped.id), ["cancelado", "cancelar"]);
  assert.equal((await payment(dropped.id)).payer_email, null, "nothing else will need it");
  await close(dropped.id);

  // The provider never opened the page: no charge at all.
  const unopened = await place(byCard());
  assert.equal(await refuse(unopened.id), "recusado");
  assert.equal(await server("select use_manual_pix($1) as r", [unopened.id]).then((row) => row.r), false);
  await close(unopened.id);

  // A Pix has no other card to try, and an order the team confirmed is not waiting for one.
  const pix = await charged();
  assert.equal(await refuse(pix.id, pix.charge), "pendente");
  await close(pix.id);
  const byHand = await cardCharged();
  await advance(staff, byHand.id, "aguardando_pagamento", "recebido");
  assert.equal(await refuse(byHand.id, byHand.charge), "pendente");
  await close(byHand.id);
  assert.deepEqual(await state(byHand.id), ["recebido", "cancelado"]);
  assert.equal((await payment(byHand.id)).payer_email, null);
});

await ok("another card or Pix takes the place of the closed charge, within the same 30 minutes", async () => {
  const order = await cardCharged();
  const before = await payment(order.id);
  assert.equal(await restart(order.id, "ORDoutra", "pix"), false, "only the charge that was closed");
  await claim({ order: order.id });
  assert.equal(await restart(order.id, order.charge, "cartao_online"), true);
  assert.equal((await claim({ order: order.id })).length, 0, "still with the server that is replacing it");
  await server("select release_order_payment($1)", [order.id]);
  const again = await payment(order.id);
  assert.deepEqual(
    [again.external_id, again.qr_code, again.past_ids, again.key_round, again.attempts, again.checked_at, again.payer_email],
    [null, null, [order.charge], before.key_round + 1, 0, null, "cliente@exemplo.com.br"],
  );
  assert.deepEqual(again.expires_at, before.expires_at);
  assert.deepEqual(await state(order.id), ["aguardando_pagamento", "criando"]);
  assert.equal(await restart(order.id, null, "pix"), false, "not while the new one is being created");

  // A late notice about the charge left behind is recognized, with or without the order it carries.
  for (const reference of [null, order.id]) {
    const old = await find(order.charge, reference);
    assert.deepEqual([old.order_id, old.past], [order.id, true]);
  }
  const fresh = await find("ORDsegunda", order.id);
  assert.deepEqual([fresh.order_id, fresh.past, fresh.card.email], [order.id, false, "cliente@exemplo.com.br"]);
  assert.equal(await record(order.id, "ORDsegunda", PAGE + "ORDsegunda"), "pendente");
  await rejects(() => settle(order.id, order.charge), "NOT_FOUND");
  assert.deepEqual([(await find("ORDsegunda")).past, (await find(order.charge)).past], [false, true]);

  await refuse(order.id, "ORDsegunda");
  assert.equal(await restart(order.id, "ORDsegunda", "pix"), true);
  const pix = await payment(order.id);
  assert.deepEqual([pix.past_ids, pix.payer_email], [[order.charge, "ORDsegunda"], "cliente@exemplo.com.br"]);
  assert.equal((await one("select payment_method from orders where id=$1", [order.id])).payment_method, "pix");
  assert.equal((await claim({ order: order.id }))[0].card, null);
  await record(order.id, "ORDterceira");
  assert.equal(await restart(order.id, "ORDterceira", "cartao_online"), false, "from Pix there is no way back");
  assert.equal(await settle(order.id, "ORDterceira"), "confirmado");
  assert.deepEqual(await state(order.id), ["recebido", "pago"]);
});

await ok("past the time to pay, an open screen does not use up the tries of a payment under review", async () => {
  const late = await cardCharged();
  const claimed = async (over, checked) => {
    await root();
    await db.query("update order_payments set expires_at=now()-make_interval(mins=>$2),attempts=12,lease_until=null,checked_at=now()-make_interval(mins=>$3) where order_id=$1", [late.id, over, checked]);
    return (await claim({ order: late.id, age: 15 })).length;
  };
  assert.deepEqual([await claimed(1, 1), await claimed(1, 3)], [0, 1], "right after the time, still every two minutes: the order has to end");
  assert.deepEqual([await claimed(120, 15), await claimed(120, 21)], [0, 1]);
  assert.deepEqual([await claimed(5000, 55), await claimed(5000, 61)], [0, 1], "at most once an hour, so that the tries last for days");
  await advance(staff, late.id, "aguardando_pagamento", "cancelado", "Sem resposta");
  assert.deepEqual([await claimed(120, 15), await claimed(120, 21)], [0, 1], "cancelled, it may still be approved");
  await close(late.id);
});

await ok("connecting again, what was open with that account is asked about right away, however many tries it had", async () => {
  const [open, elsewhere] = [await cardCharged(), await cardCharged()];
  await root();
  await db.query("update order_payments set attempts=200,checked_at=now() where order_id=any($1)", [[open.id, elsewhere.id]]);
  await db.query("update order_payments set account_id='999' where order_id=$1", [elsewhere.id]);
  assert.equal((await claim({ order: open.id })).length, 0);
  await connect();
  const asked = (await claim({ limit: 100, age: 45 })).map((c) => c.order_id);
  assert.deepEqual([asked.includes(open.id), asked.includes(elsewhere.id)], [true, false]);
  assert.deepEqual([(await payment(open.id)).attempts, (await payment(elsewhere.id)).attempts], [0, 200]);
  for (const { id } of [open, elsewhere]) await close(id);
});

await ok("when the provider makes no Pix, the fixed key takes over or, without one, the card the order came from", async () => {
  const manual = async (id) => (await server("select use_manual_pix($1) as r", [id])).r;
  const method = async (id) => (await one("select payment_method from orders where id=$1", [id])).payment_method;
  const moved = async () => {
    const order = await cardCharged();
    assert.equal(await restart(order.id, order.charge, "pix"), true);
    return order;
  };
  await root();
  const { rows: keys } = await db.query("delete from restaurant_pix where restaurant_id=$1 returning *", [a]);
  const back = await moved();
  assert.equal(await manual(back.id), true);
  assert.deepEqual([await state(back.id), await method(back.id)], [["aguardando_pagamento", "recusado"], "cartao_online"]);
  assert.deepEqual([(await payment(back.id)).payer_email, (await payment(back.id)).past_ids], ["cliente@exemplo.com.br", [back.charge]]);
  assert.equal(await restart(back.id, null, "cartao_online"), true, "and the customer may try the card again");
  assert.equal(await manual(back.id), false, "a card waiting for its page is nobody's Pix");
  await close(back.id);
  const pix = await place();
  assert.equal(await manual(pix.id), false, "it never was the card's");
  assert.deepEqual([await state(pix.id), await method(pix.id)], [["aguardando_pagamento", "criando"], "pix"]);
  await close(pix.id);

  await root();
  await db.query("insert into restaurant_pix(restaurant_id,pix_key,merchant_name,merchant_city) values($1,'chave@casa.com','Casa','Curitiba') on conflict do nothing", [a]);
  const fixed = await moved();
  assert.equal(await manual(fixed.id), true);
  assert.deepEqual([await state(fixed.id), await method(fixed.id)], [["aguardando_pagamento", "manual"], "pix"]);
  assert.equal((await payment(fixed.id)).payer_email, null);
  await advance(staff, fixed.id, "aguardando_pagamento", "cancelado", "Fechamos");
  await root();
  await db.query("delete from restaurant_pix where restaurant_id=$1", [a]);
  for (const key of keys) await db.query("insert into restaurant_pix select (jsonb_populate_record(null::restaurant_pix,$1)).*", [JSON.stringify(key)]);
});

await ok("a new try is refused when the order no longer waits, its time is over or it was tried too often", async () => {
  await rejects(() => restart(crypto.randomUUID(), null, "pix"), "NOT_FOUND");
  const order = await cardCharged();
  for (const method of ["dinheiro", null]) await rejects(() => restart(order.id, order.charge, method), "INVALID_PAYMENT");
  await db.query("update order_payments set expires_at=now()-interval '1 second' where order_id=$1", [order.id]);
  assert.equal(await restart(order.id, order.charge, "pix"), false);
  await db.query("update order_payments set expires_at=now()+interval '10 minutes',past_ids=array(select 'ORDold'||n from generate_series(1,10) n) where order_id=$1", [order.id]);
  assert.equal(await restart(order.id, order.charge, "cartao_online"), false);
  await db.query("update order_payments set past_ids='{}' where order_id=$1", [order.id]);
  await settle(order.id, order.charge);
  assert.equal(await restart(order.id, order.charge, "pix"), false, "it was paid meanwhile");
  const cancelled = await cardCharged();
  await advance(staff, cancelled.id, "aguardando_pagamento", "cancelado", "Fechamos");
  assert.equal(await restart(cancelled.id, cancelled.charge, "pix"), false);
  await close(cancelled.id);
  // However many cards were refused, Pix is still a way out.
  const insisted = await cardCharged();
  await db.query("update order_payments set past_ids=array(select 'ORDold'||n from generate_series(1,10) n) where order_id=$1", [insisted.id]);
  assert.equal(await restart(insisted.id, insisted.charge, "pix"), true);
  await close(insisted.id);
  // Never opened: the customer may try again too.
  const unopened = await place(byCard());
  await refuse(unopened.id);
  assert.equal(await restart(unopened.id, null, "cartao_online"), true);
  assert.deepEqual((await payment(unopened.id)).past_ids, []);
  await close(unopened.id);
});

await ok("the account cannot change or go away while a Pix is in progress", async () => {
  await root();
  await db.query("update orders set pix_state='cancelado',status='cancelado' where pix_state in ('criando','pendente','recusado','cancelar','devolver')");
  const order = await charged();
  const disconnect = async (user) => {
    await login(user);
    try {
      await db.query("select disconnect_payments($1)", [a]);
    } finally {
      await root();
    }
  };
  await rejects(() => connect(a, "222"), "PAYMENT_PENDING");
  await connect(a, "111", "r6");
  await rejects(() => disconnect(owner), "PAYMENT_PENDING");
  await rejects(() => disconnect(staff), "FORBIDDEN");
  await close(order.id);
  await connect(a, "222", "z1");
  assert.equal((await one("select account_id from payment_connections where restaurant_id=$1", [a])).account_id, "222");
  assert.equal((await one("select refresh_token from payment_connections where restaurant_id=$1", [b])).refresh_token, "r6");
  // An old order without an answer no longer holds the owner back.
  const stuck = await charged();
  await db.query("update orders set created_at=now()-interval '3 hours' where id=$1", [stuck.id]);
  await disconnect(owner);
  assert.equal(await one("select 1 from payment_connections where restaurant_id=$1", [a]), undefined);
  assert.equal((await payment(stuck.id)).account_id, "222");
});

await ok("the migration can run again without losing anything", async () => {
  await root();
  const before = await one("select count(*)::int as n from order_payments");
  await applyMigration(db, "031_cartao_online.sql");
  assert.deepEqual(await one("select count(*)::int as n from order_payments"), before);
  await login(owner);
  await rejects(() => db.query("select * from order_payments"), "permission denied");
});

await db.close();
console.log(`${count} payment database checks passed.`);
