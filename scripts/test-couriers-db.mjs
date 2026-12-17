import assert from "node:assert/strict";
import { createTestDatabase } from "./lib/test-db.mjs";

const db = await createTestDatabase();
let count = 0;
const a = "19000000-0000-4000-8000-0000000000a1",
  ownerA = "29000000-0000-4000-8000-0000000000a1",
  staffA = "29000000-0000-4000-8000-0000000000a2",
  courier = "39000000-0000-4000-8000-0000000000a1";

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
const rpc = async (fn, ...args) => {
  const ph = args.map((_, i) => "$" + (i + 1)).join(",");
  const { rows } = await db.query(`select public.${fn}(${ph}) r`, args);
  return rows[0].r;
};
const advance = (o, from, to, reason = null) =>
  rpc("advance_order", a, o, from, to, reason, null);

await db.query("insert into auth.users values($1),($2)", [ownerA, staffA]);
await db.query(
  "insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa A','cour-a',true,'America/Sao_Paulo')",
  [a],
);
await db.query(
  "insert into restaurant_members values($1,$2,'owner'),($1,$3,'operations')",
  [a, ownerA, staffA],
);
await db.query(
  "insert into couriers(id,restaurant_id,name,phone,fee_cents) values($1,$2,'Zeca','11977776666',600)",
  [courier, a],
);

let sessions = 0;
async function order({ status = "pronto", fulfillment = "entrega", run = null, fee = null } = {}) {
  await root();
  sessions++;
  const { rows } = await db.query(
    "insert into guest_sessions(restaurant_id,token_hash,expires_at) values($1,$2,now()+interval '1 day') returning id",
    [a, String(sessions + 9000).padStart(64, "0")],
  );
  const o = await db.query(
    `insert into orders(restaurant_id,guest_session_id,customer_name,customer_phone,total_cents,status,
      idempotency_key,payload_hash,fulfillment,payment_method,run_id,courier_fee_cents)
     values($1,$2,'Cliente','11988887777',5000,$3,$4,'x',$5,'dinheiro',$6,$7) returning id`,
    [a, rows[0].id, status, crypto.randomUUID(), fulfillment, run, fee],
  );
  return o.rows[0].id;
}
async function newRun(status = "atribuida") {
  await root();
  const { rows } = await db.query(
    "insert into delivery_runs(restaurant_id,courier_id,status) values($1,$2,$3) returning id",
    [a, courier, status],
  );
  return rows[0].id;
}
const get = async (table, id) => {
  await root();
  return (await db.query(`select * from ${table} where id=$1`, [id])).rows[0];
};

