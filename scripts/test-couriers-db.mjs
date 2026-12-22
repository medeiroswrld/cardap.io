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


// ---- Task 3: courier device functions ----
const hex = (c) => c.repeat(64).slice(0, 64);
const tk = (n) => "f".repeat(60) + String(n).padStart(4, "0");
const setBilling = async (rest, plan, status) => {
  await root();
  await db.query("update restaurant_billing set plan=$2,status=$3 where restaurant_id=$1", [rest, plan, status]);
};
// courier + device (token hex(ch)) + optional run with n orders in the given status
async function rig(ch, { runStatus = "atribuida", n = 1, rest = a } = {}) {
  await root();
  const c = (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Rig '||$2,500) returning id", [rest, ch])).rows[0].id;
  const dev = (await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,$3,'android') returning id", [c, rest, hex(ch)])).rows[0].id;
  let run = null;
  const orders = [];
  if (runStatus) {
    run = (await db.query("insert into delivery_runs(restaurant_id,courier_id,status,started_at) values($1,$2,$3,case when $3='em_rota' then now()-interval '1 hour' end) returning id", [rest, c, runStatus])).rows[0].id;
    for (let i = 0; i < n; i++)
      orders.push(await order({ run, fee: 500, status: runStatus === "em_rota" ? "saiu_para_entrega" : "pronto" }));
  }
  return { c, dev, run, orders, tok: hex(ch) };
}
const pt = (lat, lng, ago, extra = {}) => ({ lat, lng, accuracy_m: 5, recorded_at: new Date(Date.now() - ago * 1000).toISOString(), ...extra });
const unthrottle = async (dev) => {
  await root();
  await db.query("update courier_devices set last_push_at=null where id=$1", [dev]);
};

await ok("blocked restaurant rejects courier actions", async () => {
  // restaurant A is still 'pendente' (no subscription): billing does not allow operating
  const r = await rig("1", { runStatus: "em_rota", n: 1 });
  const r2 = await rig("2", { runStatus: "atribuida", n: 1 });
  await rejects(() => rpc("courier_start_run", r2.tok, r2.run), "CLOSED");
  // finishing is exempt: food already out must be markable as delivered even when billing blocks new work
  await rpc("courier_finish_order", r.tok, r.orders[0], "entregue", null);
  assert.equal((await get("orders", r.orders[0])).status, "entregue");
  await rejects(() => rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(-23.5, -46.6, 5)])), "CLOSED");
  assert.equal((await get("delivery_runs", r2.run)).status, "atribuida");
  await setBilling(a, "profissional", "cortesia");
});
await ok("pair consumes code once", async () => {
  await login(ownerA);
  const cid = await rpc("save_courier", a, null, "Pareado", null, 400, true);
  const { code } = await rpc("create_pairing_code", a, cid);
  await root();
  await db.query("update restaurants set menu_theme=jsonb_build_object('logo_url','https://x.test/l.png') where id=$1", [a]).catch(() => {});
  const res = await rpc("courier_pair", code, tk(1), hex("9"), "android");
  assert.equal(res.restaurant.id, a);
  assert.equal(res.restaurant.name, "Casa A");
  assert.equal(res.courier.id, cid);
  assert.equal(res.courier.name, "Pareado");
  assert.ok(res.device_id);
  const dev = (await db.query("select token_hash,platform,courier_id from courier_devices where id=$1", [res.device_id])).rows[0];
  assert.deepEqual([dev.token_hash, dev.platform, dev.courier_id], [tk(1), "android", cid]);
  assert.equal((await rpc("courier_pair", code, tk(2), hex("9"), "android")).error, "PAIRING_CODE_INVALID");
  assert.equal((await db.query("select 1 from courier_devices where token_hash=$1", [tk(2)])).rows.length, 0);
  // expired code
  await login(ownerA);
  const { code: c2 } = await rpc("create_pairing_code", a, cid);
  await root();
  await db.query("update courier_pairing_codes set expires_at=now()-interval '1 second' where code=$1", [c2]);
  assert.equal((await rpc("courier_pair", c2, tk(3), hex("9"), "web")).error, "PAIRING_CODE_INVALID");
  assert.equal((await rpc("courier_pair", "000000", tk(3), hex("9"), "web")).error, "PAIRING_CODE_INVALID");
  await rejects(() => rpc("courier_pair", c2, "short", hex("9"), "web"), "INVALID_INPUT");
  await rejects(() => rpc("courier_pair", c2, tk(3), hex("9"), "ios"), "INVALID_INPUT");
});
await ok("pair rate limit after 10 attempts per ip", async () => {
  await root();
  for (let i = 0; i < 10; i++) assert.equal((await rpc("courier_pair", "111111", tk(4), hex("7"), "web")).error, "PAIRING_CODE_INVALID");
  await rejects(() => rpc("courier_pair", "111111", tk(4), hex("7"), "web"), "RATE_LIMITED");
  // a valid code from the limited ip is also refused; another ip is unaffected
  await login(ownerA);
  const cid = await rpc("save_courier", a, null, "Outro IP", null, 0, true);
  const { code } = await rpc("create_pairing_code", a, cid);
  await root();
  await rejects(() => rpc("courier_pair", code, tk(4), hex("7"), "web"), "RATE_LIMITED");
  assert.ok((await rpc("courier_pair", code, tk(4), hex("8"), "web")).device_id);
});
await ok("courier token isolation", async () => {
  const mine = await rig("3", { runStatus: "em_rota", n: 1 });
  await root();
  const cb = (await db.query("insert into couriers(restaurant_id,name) values($1,'Bia') returning id", [otherRest])).rows[0].id;
  const runB = (await db.query("insert into delivery_runs(restaurant_id,courier_id,status,started_at) values($1,$2,'em_rota',now()) returning id", [otherRest, cb])).rows[0].id;
  const sB = (await db.query("insert into guest_sessions(restaurant_id,token_hash,expires_at) values($1,$2,now()+interval '1 day') returning id", [otherRest, hex("5")])).rows[0].id;
  const ordB = (await db.query(
    `insert into orders(restaurant_id,guest_session_id,customer_name,customer_phone,total_cents,status,idempotency_key,payload_hash,fulfillment,payment_method,run_id,courier_fee_cents)
     values($1,$2,'Cli','11988887777',5000,'saiu_para_entrega',$3,'x','entrega','dinheiro',$4,500) returning id`,
    [otherRest, sB, crypto.randomUUID(), runB])).rows[0].id;
  await rejects(() => rpc("courier_start_run", mine.tok, runB), "COURIER_TOKEN_INVALID");
  await rejects(() => rpc("courier_finish_order", mine.tok, ordB, "entregue", null), "RUN_NOT_ACTIVE");
  await rejects(() => rpc("courier_push_locations", mine.tok, runB, JSON.stringify([pt(1, 1, 5)])), "COURIER_TOKEN_INVALID");
  await rejects(() => rpc("courier_me", hex("0")), "COURIER_TOKEN_INVALID");
  // another courier of the same restaurant
  const other = await rig("4", { runStatus: "em_rota", n: 1 });
  await rejects(() => rpc("courier_finish_order", mine.tok, other.orders[0], "entregue", null), "RUN_NOT_ACTIVE");
  // revoked device
  await login(ownerA);
  await rpc("revoke_courier_device", a, mine.dev);
  await root();
  await rejects(() => rpc("courier_me", mine.tok), "COURIER_TOKEN_INVALID");
  await rejects(() => rpc("courier_finish_order", mine.tok, mine.orders[0], "entregue", null), "COURIER_TOKEN_INVALID");
  assert.equal((await get("orders", ordB)).status, "saiu_para_entrega");
});
await ok("deactivating a courier with an open run is COURIER_BUSY; inactive device is rejected; removed stays removed", async () => {
  const r = await rig("f2", { runStatus: "atribuida", n: 1 });
  await login(ownerA);
  await rejects(() => rpc("save_courier", a, r.c, "Novo nome", null, 500, false), "COURIER_BUSY");
  assert.equal((await get("couriers", r.c)).active, true);
  await rpc("save_courier", a, r.c, "Novo nome", null, 500, true);
  await root();
  const idle = await mk("Idle");
  await login(ownerA);
  await rpc("save_courier", a, idle, "Idle", null, 500, false);
  await root();
  await db.query("insert into courier_devices(courier_id,restaurant_id,token_hash,platform) values($1,$2,$3,'web')", [idle, a, hex("c7")]);
  await rejects(() => rpc("courier_me", hex("c7")), "COURIER_TOKEN_INVALID");
  const gone = await mk("Sumido");
  await login(ownerA);
  await rpc("remove_courier", a, gone);
  await rejects(() => rpc("save_courier", a, gone, "Volta", null, 500, true), "INVALID_INPUT");
});
await ok("stale finish after the order left the run is 409, not a token failure", async () => {
  const r = await rig("f1", { runStatus: "em_rota", n: 2 });
  await root();
  await db.query("update orders set run_id=null where id=$1", [r.orders[0]]);
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[0], "entregue", null), "RUN_NOT_ACTIVE");
  await rejects(() => rpc("courier_finish_order", r.tok, crypto.randomUUID(), "entregue", null), "RUN_NOT_ACTIVE");
  await rpc("courier_me", r.tok); // device still valid
});
await ok("courier_me shows only own open run and tracking flag by plan", async () => {
  const r = await rig("5", { runStatus: "atribuida", n: 2 });
  await root();
  await db.query("update orders set payment_method='pix' where id=$1", [r.orders[0]]);
  await db.query("insert into order_status_events(restaurant_id,order_id,status) values($1,$2,'aguardando_pagamento')", [a, r.orders[0]]);
  await db.query("insert into order_addresses(order_id,restaurant_id,zone_id,zone_name,street,number,complement,reference) select $1,$2,id,'Centro','Rua Um','10','ap 2','portão azul' from delivery_zones where restaurant_id=$2 limit 1", [r.orders[0], a]).catch(() => {});
  const me = await rpc("courier_me", r.tok);
  assert.equal(me.restaurant.id, a);
  assert.equal(me.courier.name, "Rig 5");
  assert.equal(me.tracking, true);
  assert.equal(me.run.id, r.run);
  assert.equal(me.run.status, "atribuida");
  assert.equal(me.run.orders.length, 2);
  const o0 = me.run.orders.find((o) => o.id === r.orders[0]);
  assert.equal(o0.pix_paid, true);
  assert.equal(o0.payment_method, "pix");
  assert.equal(me.run.orders.find((o) => o.id === r.orders[1]).pix_paid, false);
  for (const k of ["number", "status", "customer_name", "customer_phone", "street", "address_number", "complement", "reference", "zone_name", "total_cents", "change_for_cents", "delivery_issue"])
    assert.ok(k in o0, k);
  await setBilling(a, "essencial", "ativo");
  assert.equal((await rpc("courier_me", r.tok)).tracking, false);
  await setBilling(a, "profissional", "cortesia");
  const none = await rig("6", { runStatus: null });
  assert.equal((await rpc("courier_me", none.tok)).run, null);
  const done = await rig("7", { runStatus: "concluida", n: 1 });
  assert.equal((await rpc("courier_me", done.tok)).run, null);
  assert.ok((await get("courier_devices", r.dev)).last_used_at);
});
await ok("start moves all run orders out and records actor_courier_id", async () => {
  const r = await rig("8", { runStatus: "atribuida", n: 2 });
  const out = await rpc("courier_start_run", r.tok, r.run);
  assert.ok(out);
  assert.equal((await get("delivery_runs", r.run)).status, "em_rota");
  for (const o of r.orders) assert.equal((await get("orders", o)).status, "saiu_para_entrega");
  const ev = (await db.query("select count(*)::int n from order_status_events where order_id=any($1) and status='saiu_para_entrega' and actor_courier_id=$2", [r.orders, r.c])).rows[0].n;
  assert.equal(ev, 2);
  await rejects(() => rpc("courier_start_run", r.tok, r.run), "RUN_NOT_ACTIVE");
  const empty = await rig("9", { runStatus: "atribuida", n: 1 });
  await root();
  await db.query("update delivery_runs set status='concluida' where id=$1", [empty.run]);
  await rejects(() => rpc("courier_start_run", empty.tok, empty.run), "RUN_NOT_ACTIVE");
});
await ok("finish entregue closes run when last order ends", async () => {
  const r = await rig("a", { runStatus: "em_rota", n: 2 });
  await rpc("courier_finish_order", r.tok, r.orders[0], "entregue", null);
  const o = await get("orders", r.orders[0]);
  assert.equal(o.status, "entregue");
  assert.ok(o.delivered_at);
  assert.equal((await get("delivery_runs", r.run)).status, "em_rota");
  const ev = (await db.query("select actor_courier_id from order_status_events where order_id=$1 and status='entregue'", [r.orders[0]])).rows[0];
  assert.equal(ev.actor_courier_id, r.c);
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[0], "entregue", null), "RUN_NOT_ACTIVE");
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[1], "talvez", null), "INVALID_INPUT");
  await rpc("courier_finish_order", r.tok, r.orders[1], "entregue", null);
  const run = await get("delivery_runs", r.run);
  assert.equal(run.status, "concluida");
  assert.ok(run.finished_at);
  const atribuida = await rig("b", { runStatus: "atribuida", n: 1 });
  await rejects(() => rpc("courier_finish_order", atribuida.tok, atribuida.orders[0], "entregue", null), "RUN_NOT_ACTIVE");
});
await ok("problema keeps status and stores reason", async () => {
  const r = await rig("c", { runStatus: "em_rota", n: 1 });
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[0], "problema", " ab "), "INVALID_INPUT");
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[0], "problema", "x".repeat(201)), "INVALID_INPUT");
  await rejects(() => rpc("courier_finish_order", r.tok, r.orders[0], "problema", null), "INVALID_INPUT");
  await rpc("courier_finish_order", r.tok, r.orders[0], "problema", "  Cliente ausente  ");
  const o = await get("orders", r.orders[0]);
  assert.equal(o.status, "saiu_para_entrega");
  assert.equal(o.delivery_issue, "Cliente ausente");
  assert.equal((await get("delivery_runs", r.run)).status, "em_rota");
  const me = await rpc("courier_me", r.tok);
  assert.equal(me.run.orders[0].delivery_issue, "Cliente ausente");
});
await ok("push keeps newest point", async () => {
  const r = await rig("d", { runStatus: "em_rota", n: 1 });
  const res = await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(1, 1, 20), pt(3, 3, 5), pt(2, 2, 10)]));
  assert.equal(res.accepted, 3);
  let c = await get("couriers", r.c);
  assert.deepEqual([c.last_lat, c.last_lng], [3, 3]);
  assert.ok(c.last_seen_at);
  assert.equal((await db.query("select count(*)::int n from courier_locations where run_id=$1", [r.run])).rows[0].n, 3);
  // an older batch does not move the courier back
  await unthrottle(r.dev);
  await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(9, 9, 60)]));
  c = await get("couriers", r.c);
  assert.deepEqual([c.last_lat, c.last_lng], [3, 3]);
  await unthrottle(r.dev);
  await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(4, 4, 1)]));
  assert.equal((await get("couriers", r.c)).last_lat, 4);
});
await ok("push drops old, future and off-run points", async () => {
  const r = await rig("e", { runStatus: "em_rota", n: 1 });
  await root();
  await db.query("update delivery_runs set started_at=now()-interval '1 hour' where id=$1", [r.run]);
  const res = await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([
    pt(1, 1, 3 * 3600),
    pt(2, 2, 1.5 * 3600),
    pt(3, 3, -3600),
    pt(95, 1, 10),
    pt(5, 5, 30),
  ]));
  assert.equal(res.accepted, 1);
  assert.equal((await db.query("select lat from courier_locations where run_id=$1", [r.run])).rows[0].lat, 5);
  await unthrottle(r.dev);
  await rejects(() => rpc("courier_push_locations", r.tok, r.run, JSON.stringify(Array.from({ length: 51 }, () => pt(1, 1, 5)))), "INVALID_INPUT");
  await rejects(() => rpc("courier_push_locations", r.tok, r.run, JSON.stringify({ a: 1 })), "INVALID_INPUT");
  // run not em_rota
  const idle = await rig("f", { runStatus: "atribuida", n: 1 });
  await rejects(() => rpc("courier_push_locations", idle.tok, idle.run, JSON.stringify([pt(1, 1, 5)])), "RUN_NOT_ACTIVE");
  assert.equal((await db.query("select count(*)::int n from courier_locations where run_id=$1", [idle.run])).rows[0].n, 0);
});
await ok("push throttled under 3 s", async () => {
  const r = await rig("0", { runStatus: "em_rota", n: 1 });
  await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(1, 1, 5)]));
  await rejects(() => rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(2, 2, 4)])), "LOCATION_THROTTLED");
  await root();
  await db.query("update courier_devices set last_push_at=now()-interval '4 seconds' where id=$1", [r.dev]);
  assert.equal((await rpc("courier_push_locations", r.tok, r.run, JSON.stringify([pt(2, 2, 4)]))).accepted, 1);
});
await ok("push rejected on essencial", async () => {
  await setBilling(a, "essencial", "ativo");
  const e = await rig("a1", { runStatus: "em_rota", n: 1 });
  await rejects(() => rpc("courier_push_locations", e.tok, e.run, JSON.stringify([pt(1, 1, 5)])), "TRACKING_NOT_IN_PLAN");
  assert.equal((await db.query("select count(*)::int n from courier_locations where run_id=$1", [e.run])).rows[0].n, 0);
  // essencial still delivers
  await rpc("courier_finish_order", e.tok, e.orders[0], "entregue", null);
  await setBilling(a, "profissional", "cortesia");
});
await ok("courier RPCs are service_role only", async () => {
  for (const role of ["authenticated", "anon"]) {
    await root();
    await db.exec(`set role ${role}`);
    await rejects(() => rpc("courier_me", hex("1")), "permission denied");
    await rejects(() => rpc("courier_pair", "123456", hex("1"), hex("1"), "web"), "permission denied");
  }
  await root();
});

