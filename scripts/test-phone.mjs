import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const { normalizePhone, phoneForOrder, PHONE_MESSAGE } = loader()("src/lib/phone.ts");
const { orderPayload } = loader()("src/lib/order-payload.ts");

test("formats customers type or paste become DDD + number", () => {
  for (const [typed, digits] of [
    ["(15) 99999-9999", "15999999999"],
    ["15999999999", "15999999999"],
    ["+55 15 99999-9999", "15999999999"],
    ["+5515999999999", "15999999999"],
    ["55 (15) 99999-9999", "15999999999"],
    ["015 99999-9999", "15999999999"],
    ["(015) 99999-9999", "15999999999"],
    ["+55 15 3333-4444", "1533334444"],
    ["(55) 99999-9999", "55999999999"],
    ["55 3333-4444", "5533334444"],
  ]) {
    assert.equal(phoneForOrder(typed), digits, typed);
    assert.equal(normalizePhone(typed), digits, typed);
  }
});

test("every accepted phone passes the server order schema", () => {
  const base = {
    key: crypto.randomUUID(), fulfillment: "retirada", payment_method: "pix", change_for_cents: null,
    name: "Ana", marketing_consent: false,
    items: [{ product_id: crypto.randomUUID(), quantity: 1, expected_price: 100, note: "" }],
  };
  for (const typed of ["+55 15 99999-9999", "015 99999-9999", "(55) 99999-9999", "15 3333-4444"])
    assert.ok(orderPayload.safeParse({ ...base, phone: phoneForOrder(typed) }).success, typed);
});

test("a number without DDD or too short gets a clear message", () => {
  for (const typed of ["99999-9999", "3333-4444", "123", ""])
    assert.throws(() => phoneForOrder(typed), { message: PHONE_MESSAGE }, typed);
});

test("table orders may leave name and WhatsApp blank; pickup still needs both", () => {
  const item = { product_id: "00000000-0000-4000-8000-000000000001", quantity: 1, expected_price: 100, note: "" };
  const table = { key: "00000000-0000-4000-8000-000000000002", table_id: "00000000-0000-4000-8000-000000000003", marketing_consent: false, items: [item] };
  const blank = orderPayload.safeParse(table);
  assert.ok(blank.success);
  assert.equal(blank.data.name, "");
  assert.equal(blank.data.phone, "");
  assert.ok(orderPayload.safeParse({ ...table, name: "A", phone: "15999999999" }).success);
  assert.ok(!orderPayload.safeParse({ ...table, phone: "123" }).success, "a typed WhatsApp must be valid");
  const pickup = { ...table, table_id: undefined, fulfillment: "retirada", payment_method: "pix" };
  delete pickup.table_id;
  assert.ok(!orderPayload.safeParse(pickup).success);
  assert.ok(orderPayload.safeParse({ ...pickup, name: "Ana", phone: "15999999999" }).success);
});

test("courier contact: platform localizer shown apart, links use only the number", () => {
  const { contactPhone } = loader()("src/lib/phone.ts");
  assert.deepEqual(contactPhone("0800 705 0505 ID: 12345678"), { tel: "08007050505", whatsapp: null, localizer: "12345678" });
  assert.deepEqual(contactPhone("(11) 98888-7777 ID: 42"), { tel: "+5511988887777", whatsapp: "5511988887777", localizer: "42" });
  // Own orders: unchanged links.
  assert.deepEqual(contactPhone("11988887777"), { tel: "+5511988887777", whatsapp: "5511988887777", localizer: null });
  assert.deepEqual(contactPhone(""), { tel: null, whatsapp: null, localizer: null });
});