await login(staffA);
await ok("advance_order keeps 014 behaviour", async () => {
  const mesa = await order({ fulfillment: "retirada" });
  assert.equal((await advance(mesa, "pronto", "entregue")).status, "entregue");
  const ent = await order();
  await rejects(() => advance(ent, "pronto", "entregue"), "INVALID_TRANSITION");
  assert.equal((await advance(ent, "pronto", "saiu_para_entrega")).status, "saiu_para_entrega");
  assert.equal((await advance(ent, "saiu_para_entrega", "entregue")).status, "entregue");
  const o = await order({ status: "recebido" });
  assert.equal((await advance(o, "recebido", "em_preparo")).status, "em_preparo");
  await rejects(() => advance(o, "em_preparo", "cancelado", "x"), "INVALID_TRANSITION");
  assert.equal((await advance(o, "em_preparo", "cancelado", "sem gás")).status, "cancelado");
  await rejects(() => advance(o, "recebido", "em_preparo"), "STALE_ORDER");
});
await ok("new transitions", async () => {
  const run = await newRun();
  const o = await order({ run, fee: 600 });
  await rejects(() => advance(o, "pronto", "cancelado", "ab"), "INVALID_TRANSITION");
  const p = await order({ run, fee: 600 });
  await advance(p, "pronto", "saiu_para_entrega");
  const mid = await get("orders", p);
  assert.ok(mid.out_at);
  await rejects(() => advance(p, "saiu_para_entrega", "pronto"), "INVALID_TRANSITION");
  await root();
  await db.query("update orders set delivery_issue='cliente ausente' where id=$1", [p]);
  await login(staffA);
  await advance(p, "saiu_para_entrega", "pronto", "voltou para a loja");
  const back = await get("orders", p);
  assert.equal(back.status, "pronto");
  assert.equal(back.run_id, null);
  assert.equal(back.courier_fee_cents, null);
  assert.equal(back.out_at, null);
  assert.equal(back.delivery_issue, null);
  const q = await order({ run: await newRun("cancelada"), fee: 600 });
  await advance(q, "pronto", "cancelado", "cliente desistiu");
  const c = await get("orders", q);
  assert.equal(c.status, "cancelado");
  assert.equal(c.run_id, null);
  assert.equal(c.courier_fee_cents, null);
});
await ok("manual transitions keep run consistent", async () => {
  await root();
  await db.query("update delivery_runs set status='concluida' where status in ('atribuida','em_rota')");
  await db.query("update couriers set last_lat=1,last_lng=2,last_accuracy_m=5,last_seen_at=now() where id=$1", [courier]);
  const run = await newRun();
  const A = await order({ run, fee: 600 });
  const B = await order({ run, fee: 600 });
  await login(staffA);
  await advance(A, "pronto", "saiu_para_entrega");
  const r = await get("delivery_runs", run);
  assert.equal(r.status, "em_rota");
  assert.ok(r.started_at);
  const [oa, ob] = [await get("orders", A), await get("orders", B)];
  assert.equal(oa.status, "saiu_para_entrega");
  assert.equal(ob.status, "saiu_para_entrega");
  assert.ok(oa.out_at && ob.out_at);
  await root();
  const ev = await db.query("select count(*)::int n from order_status_events where order_id=$1 and status='saiu_para_entrega'", [B]);
  assert.equal(ev.rows[0].n, 1);
  await login(staffA);
  await advance(A, "saiu_para_entrega", "entregue");
  assert.ok((await get("orders", A)).delivered_at);
  assert.equal((await get("delivery_runs", run)).status, "em_rota");
  await advance(B, "saiu_para_entrega", "cancelado", "cliente não atendeu");
  const done = await get("delivery_runs", run);
  assert.equal(done.status, "concluida");
  assert.ok(done.finished_at);
  const c = await get("couriers", courier);
  assert.equal(c.last_seen_at, null);
  assert.equal(c.last_lat, null);
  assert.equal(c.last_accuracy_m, null);
});
await ok("status events record actor", async () => {
  const o = await order({ status: "recebido" });
  await login(staffA);
  await advance(o, "recebido", "em_preparo");
  await root();
  const { rows } = await db.query("select actor_id,actor_courier_id from order_status_events where order_id=$1 and status='em_preparo'", [o]);
  assert.equal(rows[0].actor_id, staffA);
  assert.equal(rows[0].actor_courier_id, null);
});
await ok("apply_order_transition is not callable by API roles", async () => {
  const o = await order();
  for (const role of ["authenticated", "anon"]) {
    await root();
    await db.exec(`set role ${role}`);
    await rejects(
      () => rpc("apply_order_transition", a, o, "pronto", "saiu_para_entrega", null, null, null, null),
      "permission denied",
    );
  }
});
await ok("finance accepts entregadores category", async () => {
  await root();
  await db.query(
    "insert into finance_entries(restaurant_id,kind,description,category,amount_cents,entry_date,paid_at) values($1,'expense','Acerto Zeca','entregadores',4800,current_date,current_date)",
    [a],
  );
});
await ok("restaurant courier settings", async () => {
  await root();
  const r = (await db.query("select courier_fee_from_cash f,courier_paid_failed_runs p from restaurants where id=$1", [a])).rows[0];
  assert.equal(r.f, false);
  assert.equal(r.p, true);
  await rejects(() => db.query("update restaurants set location_lat=10 where id=$1", [a]), "violates check");
  await rejects(() => db.query("update restaurants set location_lat=100,location_lng=10 where id=$1", [a]), "violates check");
  await db.query("update restaurants set location_lat=-23.5,location_lng=-46.6 where id=$1", [a]);
});
await ok("one open run per courier", async () => {
  await root();
  await db.query("update delivery_runs set status='concluida' where status in ('atribuida','em_rota')");
  await newRun();
  await rejects(() => newRun("em_rota"), "duplicate key");
});
await ok("anon cannot read couriers, devices, runs, locations, settlements", async () => {
  await anon();
  for (const t of ["couriers", "courier_devices", "delivery_runs", "courier_locations", "courier_settlements", "courier_pairing_codes", "courier_pair_attempts"])
    await rejects(() => db.query(`select 1 from ${t}`), "permission denied");
});
const otherOwner = "29000000-0000-4000-8000-0000000000b1",
  otherRest = "19000000-0000-4000-8000-0000000000b1";
