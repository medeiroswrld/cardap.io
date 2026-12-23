import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const pix = loader()("src/lib/pix.ts");

test("matches the Banco Central reference payload", () => {
  assert.equal(
    pix.pixPayload({ key: "123e4567-e12b-12d1-a456-426655440000", name: "Fulano de Tal", city: "BRASILIA", txid: "***" }),
    "00020126580014br.gov.bcb.pix0136123e4567-e12b-12d1-a456-4266554400005204000053039865802BR5913Fulano de Tal6008BRASILIA62070503***63041D3D",
  );
});

test("adds the exact amount and the order txid", () => {
  const code = pix.pixPayload({ key: "chave@casa.com", name: "Capi Burguer", city: "Curitiba", amountCents: 6300, txid: pix.orderTxid(42) });
  assert.ok(code.includes("540563.00"));
  assert.ok(code.includes("0505PED42"));
  assert.equal(code.slice(-4), pix.crc16(code.slice(0, -4)));
});

test("removes accents and cuts name and city to the limits", () => {
  assert.equal(pix.pixText("  São José dos Pinhais ", 15), "Sao Jose dos Pi");
  assert.equal(pix.pixText("Pão & Cia Lanchonete Ltda ME", 25), "Pao  Cia Lanchonete Ltda");
  const code = pix.pixPayload({ key: "k", name: "Açaí", city: "Maringá", amountCents: 100, txid: "PED1" });
  assert.ok(code.includes("5904Acai6007Maringa"));
});