// ---- Task 4: live view, settlement, purge ----
const DAY = "2026-03-10";
async function setRules(fromCash, paidFailed) {
  await root();
  await db.query("update restaurants set courier_fee_from_cash=$2,courier_paid_failed_runs=$3 where id=$1", [a, fromCash, paidFailed]);
}
// delivered/failed orders of one courier on DAY (restaurant tz America/Sao_Paulo, UTC-3)
async function seedDay(c, { fee = 600, cash = [5000, 4000], card = [3000], failed = 1, at = "12:00:00-03" } = {}) {
  await root();
  const run = (await db.query("insert into delivery_runs(restaurant_id,courier_id,status,started_at,finished_at) values($1,$2,'concluida',now(),now()) returning id", [a, c])).rows[0].id;
  const put = async (total, pay, status) => {
    const o = await order({ run, fee, status });
    await root();
    await db.query("update orders set total_cents=$2,payment_method=$3,out_at=$5::timestamptz,delivered_at=case when $4='entregue' then $5::timestamptz end where id=$1", [o, total, pay, status, `${DAY} ${at}`]);
    if (status === "cancelado")
      await db.query("insert into order_status_events(restaurant_id,order_id,status,reason,created_at) values($1,$2,'cancelado','cliente ausente',$3::timestamptz)", [a, o, `${DAY} ${at}`]);
    return o;
  };
  for (const t of cash) await put(t, "dinheiro", "entregue");
  for (const t of card) await put(t, "cartao", "entregue");
  for (let i = 0; i < failed; i++) await put(2000, "dinheiro", "cancelado");
}
const courierFee = async (name, fee = 600) => {
  await root();
  return (await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,$2,$3) returning id", [a, name, fee])).rows[0].id;
};
const summaryOf = async (c, day = DAY) => (await rpc("courier_day_summary", a, day)).find((x) => x.courier_id === c);