await root();
await db.query("insert into auth.users values($1)", [otherOwner]);
await db.query("insert into restaurants(id,name,slug,accepting_orders,timezone) values($1,'Casa B','cour-b',true,'America/Sao_Paulo')", [otherRest]);
await db.query("insert into restaurant_members values($1,$2,'owner')", [otherRest, otherOwner]);
await db.query(
  "insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,'abc','android')",
  [courier, a],
);
await db.query(
  "insert into courier_settlements(restaurant_id,courier_id,fee_from_cash,paid_failed_runs,failed_runs,cash_received_cents,day,deliveries,fees_cents,cash_to_return_cents,settled_by) values($1,$2,false,true,0,0,current_date,0,0,0,$3)",
  [a, courier, ownerA],
);
const locRun = (await db.query("select id from delivery_runs limit 1")).rows[0].id;
await db.query(
  "insert into courier_locations(run_id,restaurant_id,courier_id,lat,lng,recorded_at) values($1,$2,$3,-23.5,-46.6,now())",
  [locRun, a, courier],
);
const n = async (t) => (await db.query(`select 1 from ${t}`)).rows.length;
await ok("anon reads nothing (rows exist)", async () => {
  await anon();
  for (const t of ["couriers", "courier_devices", "delivery_runs", "courier_locations", "courier_settlements"])
    await rejects(() => db.query(`select 1 from ${t}`), "permission denied");
});
await ok("staff reads couriers, runs and locations, not settlements/devices/pairing", async () => {
  await login(staffA);
  assert.equal(await n("couriers"), 1);
  assert.ok((await n("delivery_runs")) > 0);
  assert.equal(await n("courier_locations"), 1);
  assert.equal(await n("courier_settlements"), 0);
  assert.equal(await n("courier_devices"), 0);
  await rejects(() => db.query("select 1 from courier_pairing_codes"), "permission denied");
  await rejects(() => db.query("insert into couriers(restaurant_id,name) values($1,'Xx')", [a]), "permission denied");
});
await ok("owner reads devices and settlements but never token_hash", async () => {
  await login(ownerA);
  assert.equal(await n("courier_devices"), 1);
  assert.equal(await n("courier_settlements"), 1);
  await rejects(() => db.query("select token_hash from courier_devices"), "permission denied");
});
await ok("member of another restaurant reads nothing", async () => {
  await login(otherOwner);
  for (const t of ["couriers", "delivery_runs", "courier_locations", "courier_settlements", "courier_devices"])
    assert.equal(await n(t), 0, t);
});
await ok("transition on a run order keeps working run-first (lock order)", async () => {
  await root();
  await db.query("update delivery_runs set status='concluida' where status in ('atribuida','em_rota')");
  const run = await newRun();
  const A = await order({ run, fee: 600 });
  const B = await order({ run, fee: 600 });
  await login(staffA);
  await advance(B, "pronto", "saiu_para_entrega");
  assert.equal((await get("orders", A)).status, "saiu_para_entrega");
  await rejects(() => advance(A, "pronto", "saiu_para_entrega"), "STALE_ORDER");
});