test("receipt link opens WhatsApp with the order and amount", () => {
  const link = pix.pixReceiptLink({ phone: "(41) 99131-4989", number: 42, totalCents: 6300, restaurantName: "Capi Burguer" });
  assert.ok(link.startsWith("https://wa.me/5541991314989?text="));
  const text = decodeURIComponent(link.split("text=")[1]);
  assert.match(text, /Pedido #42 no Capi Burguer/);
  assert.match(text, /R\$\s63,00/);
  assert.equal(pix.pixReceiptLink({ phone: "5541991314989", number: 1, totalCents: 1, restaurantName: "x" }).startsWith("https://wa.me/5541991314989"), true);
  assert.equal(pix.pixReceiptLink({ phone: "123", number: 1, totalCents: 1, restaurantName: "x" }), null);
});

test("normalizePixKey cleans each key type or returns null", () => {
  const n = pix.normalizePixKey;
  assert.equal(n("telefone", "(41) 99131-4989"), "+5541991314989");
  assert.equal(n("telefone", "+55 41 99131-4989"), "+5541991314989");
  assert.equal(n("telefone", "123"), null);
  assert.equal(n("cnpj", "12.345.678/0001-95"), "12345678000195");
  assert.equal(n("cnpj", "1234"), null);
  assert.equal(n("cpf", "123.456.789-09"), "12345678909");
  assert.equal(n("cpf", "123.456.789-0"), null);
  assert.equal(n("email", " Loja@Casa.com "), "loja@casa.com");
  assert.equal(n("email", "sem-arroba"), null);
  assert.equal(n("aleatoria", " 123E4567-E12B-12D1-A456-426655440000 "), "123e4567-e12b-12d1-a456-426655440000");
  assert.equal(n("aleatoria", "abc"), null);
});

test("guessPixKeyType guesses from the stored value", () => {
  assert.equal(pix.guessPixKeyType("+5541991314989"), "telefone");
  assert.equal(pix.guessPixKeyType("loja@casa.com"), "email");
  assert.equal(pix.guessPixKeyType("12345678909"), "cpf");
  assert.equal(pix.guessPixKeyType("12345678000195"), "cnpj");
  assert.equal(pix.guessPixKeyType("123e4567-e12b-12d1-a456-426655440000"), "aleatoria");
});

// The automatic Pix on the screens (orders.pix_state, migration 030).
const load = loader();
const states = load("src/lib/pix-state.ts");
const { staffPaymentLabel } = load("src/lib/order-flow.ts");
const { boardNextAction } = load("src/lib/order-board.ts");
const { newsIds } = load("src/lib/order-alerts.ts");
const online = load("src/lib/online-order.ts");
const ALL = ["criando", "pendente", "manual", "pago", "divergente", "pago_cancelado", "cancelar", "cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"];
const order = (status, pix_state) => ({ id: `${status}/${pix_state}`, status, pix_state, fulfillment: "retirada" });

test("an order waiting for its automatic Pix is not news: it chimes when paid or when someone is needed", () => {
  const news = newsIds([
    order("aguardando_pagamento", "criando"),
    order("aguardando_pagamento", "pendente"),
    order("cancelado", "cancelar"),
    order("cancelado", "cancelado"),
    order("aguardando_pagamento", null),
    order("aguardando_pagamento", undefined),
    order("aguardando_pagamento", "manual"),
    order("aguardando_pagamento", "divergente"),
    order("recebido", "pago"),
    order("recebido", "cancelado"),
    order("cancelado", "pago_cancelado"),
    order("aguardando_aceite", null),
  ]);
  assert.deepEqual(news, [
    "aguardando_pagamento/null",
    "aguardando_pagamento/undefined",
    "aguardando_pagamento/manual",
    "aguardando_pagamento/divergente",
    "recebido/pago",
    "recebido/cancelado",
    "cancelado/pago_cancelado",
    "aguardando_aceite/null",
  ]);
});

test("the board only offers to confirm by hand a Pix that does not confirm itself", () => {
  const label = (state) => boardNextAction(order("aguardando_pagamento", state))?.label ?? null;
  assert.equal(label(null), "Pix recebido");
  assert.equal(label(undefined), "Pix recebido");
  assert.equal(label("manual"), "Pix recebido");
  assert.equal(label("divergente"), "Confirmar pedido");
  assert.equal(label("criando"), null);
  assert.equal(label("pendente"), null);
  assert.equal(boardNextAction(order("recebido", "pago")).label, "Iniciar preparo");
  assert.deepEqual(ALL.filter(states.cancelRefunds), ["pago", "divergente"]);
});

test("the team reads the Pix as paid as soon as the money is in, even on a cancelled order", () => {
  const label = (state, ...statuses) => staffPaymentLabel("pix", statuses.map((status) => ({ status })), state);
  assert.equal(label("pendente", "aguardando_pagamento"), "Pix (aguardando pagamento)");
  assert.equal(label("divergente", "aguardando_pagamento"), "Pix (pago pelo cardápio)");
  assert.equal(label("pago_cancelado", "aguardando_pagamento", "cancelado"), "Pix (pago pelo cardápio)");
  assert.equal(label("devolvido", "aguardando_pagamento", "cancelado"), "Pix (pago pelo cardápio)");
  assert.equal(label("cancelado", "aguardando_pagamento", "cancelado"), "Pix (não pago)");
  assert.equal(label("cancelado", "aguardando_pagamento", "recebido"), "Pix (pago pelo cardápio)"); // confirmed by hand
  const link = online.whatsappConfirmationLink({
    number: 7, customer_name: "Ana", customer_phone: "11988887777", fulfillment: "retirada", total_cents: 3000, payment_method: "pix",
    change_for_cents: null, items: [], restaurantName: "Casa X", pix_state: "divergente", order_status_events: [{ status: "aguardando_pagamento" }],
  });
  assert.match(new URL(link).searchParams.get("text"), /Pix \(pago pelo cardápio\)/);
});

test("money that has to come back is always explained, to the team and to the customer", () => {
  const total = "R$ 32,00";
  const team = (status, state) => states.pixTeamNote(order(status, state), total);
  const customer = (status, state) => states.pixCustomerNote(order(status, state), total);
  for (const state of ["pago_cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"]) {
    assert.ok(team("cancelado", state).text.includes(total), state);
    assert.ok(customer("cancelado", state).text.includes(total), state);
  }
  // The restaurant's turn: the card stands out and the customer gets a way to talk to it.
  for (const state of states.PIX_PROBLEMS) {
    assert.equal(team("cancelado", state).attention, true, state);
    assert.equal(customer("cancelado", state).help, true, state);
  }
  assert.equal(team("aguardando_pagamento", "divergente").attention, true);
  assert.equal(customer("aguardando_pagamento", "divergente").help, true);
  // Already decided: said, but asking for nothing.
  assert.equal(team("recebido", "divergente").attention, false);
  assert.doesNotMatch(team("recebido", "divergente").text, /confirme o pedido/);
  assert.equal(customer("recebido", "divergente"), null);
  // Returned by the restaurant in Mercado Pago's app while the order goes on: the team has to know.
  assert.equal(team("em_preparo", "devolvido").attention, true);
  assert.equal(team("cancelado", "devolvido").attention, false);
  // Nothing about the money to say.
  for (const state of [null, undefined, "criando", "pendente", "pago", "cancelar", "cancelado"]) {
    assert.equal(team("aguardando_pagamento", state), null, String(state));
    assert.equal(customer("aguardando_pagamento", state), null, String(state));
  }
  assert.match(team("aguardando_pagamento", "manual").text, /na sua chave/);
  assert.equal(team("recebido", "manual"), null);
});

test("a code that never comes is said on the card, with the usual cause", () => {
  assert.equal(states.pixWaitingNote("pendente", 12), "Confirma sozinho assim que o cliente pagar.");
  assert.equal(states.pixWaitingNote("criando", 0), "Gerando o código do Pix…");
  assert.match(states.pixWaitingNote("criando", 1), /chave Pix cadastrada/);
});

test("help link opens WhatsApp about the order, without asking for a receipt", () => {
  const link = pix.pixHelpLink({ phone: "(41) 99131-4989", number: 42, totalCents: 6300, restaurantName: "Capi Burguer" });
  assert.ok(link.startsWith("https://wa.me/5541991314989?text="));
  const text = new URL(link).searchParams.get("text");
  assert.match(text, /pedido #42 no Capi Burguer/);
  assert.doesNotMatch(text, /comprovante/i);
  assert.equal(pix.pixHelpLink({ phone: "123", number: 1, totalCents: 1, restaurantName: "x" }), null);
});
