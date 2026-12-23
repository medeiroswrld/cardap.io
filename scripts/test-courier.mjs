import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const load = loader();
const c = load("src/lib/courier.ts");
const flow = load("src/lib/order-flow.ts");
const norm = (s) => s.replace(/\u00a0/g, " ");

const T0 = "2026-12-17T12:00:00.000Z";
const at = (min) => new Date(new Date(T0).getTime() + min * 60000);
const order = (over = {}) => ({
  id: "o1", number: 104, status: "saiu_para_entrega", created_at: T0, estimate_minutes: 40,
  out_at: at(20).toISOString(), delivery_issue: null, zone_name: "Centro", ...over,
});

test("expectedBy uses created_at + estimate", () => {
  assert.equal(c.expectedBy({ created_at: T0, estimate_minutes: 40 }).toISOString(), at(40).toISOString());
  assert.equal(c.expectedBy({ created_at: T0, estimate_minutes: null }), null);
});

test("late only when out and past expected", () => {
  assert.equal(c.isLate(order(), at(41)), true);
  assert.equal(c.isLate(order(), at(40)), false);
  assert.equal(c.isLate(order({ status: "pronto" }), at(90)), false);
  assert.equal(c.isLate(order({ estimate_minutes: null }), at(90)), false);
});

test("no signal after 3 min only em_rota", () => {
  const seen = at(0).toISOString();
  assert.equal(c.isNoSignal(seen, "em_rota", at(3.5)), true);
  assert.equal(c.isNoSignal(seen, "em_rota", at(2)), false);
  assert.equal(c.isNoSignal(seen, "atribuida", at(30)), false);
  assert.equal(c.isNoSignal(null, "em_rota", at(30)), true);
});

test("alertsFor lists late, no signal and problem", () => {
  const courier = {
    id: "c1", name: "Rui Silva", last_lat: 1, last_lng: 2, last_seen_at: at(0).toISOString(),
    run: { id: "r1", status: "em_rota", started_at: at(20).toISOString(), orders: [order(), order({ id: "o2", number: 107, delivery_issue: "Cliente ausente", estimate_minutes: 200 })] },
  };
  assert.deepEqual(c.alertsFor(courier, at(45)), [
    { kind: "atrasado", courierId: "c1", orderId: "o1" },
    { kind: "problema", courierId: "c1", orderId: "o2" },
    { kind: "sem_sinal", courierId: "c1" },
  ]);
  assert.deepEqual(c.alertsFor({ ...courier, run: null }, at(45)), []);
});

test("settlement text positive and negative", () => {
  const base = { deliveries: 8, fees_cents: 4800, cash_received_cents: 23000, cash_to_return_cents: 18200, fee_per_delivery_cents: 600 };
  assert.equal(norm(c.settlementText(base)), "8 entregas × R$ 6,00 = R$ 48,00 · dinheiro recebido R$ 230,00 · devolver R$ 182,00");
  assert.equal(norm(c.settlementText({ ...base, deliveries: 1, fees_cents: 600, cash_received_cents: 0, cash_to_return_cents: -600 })),
    "1 entrega × R$ 6,00 = R$ 6,00 · dinheiro recebido R$ 0,00 · pagar ao motoboy R$ 6,00");
});

test("whatsapp link encodes numbers and zones", () => {
  const url = c.dispatchWhatsAppLink("(15) 99999-1234", "Rui Silva", [{ number: 104, zone_name: "Centro" }, { number: 107, zone_name: "Vila Nova" }, { number: 109, zone_name: null }]);
  assert.ok(url.startsWith("https://wa.me/5515999991234?text="));
  assert.equal(decodeURIComponent(url.split("text=")[1]), "Olá Rui, nova saída: #104 Centro, #107 Vila Nova, #109. Abra o app Fome Play Entregador.");
});

test("normalizePoints caps 50 and drops invalid", () => {
  const ok = { lat: -23.5, lng: -47.4, accuracy_m: 12, recorded_at: "2026-12-17T12:00:00Z" };
  assert.deepEqual(c.normalizePoints([ok, { lat: 91, lng: 0, recorded_at: ok.recorded_at }, { lat: 0, lng: 181, recorded_at: ok.recorded_at }]), [ok]);
  assert.deepEqual(c.normalizePoints([{ lat: 1, lng: 2, recorded_at: ok.recorded_at }]), [{ lat: 1, lng: 2, accuracy_m: null, recorded_at: ok.recorded_at }]);
  assert.deepEqual(c.normalizePoints([null, "x", 3, { lat: "1", lng: 2, recorded_at: ok.recorded_at }, { lat: 1, lng: NaN, recorded_at: ok.recorded_at }, { lat: 1, lng: 2, recorded_at: "nope" }, { lat: 1, lng: 2 }]), []);
  assert.equal(c.normalizePoints(Array.from({ length: 80 }, () => ok)).length, 50);
  assert.deepEqual(c.normalizePoints("x"), []);
  assert.deepEqual(c.normalizePoints(undefined), []);
});

