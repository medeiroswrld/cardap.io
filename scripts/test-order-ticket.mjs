import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const load = loader();
const ticket = load("src/lib/order-ticket.ts");

const order = {
  id: "o1",
  number: 42,
  status: "recebido",
  fulfillment: "entrega",
  created_at: "2026-11-11T22:30:00.000Z",
  customer_name: "Ana <script>",
  customer_phone: "11988887777",
  total_cents: 5700,
  delivery_fee_cents: 700,
  payment_method: "dinheiro",
  change_for_cents: 10000,
  estimate_minutes: 40,
  dining_tables: null,
  order_addresses: { zone_name: "Centro", street: "Rua A", number: "10", complement: "Apto 3", reference: "Portão azul" },
  order_items: [
    { product_name: "Burger", quantity: 2, unit_price_cents: 2500, note: "bem passado", removed_ingredients: ["cebola"], add_ons: [{ id: "x", name: "Bacon", price_cents: 300 }] },
  ],
};

test("ticket has number, address, items, choices, totals and change", () => {
  const html = ticket.ticketHtml(order, "Capi Burguer", 80, "America/Sao_Paulo");
  for (const text of ["PEDIDO #42", "ENTREGA · CENTRO", "Rua A, 10", "Apto 3", "Portão azul", "2x Burger", "SEM: cebola", "+ Bacon", "OBS: bem passado", "(11) 98888-7777", "Taxa de entrega", "Dinheiro", "19:30"])
    assert.ok(html.includes(text), text);
  assert.match(html, /TOTAL<\/span><span>R\$\s57,00/);
  assert.match(html, /levar R\$\s43,00/);
  assert.ok(html.includes("size:80mm auto"));
});

test("ticket escapes customer text", () => {
  const html = ticket.ticketHtml(order, "Casa", 58);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("Ana &lt;script&gt;"));
  assert.ok(html.includes("size:58mm auto"));
});

test("table ticket shows the table and no phone", () => {
  const html = ticket.ticketHtml(
    { ...order, fulfillment: "mesa", dining_tables: { number: 3 }, order_addresses: null, payment_method: null, change_for_cents: null, delivery_fee_cents: 0, total_cents: 5000 },
    "Casa",
    80,
  );
  assert.ok(html.includes("MESA 03"));
  assert.ok(!html.includes("Tel:"));
  assert.ok(!html.includes("Taxa de entrega"));
});

test("auto-print takes each received order once", () => {
  const printed = new Set(["a"]);
  const list = [
    { id: "a", status: "recebido" },
    { id: "b", status: "recebido" },
    { id: "c", status: "aguardando_aceite" },
    { id: "d", status: "em_preparo" },
  ];
  assert.deepEqual(ticket.ordersToPrint(list, printed).map((o) => o.id), ["b"]);
});

test("prepaid Pix orders do not say Pix na hora", () => {
  const pixOrder = { ...order, payment_method: "pix", change_for_cents: null };
  assert.ok(ticket.ticketHtml(pixOrder, "Casa", 80).includes("Pix na hora"));
  const prepaid = ticket.ticketHtml(
    { ...pixOrder, order_status_events: [{ status: "aguardando_pagamento" }, { status: "recebido" }] },
    "Casa",
    80,
  );
  assert.ok(prepaid.includes("Pix (pago pelo cardápio)"));
  assert.ok(!prepaid.includes("Pix na hora"));
  // Printed by hand before the payment, or after a cancellation for lack of payment.
  const printed = (...statuses) =>
    ticket.ticketHtml({ ...pixOrder, order_status_events: statuses.map((status) => ({ status })) }, "Casa", 80);
  assert.ok(printed("aguardando_pagamento").includes("Pix (aguardando pagamento)"));
  assert.ok(printed("aguardando_pagamento", "cancelado").includes("Pix (não pago)"));
});

test("ticket shows the coupon discount line and the items subtotal", () => {
  const html = ticket.ticketHtml({ ...order, total_cents: 5200, coupon_code: "BEM10", discount_cents: 500 }, "Casa", 80);
  assert.ok(html.includes("Desconto (BEM10)"));
  assert.match(html, /Subtotal<\/span><span>R\$\s50,00/);
  assert.match(html, /-R\$\s5,00/);
  assert.match(html, /TOTAL<\/span><span>R\$\s52,00/);
  assert.ok(!ticket.ticketHtml(order, "Casa", 80).includes("Desconto"));
});

test("platform ticket prints the badge, display id, schedule, item details and online payment", () => {
  const platform = {
    ...order,
    channel: "ifood",
    external_display_id: "4821",
    scheduled_for: "2026-12-20T23:30:00.000Z",
    payment_method: "online",
    change_for_cents: null,
    order_items: [
      { product_name: "Combo", quantity: 1, unit_price_cents: 3000, note: "", removed_ingredients: [], add_ons: [], details: "Coca 350ml; sem gelo <b>" },
    ],
  };
  const html = ticket.ticketHtml(platform, "Casa", 80, "America/Sao_Paulo");
  for (const text of ["PEDIDO #42", "IFOOD #4821", "AGENDADO PARA 20:30", "Coca 350ml; sem gelo &lt;b&gt;", "Pago online no iFood"])
    assert.ok(html.includes(text), text);
  assert.ok(!html.includes("<b>"));
  assert.ok(ticket.ticketHtml({ ...platform, channel: "99food", external_display_id: null }, "Casa", 80).includes("99FOOD"));
});

test("platform ticket prints the card brand, CPF, pickup code, notes and who pays each discount", () => {
  const platform = {
    ...order,
    channel: "ifood",
    external_display_id: "4821",
    total_cents: 4700,
    discount_cents: 1000,
    payment_method: "dinheiro",
    change_for_cents: 10000,
    external_info: {
      paymentDetail: "Dinheiro R$ 25,00 + Crédito VISA R$ 22,00",
      cashDueCents: 2500,
      document: "12345678909",
      pickupCode: "4321",
      deliveryNotes: "Deixar na portaria <b>",
      notes: "Mandar talheres",
      benefits: [{ label: "Desconto no pedido", valueCents: 1000, sponsors: [{ name: "iFood", valueCents: 600 }, { name: "Loja", valueCents: 400 }] }],
    },
  };
  const html = ticket.ticketHtml(platform, "Casa", 80);
  for (const text of [
    "OBS. ENTREGA: Deixar na portaria &lt;b&gt;",
    "Nota fiscal: CPF 123.456.789-09",
    "CÓDIGO DE COLETA: 4321",
    "OBS. PEDIDO: Mandar talheres",
    "Desconto no pedido",
    "Quem paga: iFood R$",
    "Dinheiro R$ 25,00 + Crédito VISA R$ 22,00",
  ])
    assert.ok(html.includes(text), text);
  // The change counts against the cash part only: 100,00 - 25,00.
  assert.match(html, /levar R\$\s75,00/);
  // An own order never reads external_info.
  const own = ticket.ticketHtml({ ...order, external_info: platform.external_info }, "Casa", 80);
  assert.ok(!own.includes("CPF") && !own.includes("COLETA"));
});

test("own-order ticket is unchanged by platform fields", () => {
  const before = ticket.ticketHtml(order, "Casa", 80, "America/Sao_Paulo");
  assert.equal(ticket.ticketHtml({ ...order, channel: "propria", external_display_id: null, scheduled_for: null }, "Casa", 80, "America/Sao_Paulo"), before);
  assert.ok(!before.includes("IFOOD"));
});
