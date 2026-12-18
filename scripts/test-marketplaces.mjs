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