test("tracking hides courier after delivery", () => {
  const courier = { name: "Rui Silva", last_lat: -23.5, last_lng: -47.4, last_seen_at: T0 };
  const input = { status: "saiu_para_entrega", runStatus: "em_rota", plan: "profissional", courier };
  assert.deepEqual(c.courierForCustomer(input), { first_name: "Rui", lat: -23.5, lng: -47.4, last_seen_at: T0 });
  assert.equal(c.courierForCustomer({ ...input, plan: "agencia" }).first_name, "Rui");
  assert.equal(c.courierForCustomer({ ...input, status: "entregue" }), null);
  assert.equal(c.courierForCustomer({ ...input, status: "pronto" }), null);
  assert.equal(c.courierForCustomer({ ...input, runStatus: "atribuida" }), null);
  assert.equal(c.courierForCustomer({ ...input, runStatus: null }), null);
  assert.equal(c.courierForCustomer({ ...input, plan: "essencial" }), null);
  assert.equal(c.courierForCustomer({ ...input, courier: null }), null);
  assert.equal(c.courierForCustomer({ ...input, courier: { ...courier, last_lat: null } }), null);
  assert.equal(c.courierForCustomer({ ...input, courier: { ...courier, last_seen_at: null } }), null);
});

test("order flow: cancel from pronto, return to store only when out", () => {
  assert.equal(flow.canCancel("pronto"), true);
  assert.equal(flow.canCancel("entregue"), false);
  assert.equal(flow.canReturnToStore("saiu_para_entrega"), true);
  assert.equal(flow.canReturnToStore("pronto"), false);
});

test("bearer parsing rejects missing/short tokens", () => {
  const auth = load("src/lib/courier-auth.ts");
  const token = "A".repeat(43);
  assert.equal(auth.parseBearer(`Bearer ${token}`), token);
  assert.equal(auth.parseBearer(null), null);
  assert.equal(auth.parseBearer(""), null);
  assert.equal(auth.parseBearer("Bearer "), null);
  assert.equal(auth.parseBearer(`Bearer ${"A".repeat(42)}`), null);
  assert.equal(auth.parseBearer(`Bearer ${"A".repeat(44)}`), null);
  assert.equal(auth.parseBearer(`Bearer ${"A".repeat(42)}!`), null);
  assert.equal(auth.parseBearer(`Basic ${token}`), null);
  assert.equal(auth.parseBearer(token), null);
});

const board = load("src/lib/order-board.ts");
const bo = (over = {}) => ({ id: "a", status: "pronto", fulfillment: "entrega", run_id: null, run_status: null, courier_id: null, ...over });

test("board: despachar needs a ready delivery order without run and an active courier", () => {
  const active = [{ active: true }];
  assert.equal(board.canDispatch(bo(), active), true);
  assert.equal(board.canDispatch(bo(), [{ active: false }]), false);
  assert.equal(board.canDispatch(bo(), []), false);
  assert.equal(board.canDispatch(bo({ fulfillment: "retirada" }), active), false);
  assert.equal(board.canDispatch(bo({ status: "em_preparo" }), active), false);
  assert.equal(board.canDispatch(bo({ run_id: "r1" }), active), false);
});

test("board: candidates are other ready delivery orders without run", () => {
  const list = [bo({ id: "a" }), bo({ id: "b" }), bo({ id: "c", run_id: "r" }), bo({ id: "d", fulfillment: "mesa" }), bo({ id: "e", status: "recebido" })];
  assert.deepEqual(board.dispatchCandidates(list, "a").map((o) => o.id), ["b"]);
  assert.deepEqual(board.dispatchCandidates([bo()], "a"), []);
});

test("board: busy couriers are those with an open run", () => {
  const list = [
    bo({ id: "a", run_id: "r1", run_status: "atribuida", courier_id: "c1" }),
    bo({ id: "b", run_id: "r2", run_status: "em_rota", courier_id: "c2" }),
    bo({ id: "c", run_id: "r3", run_status: "concluida", courier_id: "c3" }),
  ];
  assert.deepEqual([...board.busyCourierIds(list)].sort(), ["c1", "c2"]);
});

