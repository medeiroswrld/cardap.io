import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

// The automatic Pix and the card on the screens (orders.pix_state, migrations 030 and 031).
const load = loader();
const states = load("src/lib/pix-state.ts");
const { staffPaymentLabel } = load("src/lib/order-flow.ts");
const { boardNextAction } = load("src/lib/order-board.ts");
const { newsIds } = load("src/lib/order-alerts.ts");
const online = load("src/lib/online-order.ts");
const ALL = ["criando", "pendente", "recusado", "manual", "pago", "divergente", "pago_cancelado", "cancelar", "cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"];
const NOW = Date.parse("2026-12-23T20:00:00Z");
const order = (status, pix_state, minutes = 5) => ({
  id: `${status}/${pix_state}`,
  status,
  pix_state,
  fulfillment: "retirada",
  created_at: new Date(NOW - minutes * 60_000).toISOString(),
});

test("an order waiting for its automatic Pix is not news: it chimes when paid or when someone is needed", () => {
  const news = newsIds([
    order("aguardando_pagamento", "criando"),
    order("aguardando_pagamento", "pendente"),
    order("aguardando_pagamento", "recusado"),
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
  ], NOW);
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
  assert.equal(label("recusado"), null, "the customer may still try another card");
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
  const note = (state, minutes) => states.pixWaitingNote(order("aguardando_pagamento", state, minutes), NOW);
  assert.equal(note("pendente", 12), "Confirma sozinho assim que o cliente pagar.");
  assert.equal(note("criando", 0), "Gerando o código do Pix…");
  assert.match(note("criando", 1), /chave Pix cadastrada/);
});

test("nobody could tell whether it was paid: past its time, the order calls the team", () => {
  // The routine closes an unpaid order within a minute or two of its 30; later than that, Mercado Pago
  // stopped answering (or the authorization was lost).
  const news = (minutes) => newsIds([order("aguardando_pagamento", "pendente", minutes)], NOW).length;
  assert.deepEqual([0, 29, 32, 33, 600].map(news), [0, 0, 0, 1, 1]);
  assert.equal(newsIds([order("cancelado", "cancelado", 600)], NOW).length, 0);
  assert.match(states.pixWaitingNote(order("aguardando_pagamento", "pendente", 33), NOW), /não respondeu.*confirme à mão.*cancele/);
  assert.match(card({ pix_seconds_left: 0 }), /a confirmação chega em instantes/);
  assert.match(card({ pix_seconds_left: -181 }), /fale com o restaurante/);
  for (const left of [0, -181]) assert.doesNotMatch(card({ pix_seconds_left: left }), /Copiar código Pix|Pague R/);
});