await ok("settlement four rule combinations", async () => {
  await setBilling(a, "profissional", "cortesia");
  const c = await courierFee("Acerto4");
  await seedDay(c);
  await login(ownerA);
  const cases = [
    [false, false, 1800, 9000],
    [true, false, 1800, 7200],
    [true, true, 2400, 6600],
    [false, true, 2400, 9000],
  ];
  for (const [fc, pf, fees, ret] of cases) {
    await setRules(fc, pf);
    await login(ownerA);
    const s = await summaryOf(c);
    assert.equal(s.deliveries, 3);
    assert.equal(s.failed_runs, 1);
    assert.equal(s.fee_per_delivery_cents, 600);
    assert.equal(s.cash_received_cents, 9000);
    assert.equal(s.fees_cents, fees, `fees ${fc}/${pf}`);
    assert.equal(s.cash_to_return_cents, ret, `return ${fc}/${pf}`);
    assert.equal(s.settled, false);
    assert.equal(s.settlement_id, null);
  }
  // settle with the last rules (false,true): stored rules survive a later rule change
  const id = await rpc("settle_courier_day", a, c, DAY);
  await setRules(true, false);
  await login(ownerA);
  const done = await summaryOf(c);
  assert.equal(done.settled, true);
  assert.equal(done.settlement_id, id);
  assert.deepEqual([done.fees_cents, done.cash_to_return_cents], [2400, 9000]);
  const st = await get("courier_settlements", id);
  assert.deepEqual([st.fee_from_cash, st.paid_failed_runs, st.failed_runs, st.deliveries], [false, true, 1, 3]);
  const fe = await get("finance_entries", st.finance_entry_id);
  assert.equal(fe.amount_cents, 2400);
  assert.equal(fe.category, "entregadores");
  assert.equal(fe.kind, "expense");
  assert.equal(fe.description, "Entregador Acerto4 10/03");
  assert.equal(String(fe.entry_date.toISOString?.().slice(0, 10) ?? fe.entry_date), DAY);
  assert.equal(String(fe.paid_at.toISOString?.().slice(0, 10) ?? fe.paid_at), DAY);
  await setRules(false, true);
});
await ok("negative return when fees exceed cash", async () => {
  await setRules(true, true);
  const c = await courierFee("Negativo");
  await seedDay(c, { cash: [1000], card: [3000, 3000], failed: 0 });
  await login(ownerA);
  const s = await summaryOf(c);
  assert.equal(s.fees_cents, 1800);
  assert.equal(s.cash_to_return_cents, -800);
  await rpc("settle_courier_day", a, c, DAY);
  assert.equal((await summaryOf(c)).cash_to_return_cents, -800);
  await setRules(false, true);
});
await ok("no finance entry when fees are 0", async () => {
  const c = await courierFee("Gratis", 0);
  await seedDay(c, { fee: 0, cash: [2000], card: [], failed: 0 });
  await login(ownerA);
  const before = (await db.query("select count(*)::int n from finance_entries where restaurant_id=$1", [a])).rows[0].n;
  const id = await rpc("settle_courier_day", a, c, DAY);
  const st = await get("courier_settlements", id);
  assert.equal(st.finance_entry_id, null);
  assert.equal(st.fees_cents, 0);
  assert.equal((await db.query("select count(*)::int n from finance_entries where restaurant_id=$1", [a])).rows[0].n, before);
});
await ok("second settle ALREADY_SETTLED, undo removes entry", async () => {
  const c = await courierFee("Dupla");
  await seedDay(c, { cash: [5000], card: [], failed: 0 });
  await login(ownerA);
  const id = await rpc("settle_courier_day", a, c, DAY);
  await rejects(() => rpc("settle_courier_day", a, c, DAY), "ALREADY_SETTLED");
  const st = await get("courier_settlements", id);
  assert.ok(await get("finance_entries", st.finance_entry_id));
  await login(staffA);
  await rejects(() => rpc("undo_courier_settlement", a, id), "FORBIDDEN");
  await rejects(() => rpc("settle_courier_day", a, c, "2026-03-11"), "FORBIDDEN");
  await rejects(() => rpc("courier_day_summary", a, DAY), "FORBIDDEN");
  await login(ownerA);
  await rpc("undo_courier_settlement", a, id);
  assert.equal(await get("courier_settlements", id), undefined);
  assert.equal(await get("finance_entries", st.finance_entry_id), undefined);
  assert.equal((await summaryOf(c)).settled, false);
  const again = await rpc("settle_courier_day", a, c, DAY);
  assert.notEqual(again, id);
});
await ok("day uses delivered_at local date", async () => {
  const c = await courierFee("Noite");
  await seedDay(c, { cash: [1000], card: [], failed: 0, at: "23:50:00-03" }); // 02:50Z next day
  await login(ownerA);
  assert.equal((await summaryOf(c, DAY)).deliveries, 1);
  assert.equal((await summaryOf(c, "2026-03-11")).deliveries, 0);
});
await ok("live hides other restaurants and requires profissional", async () => {
  const b = otherRest;
  await root();
  await db.query("insert into couriers(restaurant_id,name,fee_cents) values($1,'Outro Rest',500)", [b]);
  await db.query("update restaurants set location_lat=-23.5,location_lng=-46.6 where id=$1", [a]);
  const r = await rig("c1", { runStatus: "em_rota", n: 2 });
  await db.query("update couriers set last_lat=-23.51,last_lng=-46.61,last_seen_at=now() where id=$1", [r.c]);
  await db.query("update orders set estimate_minutes=30 where id=$1", [r.orders[0]]);
  // 600 points, one run: trail is capped at 500, plus one old point (>24 h) that must be dropped
  await db.query("insert into courier_locations(run_id,restaurant_id,courier_id,lat,lng,recorded_at) select $1,$2,$3,-23+i/10000.0,-46,now()-interval '1 hour'+i*interval '1 second' from generate_series(1,600) i", [r.run, a, r.c]);
  await db.query("insert into courier_locations(run_id,restaurant_id,courier_id,lat,lng,recorded_at) values($1,$2,$3,1,1,now()-interval '25 hours')", [r.run, a, r.c]);
  await login(staffA);
  const live = await rpc("couriers_live", a);
  assert.deepEqual(live.restaurant, { lat: -23.5, lng: -46.6 });
  assert.ok(!live.couriers.some((x) => x.name === "Outro Rest"));
  const mine = live.couriers.find((x) => x.id === r.c);
  assert.equal(mine.run.id, r.run);
  assert.equal(mine.run.status, "em_rota");
  assert.equal(mine.run.orders.length, 2);
  // Two orders created in the same millisecond tie on created_at and then sort by uuid: look it up by id.
  assert.equal(mine.run.orders.find((o) => o.id === r.orders[0]).estimate_minutes, 30);
  assert.ok("zone_name" in mine.run.orders[0] && "delivery_issue" in mine.run.orders[0] && mine.run.orders[0].number);
  assert.ok(live.couriers.some((x) => x.run === null));
  const trail = live.trails.find((t) => t.run_id === r.run);
  assert.ok(trail.points.length <= 500 && trail.points.length > 250);
  assert.ok(!trail.points.some((p) => p[0] === 1));
  assert.deepEqual(trail.points[0], [-23 + 1 / 10000, -46]);
  await rejects(() => rpc("couriers_live", b), "FORBIDDEN");
  await anon();
  await rejects(() => rpc("couriers_live", a), "permission denied");
  await setBilling(a, "essencial", "ativo");
  await login(ownerA);
  await rejects(() => rpc("couriers_live", a), "PLAN_REQUIRED");
  await rejects(() => rpc("courier_day_summary", a, DAY), "PLAN_REQUIRED");
  await rejects(() => rpc("settle_courier_day", a, r.c, DAY), "PLAN_REQUIRED");
  await setBilling(a, "profissional", "cortesia");
});
await ok("purge deletes only older than 30 days", async () => {
  const r = await rig("c2", { runStatus: "em_rota", n: 1 });
  await root();
  await db.query("delete from courier_locations");
  await db.query("insert into courier_locations(run_id,restaurant_id,courier_id,lat,lng,recorded_at,received_at) values($1,$2,$3,1,1,now(),now()-interval '31 days'),($1,$2,$3,2,2,now(),now()-interval '29 days'),($1,$2,$3,3,3,now(),now())", [r.run, a, r.c]);
  for (const role of ["authenticated", "anon"]) {
    await root();
    await db.exec(`set role ${role}`);
    await rejects(() => rpc("purge_courier_locations"), "permission denied");
  }
  await root();
  await db.exec("set role service_role");
  assert.equal(await rpc("purge_courier_locations"), 1);
  await root();
  assert.deepEqual((await db.query("select lat from courier_locations order by lat")).rows.map((x) => x.lat), [2, 3]);
});

await root();
console.log(`${count} courier DB tests passed`);