// ---- Task 2: owner and staff RPCs ----
const mk = async (name, fee = 500, active = true) => {
  await login(ownerA);
  return rpc("save_courier", a, null, name, "11 90000-0000", fee, active);
};
await ok("save and remove courier", async () => {
  await login(ownerA);
  const id = await rpc("save_courier", a, null, " Beto ", " 11999990000 ", 700, true);
  let c = await get("couriers", id);
  assert.equal(c.name, "Beto");
  assert.equal(c.phone, "11999990000");
  assert.equal(c.fee_cents, 700);
  await login(ownerA);
  assert.equal(await rpc("save_courier", a, id, "Beto Silva", null, 800, false), id);
  c = await get("couriers", id);
  assert.equal(c.name, "Beto Silva");
  assert.equal(c.phone, null);
  assert.equal(c.active, false);
  await login(ownerA);
  await rejects(() => rpc("save_courier", a, null, "A", null, 0, true), "INVALID_INPUT");
  await rejects(() => rpc("save_courier", a, null, "Ok", null, 100001, true), "INVALID_INPUT");
  await rejects(() => rpc("save_courier", a, null, "Ok", "123", 0, true), "INVALID_INPUT");
  await rejects(() => rpc("save_courier", a, "00000000-0000-4000-8000-000000000000", "Ok", null, 0, true), "INVALID_INPUT");
  // removal with an open run is refused
  const busy = await mk("Carlos");
  await login(staffA);
  const o1 = await order();
  await rpc("assign_run", a, busy, [o1]);
  await login(ownerA);
  await rejects(() => rpc("remove_courier", a, busy), "COURIER_BUSY");
  // removal anonymises and keeps history
  const gone = await mk("Dora");
  await login(staffA);
  const o2 = await order();
  const run = await rpc("assign_run", a, gone, [o2]);
  await advance(o2, "pronto", "saiu_para_entrega");
  await advance(o2, "saiu_para_entrega", "entregue");
  assert.equal((await get("delivery_runs", run)).status, "concluida");
  await root();
  await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,'dev-gone','web')", [gone, a]);
  await db.query("update couriers set last_lat=1,last_lng=2,last_accuracy_m=3,last_seen_at=now() where id=$1", [gone]);
  await login(staffA);
  await rejects(() => rpc("remove_courier", a, gone), "FORBIDDEN");
  await login(ownerA);
  await rpc("remove_courier", a, gone);
  const g = await get("couriers", gone);
  assert.equal(g.name, "Entregador removido");
  assert.equal(g.phone, null);
  assert.equal(g.active, false);
  assert.equal(g.last_lat, null);
  assert.equal(g.last_seen_at, null);
  await root();
  assert.equal((await db.query("select count(*)::int n from courier_devices where courier_id=$1 and revoked_at is null", [gone])).rows[0].n, 0);
  assert.equal((await get("orders", o2)).run_id, run);
  assert.equal((await db.query("select count(*)::int n from delivery_runs where courier_id=$1", [gone])).rows[0].n, 1);
});
await ok("pairing code is 6 digits, unique, expires in 10 min", async () => {
  const c1 = await mk("Eva"), c2 = await mk("Fabio");
  await login(ownerA);
  const r1 = await rpc("create_pairing_code", a, c1);
  const r2 = await rpc("create_pairing_code", a, c2);
  assert.match(r1.code, /^[0-9]{6}$/);
  assert.notEqual(r1.code, r2.code);
  const secs = (new Date(r1.expires_at) - Date.now()) / 1000;
  assert.ok(secs > 590 && secs <= 601, String(secs));
  await login(staffA);
  await rejects(() => rpc("create_pairing_code", a, c1), "FORBIDDEN");
  await login(ownerA);
  await rejects(() => rpc("create_pairing_code", a, "00000000-0000-4000-8000-000000000000"), "INVALID_INPUT");
  await root();
  await db.query("update courier_pairing_codes set expires_at=now()-interval '1 minute' where code=$1", [r1.code]);
  await db.query("update courier_pairing_codes set used_at=now() where code=$1", [r2.code]);
  await login(ownerA);
  for (let i = 0; i < 5; i++) await rpc("create_pairing_code", a, c1);
  await root();
  const left = (await db.query("select count(*)::int n from courier_pairing_codes where code in ($1,$2)", [r1.code, r2.code])).rows[0].n;
  assert.equal(left, 0);
});
await ok("revoke_courier_device is owner only", async () => {
  const c = await mk("Gil");
  await root();
  const d = (await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,'dev-gil','android') returning id", [c, a])).rows[0].id;
  await login(staffA);
  await rejects(() => rpc("revoke_courier_device", a, d), "FORBIDDEN");
  await login(ownerA);
  await rpc("revoke_courier_device", a, d);
  assert.ok((await get("courier_devices", d)).revoked_at);
  await rejects(() => rpc("revoke_courier_device", a, "00000000-0000-4000-8000-000000000000"), "INVALID_INPUT");
});
await ok("assign_run rejects mesa, not-pronto, already assigned, inactive courier, courier with open run", async () => {
  const c = await mk("Hugo"), c2 = await mk("Ines"), off = await mk("Jose", 500, false);
  await login(staffA);
  const retirada = await order({ fulfillment: "retirada" });
  await rejects(() => rpc("assign_run", a, c, [retirada]), "ORDER_NOT_DISPATCHABLE");
  const prep = await order({ status: "em_preparo" });
  await rejects(() => rpc("assign_run", a, c, [prep]), "ORDER_NOT_DISPATCHABLE");
  const ok1 = await order();
  await rejects(() => rpc("assign_run", a, off, [ok1]), "INVALID_INPUT");
  await rejects(() => rpc("assign_run", a, c, []), "INVALID_INPUT");
  await rejects(() => rpc("assign_run", a, c, [ok1, "00000000-0000-4000-8000-000000000000"]), "ORDER_NOT_DISPATCHABLE");
  const run = await rpc("assign_run", a, c, [ok1]);
  assert.equal((await get("delivery_runs", run)).courier_id, c);
  await rejects(() => rpc("assign_run", a, c2, [ok1]), "ORDER_NOT_DISPATCHABLE");
  const ok2 = await order();
  await rejects(() => rpc("assign_run", a, c, [ok2]), "COURIER_BUSY");
  await rejects(() => rpc("assign_run", otherRest, c, [ok2]), "FORBIDDEN");
  await login(otherOwner);
  await rejects(() => rpc("assign_run", a, c, [ok2]), "FORBIDDEN");
  await login(staffA);
  assert.equal((await get("orders", ok2)).run_id, null);
});
await ok("assign_run copies fee and later fee change does not alter it", async () => {
  const c = await mk("Lia", 650);
  await login(staffA);
  const o1 = await order(), o2 = await order();
  const run = await rpc("assign_run", a, c, [o2, o1, o1]);
  for (const o of [o1, o2]) {
    const r = await get("orders", o);
    assert.equal(r.courier_fee_cents, 650);
    assert.equal(r.run_id, run);
  }
  await login(ownerA);
  await rpc("save_courier", a, c, "Lia", null, 900, true);
  assert.equal((await get("orders", o1)).courier_fee_cents, 650);
});
await ok("unassign only before start", async () => {
  const c = await mk("Maria");
  await login(staffA);
  const o1 = await order(), o2 = await order();
  const run = await rpc("assign_run", a, c, [o1, o2]);
  await rpc("unassign_run", a, run);
  assert.equal((await get("delivery_runs", run)).status, "cancelada");
  assert.ok((await get("delivery_runs", run)).finished_at);
  for (const o of [o1, o2]) {
    const r = await get("orders", o);
    assert.equal(r.run_id, null);
    assert.equal(r.courier_fee_cents, null);
    assert.equal(r.status, "pronto");
  }
  const run2 = await rpc("assign_run", a, c, [o1]);
  await advance(o1, "pronto", "saiu_para_entrega");
  await rejects(() => rpc("unassign_run", a, run2), "RUN_NOT_ACTIVE");
  await rejects(() => rpc("unassign_run", a, run), "RUN_NOT_ACTIVE");
});
await ok("retry_delivery_issue clears the issue", async () => {
  const c = await mk("Nando");
  await login(staffA);
  const o = await order();
  await rpc("assign_run", a, c, [o]);
  await advance(o, "pronto", "saiu_para_entrega");
  await root();
  await db.query("update orders set delivery_issue='cliente ausente' where id=$1", [o]);
  await login(otherOwner);
  await rejects(() => rpc("retry_delivery_issue", a, o), "FORBIDDEN");
  await login(staffA);
  await rpc("retry_delivery_issue", a, o);
  assert.equal((await get("orders", o)).delivery_issue, null);
  assert.equal((await get("orders", o)).status, "saiu_para_entrega");
});
await ok("assign_run rejects a courier deactivated or removed after being listed", async () => {
  const c = await mk("Paulo"), d = await mk("Quita");
  await login(ownerA);
  await rpc("save_courier", a, c, "Paulo", null, 500, false);
  await rpc("remove_courier", a, d);
  await login(staffA);
  const o = await order();
  await rejects(() => rpc("assign_run", a, c, [o]), "INVALID_INPUT");
  await rejects(() => rpc("assign_run", a, d, [o]), "INVALID_INPUT");
  assert.equal((await get("orders", o)).run_id, null);
});
await ok("staff can assign but cannot save_courier", async () => {
  await login(staffA);
  await rejects(() => rpc("save_courier", a, null, "Zed", null, 0, true), "FORBIDDEN");
  const c = await mk("Olga");
  await login(staffA);
  const o = await order();
  assert.ok(await rpc("assign_run", a, c, [o]));
});
await ok("rules and location saved by owner only", async () => {
  await login(staffA);
  await rejects(() => rpc("save_courier_rules", a, true, false), "FORBIDDEN");
  await rejects(() => rpc("save_restaurant_location", a, -23.5, -46.6), "FORBIDDEN");
  await login(ownerA);
  await rpc("save_courier_rules", a, true, false);
  await rpc("save_restaurant_location", a, -22.9, -43.2);
  await root();
  let r = (await db.query("select courier_fee_from_cash f,courier_paid_failed_runs p,location_lat la,location_lng lo from restaurants where id=$1", [a])).rows[0];
  assert.deepEqual([r.f, r.p, r.la, r.lo], [true, false, -22.9, -43.2]);
  await login(ownerA);
  await rejects(() => rpc("save_courier_rules", a, null, true), "INVALID_INPUT");
  await rejects(() => rpc("save_restaurant_location", a, 95, 0), "INVALID_INPUT");
  await rejects(() => rpc("save_restaurant_location", a, 10, null), "INVALID_INPUT");
  await rpc("save_restaurant_location", a, null, null);
  await root();
  r = (await db.query("select location_lat la,location_lng lo from restaurants where id=$1", [a])).rows[0];
  assert.deepEqual([r.la, r.lo], [null, null]);
});

await root();
console.log(`${count} courier DB tests passed`);