test("on an order paid by card nobody reads about Pix, and a Pix one reads as it always did", () => {
  const total = "R$ 32,00";
  const byPix = (state) => ({ ...order("cancelado", state), payment_method: "pix" });
  assert.equal(states.pixTeamNote(byPix("pago_cancelado"), total).text, "O cliente pagou o Pix de R$ 32,00 depois do cancelamento.");
  assert.equal(states.pixTeamNote(byPix("resolvido"), total).text, "Pix de R$ 32,00 já resolvido com o cliente.");
  assert.equal(states.pixCustomerNote(byPix("pago_cancelado"), total).text, "O seu Pix de R$ 32,00 caiu depois que o pedido foi cancelado. O restaurante já foi avisado para devolver.");
  const byCard = (status, state, minutes) => ({ ...order(status, state, minutes), payment_method: "cartao_online" });
  for (const state of ["pago_cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"])
    for (const note of [states.pixTeamNote(byCard("cancelado", state), total), states.pixCustomerNote(byCard("cancelado", state), total)]) {
      assert.match(note.text, /cartão/, state);
      assert.ok(note.text.includes(total) && !/Pix/.test(note.text), state);
    }
  for (const note of [states.pixTeamNote, states.pixCustomerNote]) {
    const { text } = note(byCard("aguardando_pagamento", "divergente"), total);
    assert.ok(/cartão/.test(text) && !/Pix/.test(text), text);
  }
  assert.match(states.pixCustomerNote(byCard("cancelado", "devolvido"), total).text, /estornado.*fatura/);
  const waiting = (state, minutes) => states.pixWaitingNote(byCard("aguardando_pagamento", state, minutes), NOW);
  assert.equal(waiting("pendente", 5), "Confirma sozinho assim que o cliente pagar.");
  assert.match(waiting("criando", 5), /página do cartão/);
  assert.match(waiting("recusado", 5), /não passou.*outro cartão.*Pix/);
  assert.match(waiting("pendente", 33), /análise.*confirme à mão.*cancele/);
  assert.doesNotMatch(waiting("pendente", 33), /Pix/);
  assert.deepEqual([states.paymentNoun({ payment_method: "cartao_online" }), states.paymentNoun({ payment_method: "pix" })], ["pagamento", "Pix"]);
  const help = new URL(pix.pixHelpLink({ phone: "(41) 99131-4989", number: 42, totalCents: 6300, restaurantName: "Capi Burguer", card: true })).searchParams.get("text");
  assert.match(help, /pagamento no cartão de R\$\s63,00 do pedido #42 no Capi Burguer/);
});

// The card of the customer's page, as the browser first draws it.
const { PixPayment } = loader({ "@/lib/copy-text": {} })("src/components/pix-payment.tsx");
const card = (over) =>
  renderToStaticMarkup(
    createElement(PixPayment, {
      order: { ...order("aguardando_pagamento", "pendente"), total_cents: 5000, pix_code: "QR-DO-PEDIDO", pix_seconds_left: 1200, ...over },
    }),
  );

test("the customer only reads that it was paid when it was", () => {
  assert.match(card({}), /Copiar código Pix[\s\S]*QR-DO-PEDIDO/);
  assert.match(card({ status: "recebido", pix_state: "pago" }), /Pagamento recebido/);
  // The order was closed between the two reads of the route.
  for (const pix_state of ["cancelar", "cancelado"]) assert.doesNotMatch(card({ pix_state }), /recebido|cozinha|QR-DO-PEDIDO/, pix_state);
});

// The same screen when the order is paid by card: Mercado Pago's page, another try, or Pix instead.
const PAGE = "https://www.mercadopago.com.br/checkout/v1/redirect?order_id=ORD1";
const { CardPayment } = loader({ "@/lib/client-api": {}, "@/lib/copy-text": {} })("src/components/card-payment.tsx");
const cardScreen = (over, returned = false) =>
  renderToStaticMarkup(
    createElement(CardPayment, {
      order: { ...order("aguardando_pagamento", "pendente"), payment_method: "cartao_online", total_cents: 5000, card_url: PAGE, card_opened: true, pix_seconds_left: 1200, ...over },
      restaurantId: uuid(1),
      returned,
      onChange: async () => {},
    }),
  );
const buttons = (html) => [...html.matchAll(/<(?:a|button)[^>]*>([^<]*)</g)].map((match) => match[1]);

test("paying by card: the page, what to do when it does not go through, and only what is true", () => {
  const open = cardScreen({});
  assert.ok(open.includes(`href="${PAGE}"`) && !open.includes("_blank"), "same tab, so the customer comes back to the order");
  assert.deepEqual(buttons(open), ["Pagar com cartão", "Pagar com Pix"]);
  assert.match(open, /20 min/);
  // Back from Mercado Pago: nothing says it was paid until it was.
  const back = cardScreen({}, true);
  assert.match(back, /Conferindo o seu pagamento/);
  assert.doesNotMatch(back, /aprovado\.|recebido|confirmado/);
  assert.deepEqual(buttons(back), ["Voltar para a página do cartão", "Pagar com Pix"]);
  for (const returned of [false, true]) {
    const refused = cardScreen({ pix_state: "recusado", card_url: null }, returned);
    assert.match(refused, /não passou/);
    assert.deepEqual(buttons(refused), ["Tentar outro cartão", "Pagar com Pix"]);
  }
  const unopened = cardScreen({ pix_state: "recusado", card_url: null, card_opened: false });
  assert.match(unopened, /Não deu para abrir o pagamento/);
  assert.deepEqual(buttons(unopened), ["Tentar de novo", "Pagar com Pix"]);
  assert.match(cardScreen({ pix_state: "criando", card_url: null, pix_seconds_left: 1799 }), /Abrindo a página do cartão/);
  // Nothing to pay any more.
  for (const [over, text] of [
    [{ pix_seconds_left: 0 }, /tempo para pagar acabou.*confirmação chega em instantes/],
    [{ pix_seconds_left: -181 }, /tempo para pagar acabou.*confere o pagamento/],
    [{ pix_state: "recusado", card_url: null, pix_seconds_left: -5 }, /tempo para pagar acabou/],
    [{ status: "recebido", pix_state: "pago" }, /Pagamento recebido/],
    [{ pix_state: "divergente" }, /valor diferente/],
  ]) {
    const over_ = cardScreen({ ...over, pix_whatsapp: "https://wa.me/5541991314989?text=oi" });
    assert.match(over_, text);
    assert.deepEqual(buttons(over_), ["Preciso de ajuda com o pagamento"]);
  }
});

test("back from the card's page in another browser: never an order at the table", () => {
  const { ConnectedTracking } = loader({ "./map/live-map": {}, "./product-feedback": { ProductFeedbackModal: () => null, GoogleReviewInvite: () => null }, "./order-choices": {} })("src/components/connected-tracking.tsx");
  const top = (returned) => renderToStaticMarkup(createElement(ConnectedTracking, { restaurantId: uuid(1), slug: "casa", id: uuid(2), returned }));
  for (const returned of ["feito", "voltou"]) assert.doesNotMatch(top(returned), /mesa|Pagamento no local/, returned);
  assert.match(top(null), /Pagamento no local/);
});

test("checkout: the card and its e-mail only appear where the restaurant takes it", () => {
  const { FulfillmentFields, FulfillmentTotals } = load("src/components/fulfillment-fields.tsx");
  const draftLib = load("src/lib/fulfillment-draft.ts");
  const screen = (over, payment) => {
    const options = { pickup: true, delivery: false, minimum: 0, zones: [], ...over };
    const draft = { ...draftLib.initialDraft(options), payment };
    const props = { options, draft, onChange() {}, subtotal: 3000 };
    return renderToStaticMarkup(createElement(FulfillmentFields, props)) + renderToStaticMarkup(createElement(FulfillmentTotals, props));
  };
  const plain = screen({}, "dinheiro");
  assert.match(plain, /Pagamento na retirada/);
  assert.doesNotMatch(plain, /pelo cardápio|E-mail/i);
  const pixOnly = screen({ pixOnline: true }, "pix");
  assert.match(pixOnly, /Pix na próxima tela/);
  assert.doesNotMatch(pixOnly, /Cartão de crédito agora|type="email"/);
  const both = { pixOnline: true, cardOnline: true };
  assert.match(screen(both, "pix"), /Cartão de crédito agora, pelo cardápio/);
  assert.doesNotMatch(screen(both, "pix"), /type="email"/);
  const card = screen(both, "cartao_online");
  assert.match(card, /type="email"/);
  assert.match(card, /página segura do Mercado Pago/);
  assert.match(card, /cartão na próxima tela/);
  // Turned off while the checkout was open.
  const gone = screen({ pixOnline: true }, "cartao_online");
  assert.match(gone, /deixou de estar disponível/);
  assert.doesNotMatch(gone, /type="email"|Cartão de crédito agora|cartão na próxima tela/);
});

const { PaymentConnection } = loader({ "@/lib/client-api": {} })("src/components/payment-connection.tsx");
const connectionScreen = (payments, over) =>
  renderToStaticMarkup(createElement(PaymentConnection, { restaurantId: "r", payments: { available: true, connected: true, live: true, broken: false, ...payments }, inPlan: true, hasKey: true, busy: false, onChanged: async () => {}, ...over }));

test("the demonstration menu says that it charges for real, and how to end the test", () => {
  const demo = (payments, over) => connectionScreen({ test: true, card: false, ...payments }, over);
  const before = demo({ connected: false });
  assert.match(before, /<strong>a cobrança é de verdade<\/strong>/);
  assert.match(before, /cancele o pedido para receber de volta\. Só depois desconecte/);
  assert.equal(before.match(/<button/g).length, 1);
  assert.match(before, /Conectar Mercado Pago/);
  assert.doesNotMatch(connectionScreen({ test: false, connected: false }) + connectionScreen({ test: false }), /demonstração/);
  // Once disconnected, a paid order is not returned from here.
  assert.match(demo(), /cobrando de verdade[\s\S]*cancele os pedidos pagos[\s\S]*só depois desconecte/);
  // Only while it does charge.
  for (const html of [demo({ live: false }), demo({ broken: true }), demo({ available: false }), demo({}, { inPlan: false })])
    assert.doesNotMatch(html, /cobrando de verdade/);
});

test("the owner reads what to do about a charge that was not created", () => {
  const screen = (problem, payments, over) => connectionScreen({ card: true, problem, ...payments }, over);
  const pix = { code: "account_without_key", card: false };
  assert.match(screen(pix), /último pedido \(código: account_without_key\)[\s\S]*cadastre uma no app do Mercado Pago/);
  // The Pix may have failed too, or the order may be over: nothing is promised.
  const card = screen({ code: "unsupported_properties", card: true });
  assert.match(card, /desligue o cartão abaixo[\s\S]*chave Pix/);
  assert.doesNotMatch(card, /ainda pode pagar/);
  assert.match(screen({ code: "PA_UNAUTHORIZED_RESULT_FROM_POLICIES", card: true }), /suporte do Mercado Pago/);
  assert.match(screen({ code: "invalid_users_involved", card: false }), /conta de teste com conta de verdade/);
  // It was out for a while, or did not answer in time: nothing in the account to fix. The same for our keys
  // and the authorization, which are back when this is on the screen.
  for (const code of ["no_answer", "http_503", "http_429", "internal_error", "usage_quota_exceeded", "not_configured", "expired_grant"]) {
    assert.match(screen({ code, card: false }), /passageiro/, code);
    assert.doesNotMatch(screen({ code, card: false }), /cadastre uma|suporte/, code);
    assert.doesNotMatch(screen({ code, card: true }), /desligue o cartão/, code);
  }
  assert.doesNotMatch(screen({ code: "http_422", card: false }), /passageiro/);
  for (const html of [screen(undefined), screen(pix, { broken: true }), screen(pix, { available: false }), screen(pix, {}, { inPlan: false })])
    assert.doesNotMatch(html, /não gerou a cobrança/);
  // Off on this server counts before the plan: with it off, no plan brings it back.
  assert.match(screen(pix, { available: false }, { inPlan: false }), /desligado no momento/);
  // Outside the plan there is no button to connect again.
  const out = connectionScreen({ broken: true }, { inPlan: false });
  assert.match(out, /plano Profissional/);
  assert.doesNotMatch(out, /Conecte de novo|Conectar de novo/);
});

test("before disconnecting, the owner reads what stops and that a paid order is no longer returned from here", () => {
  let press, warning;
  const Button = ({ children, onClick }) => ((press = children === "Desconectar" ? onClick : press), null);
  const { PaymentConnection: Screen } = loader({ "@/lib/client-api": { requestJson: () => assert.fail("asked the server") }, "./ui/button": { Button } })("src/components/payment-connection.tsx");
  const asked = (payments, over) => {
    renderToStaticMarkup(createElement(Screen, { restaurantId: "r", payments: { available: true, connected: true, live: true, broken: false, ...payments }, inPlan: true, hasKey: true, busy: false, onChanged: async () => {}, ...over }));
    globalThis.window = { confirm: (text) => ((warning = text), false) };
    try {
      press();
    } finally {
      delete globalThis.window;
    }
    return warning;
  };
  assert.match(asked({ card: true }), /usam a sua chave e a equipe confirma[\s\S]*cartão pelo cardápio também para[\s\S]*Pedido já pago só é devolvido por aqui com a conta conectada[\s\S]*cancele antes/);
  assert.doesNotMatch(asked({ card: false }), /cartão/);
  assert.match(asked({ card: false }, { hasKey: false }), /volta a ser pago na entrega[\s\S]*cancele antes/);
});

test("the owner only finds the card's switch where it can work", () => {
  const screen = connectionScreen;
  const SWITCH = /Aceitar cartão de crédito pelo cardápio/;
  assert.match(screen({ card: false }), SWITCH);
  assert.doesNotMatch(screen({ card: false }), /checked=""/);
  assert.match(screen({ card: true }), /checked=""/);
  assert.match(screen({ card: false }), /taxa[\s\S]*contestar/);
  for (const html of [screen({}), screen({ card: true, broken: true }), screen({ card: true, available: false }), screen({ card: true }, { inPlan: false }), screen({ connected: false, card: false })])
    assert.doesNotMatch(html, SWITCH);
  // A screen open since before the card existed does not know what to do with such an order.
  assert.match(screen({ card: false }), /Antes de ligar, recarregue/);
  assert.doesNotMatch(screen({ card: true }), /Antes de ligar/);
  // Whoever took cards is told when they stop, and only them.
  const stopped = [(card) => screen({ card, available: false }), (card) => screen({ card }, { inPlan: false })];
  for (const html of stopped) {
    assert.match(html(true), /O cartão saiu do cardápio\./);
    assert.doesNotMatch(html(false), /O cartão saiu/);
  }
  // Before migration 031 nothing on this screen speaks of the card.
  assert.doesNotMatch(screen({}) + screen({ connected: false }) + screen({ broken: true }), /cart[ãa]o/i);
  assert.match(screen({ connected: false, card: false }), /cartão de crédito/);
});

// The real routes over a stand-in database.
const uuid = (n) => `1a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const context = { params: Promise.resolve({ id: uuid(1), orderId: uuid(2) }) };
function database(rows) {
  const from = (table) => {
    let columns = "";
    const where = {};
    const filter = (column, value) => ((where[column] = value), chain);
    const read = async () => rows[table](columns, where);
    const chain = { select: (list) => ((columns = list), chain), eq: filter, gt: filter, maybeSingle: read, single: read };
    return chain;
  };
  return { from };
}
process.env.NEXT_PUBLIC_APP_URL = "https://fomeplay.com.br"; // checkOrigin
const logger = { logFailure: () => {}, withRequestLogging: (_route, handler) => handler };
const quiet = { "@/lib/observability/logger": logger, "./observability/logger": logger };
const found = (data) => ({ data, error: null });

// What the customer's screen reads: an order waiting for its payment, in a restaurant that also has a fixed key.
const tracked = { id: uuid(2), number: 7, status: "aguardando_pagamento", payment_method: "pix", total_cents: 5000, run_id: null, dining_tables: null, order_addresses: null, order_items: [], order_status_events: [] };
const inTenMinutes = () => new Date(Date.now() + 600_000).toISOString();
const house = (over) =>
  database({
    guest_sessions: () => found({ id: "s" }),
    restaurant_pix: () => found({ pix_key: "chave@casa.com", merchant_name: "Casa", merchant_city: "Curitiba" }),
    restaurants: () => found({ name: "Casa", phone: "41991314989" }),
    ...over,
  });
const guest = { "next/headers": { cookies: async () => ({ get: () => ({ value: "guest" }) }) } };
const trackingRoute = (client, asked = []) =>
  loader({
    ...guest,
    ...quiet,
    "@/lib/supabase/server": { serviceClient: () => client },
    "@/lib/billing-server": {},
    "@/lib/payments/server": { syncPayment: async (...input) => void asked.push(input) },
    "@/lib/marketplaces/process": {},
    "@/lib/marketplaces/server": { afterResponse: (work) => void work() },
  })("src/app/api/restaurants/[id]/orders/[orderId]/route.ts");

test("a failed read never shows the fixed key on an order with its own QR", async () => {
  let pixRead;
  const { GET } = trackingRoute(
    house({
      orders: (columns) => (columns === "pix_state" ? pixRead : found(tracked)),
      order_payments: () => found({ qr_code: "QR-DO-PEDIDO", expires_at: inTenMinutes() }),
    }),
  );
  const ask = async (read) => {
    pixRead = read;
    const answer = await GET(new Request("https://fomeplay.com.br/"), context);
    return { http: answer.status, ...(await answer.json()) };
  };
  assert.equal((await ask(found({ pix_state: "pendente" }))).pix_code, "QR-DO-PEDIDO");
  for (const error of [{ code: "57014", message: "canceling statement due to statement timeout" }, { code: "", message: "TypeError: fetch failed" }]) {
    const answer = await ask({ data: null, error });
    assert.ok(answer.http >= 500, "the screen keeps what it has and asks again");
    assert.equal(answer.pix_code, undefined);
  }
  // Before migration 030 the column does not exist, and the fixed key is right.
  const before = await ask({ data: null, error: { code: "42703", message: "column orders.pix_state does not exist" } });
  assert.equal(before.http, 200);
  assert.match(before.pix_code, /chave@casa\.com/);
});

const byCard = { ...tracked, payment_method: "cartao_online" };
const charged = (over) => ({ qr_code: PAGE, external_id: "ORD1", expires_at: inTenMinutes(), ...over });

test("the customer of a card order gets Mercado Pago's page while it can be used, and never a Pix", async () => {
  let row = byCard;
  let situation;
  let charge = charged();
  const { GET } = trackingRoute(
    house({
      orders: (columns) => (columns === "pix_state" ? situation : found(row)),
      order_payments: () => found(charge),
    }),
  );
  const ask = async (pix_state) => {
    situation = found({ pix_state });
    const answer = await GET(new Request("https://fomeplay.com.br/"), context);
    assert.equal(answer.status, 200);
    const body = await answer.json();
    assert.equal(body.pix_code ?? null, null, "neither a Pix code nor the fixed key");
    return body;
  };
  const open = await ask("pendente");
  assert.deepEqual([open.pix_state, open.card_url, open.card_opened], ["pendente", PAGE, true]);
  assert.ok(open.pix_seconds_left > 590 && open.pix_seconds_left <= 600);
  assert.match(new URL(open.pix_whatsapp).searchParams.get("text"), /pagamento no cartão/);
  // A page that was closed or never opened is not offered again.
  const refused = await ask("recusado");
  assert.deepEqual([refused.card_url, refused.card_opened], [null, true]);
  charge = charged({ qr_code: null, external_id: null });
  const unopened = await ask("recusado");
  assert.deepEqual([unopened.card_url, unopened.card_opened], [null, false]);
  assert.equal((await ask("criando")).card_url, null);
  charge = charged();
  row = { ...byCard, status: "recebido" };
  assert.equal((await ask("pago")).card_url, undefined);
  row = { ...byCard, status: "cancelado" };
  const late = await ask("pago_cancelado");
  assert.equal(late.card_url, null);
  assert.match(new URL(late.pix_whatsapp).searchParams.get("text"), /pagamento no cartão/);
  // The amount and the e-mail given to Mercado Pago are nobody's business here.
  assert.equal(JSON.stringify(late).includes("payer_email"), false);
  row = byCard;
  situation = { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
  assert.ok((await GET(new Request("https://fomeplay.com.br/"), context)).status >= 500);
});

test("while a payment is open the customer's screen also moves it on, without waiting for the routine", async () => {
  const asked = [];
  let pix_state;
  const { GET } = trackingRoute(
    house({ orders: (columns) => found(columns === "pix_state" ? { pix_state } : byCard), order_payments: () => found(charged()) }),
    asked,
  );
  const during = async (state) => {
    asked.length = 0;
    pix_state = state;
    assert.equal((await GET(new Request("https://fomeplay.com.br/"), context)).status, 200);
    return asked.map(([order, seconds]) => (assert.equal(order, uuid(2)), seconds));
  };
  // Sooner while there is nothing to pay with yet.
  assert.deepEqual(await during("criando"), [5]);
  for (const state of ["pendente", "recusado", "cancelar", "devolver"]) assert.deepEqual(await during(state), [15], state);
  for (const state of ["manual", "pago", "divergente", "pago_cancelado", "cancelado", "devolvido", "devolucao_recusada", "resolvido", null])
    assert.deepEqual(await during(state), [], String(state));
});

test("another card or Pix: only the customer of the order, and only what really changed", async () => {
  let row;
  const owner = { restaurant_id: uuid(1), guest_session_id: "s" };
  let before = found({ id: "s" });
  let answers;
  const calls = [];
  const limits = [];
  const start = { ...byCard, pix_state: "recusado" };
  const route = (cookie = { value: "guest" }) =>
    loader({
      "next/headers": { cookies: async () => ({ get: () => cookie }) },
      ...quiet,
      "@/lib/supabase/server": {
        serviceClient: () =>
          house({
            guest_sessions: () => before,
            // Only what the filters asked for, as the database does.
            orders: (_columns, where) => found(row && Object.entries(owner).every(([column, value]) => (where[column] ?? value) === value) ? row : null),
            order_payments: () => found(row?.payment_method === "pix" ? charged({ qr_code: "QR-NOVO" }) : charged({ qr_code: `${PAGE}2`, external_id: "ORD2" })),
          }),
      },
      "@/lib/rate-limit": { enforcePublicLimit: async (_request, ...rest) => void limits.push(rest) },
      "@/lib/payments/server": {
        restartCharge: async (...input) => {
          calls.push(input);
          row = { ...row, ...answers.row };
          return answers.result;
        },
      },
    })("src/app/api/restaurants/[id]/orders/[orderId]/payment/route.ts").POST;
  const ask = async (method, { from = start, result = "ok", then = {}, POST = route(), origin = "https://fomeplay.com.br" } = {}) => {
    row = from;
    answers = { result, row: then };
    calls.length = 0;
    const answer = await POST(new Request("https://fomeplay.com.br/", { method: "POST", headers: { origin, host: "fomeplay.com.br" }, body: JSON.stringify({ method }) }), context);
    return { http: answer.status, calls: calls.length, ...(await answer.json()) };
  };

  const card = await ask("cartao_online", { then: { pix_state: "pendente" } });
  assert.deepEqual([card.http, card.status, card.payment_method, card.pix_state, card.card_url], [200, "aguardando_pagamento", "cartao_online", "pendente", `${PAGE}2`]);
  assert.deepEqual(calls, [[uuid(2), "cartao_online"]]);
  assert.deepEqual(limits, [[uuid(1), "order_online", uuid(2)]], "counted per order, apart from the orders placed");
  const pixNow = await ask("pix", { from: { ...start, pix_state: "pendente" }, then: { payment_method: "pix", pix_state: "pendente" } });
  assert.deepEqual([pixNow.http, pixNow.payment_method, pixNow.pix_code], [200, "pix", "QR-NOVO"]);
  // The new charge is on its way, or the money turned out to be in: the screen shows it.
  assert.equal((await ask("cartao_online", { result: "unavailable", then: { pix_state: "criando" } })).http, 200);
  assert.equal((await ask("pix", { then: { status: "recebido", pix_state: "pago" } })).status, "recebido");

  // Nothing changed: the customer has to know, and why.
  const down = await ask("pix", { from: { ...start, pix_state: "pendente" }, result: "unavailable" });
  assert.equal(down.http, 503);
  assert.match(down.error, /não respondeu.*análise/);
  const again = await ask("cartao_online", { result: "unavailable" });
  assert.equal(again.http, 503);
  assert.match(again.error, /página do cartão não abriu.*Pix/);
  // The page was closed, the provider made no Pix and there is no fixed key: back to the card.
  const noPix = await ask("pix", { from: { ...start, pix_state: "pendente" }, result: "unavailable", then: { pix_state: "recusado" } });
  assert.equal(noPix.http, 503);
  assert.match(noPix.error, /Pix não pôde ser gerado.*cartão.*restaurante/);
  const spent = await ask("cartao_online");
  assert.equal(spent.http, 409);
  assert.match(spent.error, /Pix/);

  // Nothing to change: the provider is not asked.
  const done = await ask("pix", { from: { ...start, payment_method: "pix", pix_state: "pendente" } });
  assert.deepEqual([done.http, done.calls, done.pix_code], [200, 0, "QR-NOVO"]);
  const back = await ask("cartao_online", { from: { ...start, payment_method: "pix", pix_state: "pendente" } });
  assert.deepEqual([back.http, back.calls], [409, 0]);
  const closed = await ask("pix", { from: { ...start, status: "cancelado", pix_state: "cancelar" } });
  assert.deepEqual([closed.http, closed.calls, closed.status], [200, 0, "cancelado"]);

  for (const method of ["dinheiro", "cartao", "", null]) assert.deepEqual(Object.values(await ask(method)).slice(0, 2), [400, 0]);
  assert.deepEqual(Object.values(await ask("pix", { origin: "https://outro.com" })).slice(0, 2), [403, 0]);
  assert.deepEqual(Object.values(await ask("pix", { POST: route(null) })).slice(0, 2), [401, 0]);
  before = found(null);
  assert.deepEqual(Object.values(await ask("pix")).slice(0, 2), [401, 0]);
  before = found({ id: "s" });
  assert.deepEqual(Object.values(await ask("pix", { from: null })).slice(0, 2), [404, 0]);
  owner.guest_session_id = "another customer";
  assert.deepEqual(Object.values(await ask("pix")).slice(0, 2), [404, 0]);
  Object.assign(owner, { guest_session_id: "s", restaurant_id: uuid(9) });
  assert.deepEqual(Object.values(await ask("pix")).slice(0, 2), [404, 0]);
});

test("the owner turns the card on and off; turning it off never depends on the plan", async () => {
  const calls = [];
  let plan = "profissional";
  let answer = { error: null };
  const { PATCH } = loader({
    ...quiet,
    "@/lib/supabase/server": {
      requireMember: async (id, owner) => {
        calls.push(["member", owner]);
        return { user: { id: "u" }, supabase: { rpc: async (fn, args) => (calls.push([fn, args.p_enabled]), answer) } };
      },
    },
    "@/lib/billing-server": {
      requirePlan: async (_id, feature) => {
        calls.push(["plan", feature]);
        if (plan !== "profissional") throw new Error("PLAN_REQUIRED");
      },
    },
    "@/lib/catalog-cache": { invalidateCatalog: async () => void calls.push(["menu"]) },
    "@/lib/payments/server": {},
    "@/lib/payments/connection": {},
  })("src/app/api/restaurants/[id]/payments/route.ts");
  const turn = async (body) => {
    calls.length = 0;
    const answered = await PATCH(new Request("https://fomeplay.com.br/", { method: "PATCH", headers: { origin: "https://fomeplay.com.br", host: "fomeplay.com.br" }, body: JSON.stringify(body) }), context);
    return [answered.status, ...calls.map((call) => call.join(":"))];
  };
  assert.deepEqual(await turn({ card: true }), [200, "member:true", "plan:pix_auto", "set_online_card:true", "menu"]);
  plan = "essencial";
  assert.deepEqual(await turn({ card: true }), [403, "member:true", "plan:pix_auto"]);
  assert.deepEqual(await turn({ card: false }), [200, "member:true", "set_online_card:false", "menu"]);
  plan = "profissional";
  answer = { error: { message: "NOT_FOUND", code: "P0001" } };
  assert.deepEqual(await turn({ card: true }), [404, "member:true", "plan:pix_auto", "set_online_card:true"]);
  for (const body of [{}, { card: "sim" }]) assert.equal((await turn(body))[0], 400);
});

test("only the owner's panel says why the latest charge was not created, and it opens without that", async () => {
  // Answers alike whatever the filters.
  const answer = (data) => new Proxy({ then: (...done) => Promise.resolve(found(data)).then(...done) }, { get: (target, key) => target[key] ?? (() => answer(data)) });
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const latest = { id: uuid(2), pix_state: "manual", payment_method: "pix", status: "aguardando_pagamento", created_at: ago(5) };
  const why = () => found({ external_id: null, last_error: "account_without_key" });
  const panel = async ({ id = uuid(1), role = "owner", connected = true, connected_at = ago(10), order_payments = why } = {}) => {
    const { GET } = loader({
      "@/lib/observability/logger": { ...logger, logger: { warn() {} } },
      "./observability/logger": logger,
      "@/lib/sync-video": {},
      "@/lib/supabase/server": {
        requireMember: async () => ({
          role,
          supabase: {
            from: (table) => answer({ orders: [latest], restaurants: { id } }[table] ?? []),
            rpc: (name) => answer(name === "payment_status" ? { connected, connected_at, live: true, broken: false } : []),
          },
        }),
        serviceClient: () => database({ order_payments }),
      },
      "@/lib/billing-server": { readBilling: async () => ({ plan: "profissional", state: "ativo" }) },
      "@/lib/marketplaces/process": {},
      "@/lib/marketplaces/server": { afterResponse() {} },
      "@/lib/payments/server": {},
    })("src/app/api/restaurants/[id]/workspace/route.ts");
    const answered = await GET(new Request("https://fomeplay.com.br/"), { params: Promise.resolve({ id }) });
    assert.equal(answered.status, 200);
    return (await answered.json()).payments;
  };
  assert.deepEqual((await panel()).problem, { code: "account_without_key", card: false });
  const down = () => {
    throw new Error("down");
  };
  for (const other of [{ role: "staff" }, { connected: false }, { connected_at: ago(1) }, { order_payments: down }])
    assert.equal((await panel(other)).problem, undefined, JSON.stringify(other));
  assert.equal((await panel()).test, false);
  assert.equal((await panel({ id: "52edae74-8b07-46cb-b506-cd20c203bdfe" })).test, true, "Brasa Burger, the demonstration menu");
});

test("Conferir Pix only says what Mercado Pago answered", async (t) => {
  t.mock.method(globalThis, "setTimeout", (done) => setImmediate(done));
  let results = [];
  let state = "pendente";
  const { POST } = loader({
    ...quiet,
    "@/lib/supabase/server": { requireMember: async () => ({ supabase: database({ orders: () => found({ status: "aguardando_pagamento", pix_state: state }) }) }) },
    "@/lib/payments/server": {
      syncPayment: async () => {
        const result = results.shift();
        if (result === "paid") state = "pago";
        return result === "paid" ? "ok" : result;
      },
    },
  })("src/app/api/restaurants/[id]/orders/[orderId]/pix/route.ts");
  const check = async (...answers) => {
    results = answers;
    state = "pendente";
    const request = new Request("https://fomeplay.com.br/", { method: "POST", headers: { origin: "https://fomeplay.com.br", host: "fomeplay.com.br" }, body: JSON.stringify({ action: "check" }) });
    return (await POST(request, context)).status;
  };
  assert.equal(await check("ok"), 200);
  assert.equal(await check("unavailable"), 503);
  // Another server has it (the customer's screen asks too): its answer is a moment away.
  assert.equal(await check("skipped", "paid"), 200);
  assert.equal(await check("skipped", "ok"), 200);
  assert.equal(await check("skipped", "skipped"), 503);
});

test("help link opens WhatsApp about the order, without asking for a receipt", () => {
  const link = pix.pixHelpLink({ phone: "(41) 99131-4989", number: 42, totalCents: 6300, restaurantName: "Capi Burguer" });
  assert.ok(link.startsWith("https://wa.me/5541991314989?text="));
  const text = new URL(link).searchParams.get("text");
  assert.match(text, /pedido #42 no Capi Burguer/);
  assert.doesNotMatch(text, /comprovante/i);
  assert.equal(pix.pixHelpLink({ phone: "123", number: 1, totalCents: 1, restaurantName: "x" }), null);
});