test("board: unassign only while atribuida", () => {
  assert.equal(board.canUnassign(bo({ run_id: "r", run_status: "atribuida" })), true);
  assert.equal(board.canUnassign(bo({ run_id: "r", run_status: "em_rota", status: "saiu_para_entrega" })), false);
  assert.equal(board.canUnassign(bo()), false);
});

test("board: alerts for a card include the courier's no signal", () => {
  const alerts = [
    { kind: "atrasado", courierId: "c1", orderId: "a" },
    { kind: "problema", courierId: "c1", orderId: "b" },
    { kind: "sem_sinal", courierId: "c1" },
    { kind: "sem_sinal", courierId: "c9" },
  ];
  const live = { courier_id: "c1", run_id: "r1", status: "saiu_para_entrega" };
  assert.deepEqual(board.alertsForOrder(alerts, { id: "a", ...live }), ["atrasado", "sem_sinal"]);
  assert.deepEqual(board.alertsForOrder(alerts, { id: "b", ...live }), ["problema", "sem_sinal"]);
  assert.deepEqual(board.alertsForOrder(alerts, { id: "p", ...live, status: "pronto" }), ["sem_sinal"]);
  assert.deepEqual(board.alertsForOrder(alerts, { id: "z", courier_id: null }), []);
  // finished or returned orders of the same courier never carry the no-signal tag
  assert.deepEqual(board.alertsForOrder(alerts, { id: "d", ...live, status: "entregue" }), []);
  assert.deepEqual(board.alertsForOrder(alerts, { id: "r", courier_id: "c1", run_id: null, status: "pronto" }), []);
});

test("board: new transitions", () => {
  assert.equal(flow.canCancel("pronto"), true);
  assert.equal(flow.canReturnToStore("saiu_para_entrega"), true);
  assert.equal(flow.canReturnToStore("pronto"), false);
});

test("needsRefit flags a courier near or outside the view", () => {
  const box = { south: 0, west: 0, north: 10, east: 10 };
  assert.equal(c.needsRefit(box, [{ lat: 5, lng: 5 }]), false);
  assert.equal(c.needsRefit(box, [{ lat: 5, lng: 10.5 }]), true);
  assert.equal(c.needsRefit(box, [{ lat: 9.8, lng: 5 }]), true);
  assert.equal(c.needsRefit(box, []), false);
});

test("bestEffort yields null and reports the error instead of throwing", async () => {
  const seen = [];
  assert.equal(await c.bestEffort(async () => { throw new Error("billing down"); }, (e) => seen.push(e.message)), null);
  assert.deepEqual(seen, ["billing down"]);
  assert.deepEqual(await c.bestEffort(async () => ({ ok: 1 }), () => seen.push("no")), { ok: 1 });
  assert.equal(seen.length, 1);
});

test("chargeText: a Pix order is only paid when the menu payment was confirmed", () => {
  const o = (over = {}) => ({ payment_method: "pix", total_cents: 5400, change_for_cents: null, pix_paid: false, ...over });
  const text = (over) => norm(c.chargeText(o(over)));
  // The restaurant has no Pix key in the menu: the customer pays at the door.
  assert.equal(text(), "Cobrar R$ 54,00 no Pix");
  assert.equal(text({ pix_paid: true }), "Pix: já pago");
  assert.equal(text({ payment_method: "cartao" }), "Cobrar R$ 54,00 na maquininha");
  // Paid on the menu before the order went to the kitchen: the courier must never charge it again.
  assert.equal(text({ payment_method: "cartao_online" }), "Cartão: já pago pelo cardápio, não cobrar");
  assert.equal(text({ payment_method: "dinheiro" }), "Cobrar R$ 54,00 em dinheiro");
  assert.equal(
    text({ payment_method: "dinheiro", change_for_cents: 10000 }),
    "Cobrar R$ 54,00 em dinheiro (troco para R$ 100,00: levar R$ 46,00)",
  );
  // Platform cash can be less than the order total.
  assert.equal(
    text({ payment_method: "dinheiro", change_for_cents: 5000, cash_due_cents: 3000 }),
    "Cobrar R$ 30,00 em dinheiro (troco para R$ 50,00: levar R$ 20,00)",
  );
  assert.equal(text({ payment_method: "online" }), "Pago online na plataforma: não cobrar");
  assert.equal(text({ payment_method: null }), "Pagamento: no local");
});
