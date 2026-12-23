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

test("on an order paid by card nobody reads about Pix", () => {
  const total = "R$ 32,00";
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

// The real routes over a stand-in database.
const uuid = (n) => `1a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const context = { params: Promise.resolve({ id: uuid(1), orderId: uuid(2) }) };
function database(rows) {
  const from = (table) => {
    let columns = "";
    const chain = { select: (list) => ((columns = list), chain), eq: () => chain, gt: () => chain, maybeSingle: async () => rows[table](columns), single: async () => rows[table](columns) };
    return chain;
  };
  return { from };
}
process.env.NEXT_PUBLIC_APP_URL = "https://fomeplay.com.br"; // checkOrigin
const logger = { logFailure: () => {}, withRequestLogging: (_route, handler) => handler };
const quiet = { "@/lib/observability/logger": logger, "./observability/logger": logger };
const found = (data) => ({ data, error: null });

test("a failed read never shows the fixed key on an order with its own QR", async () => {
  let pixRead;
  const client = database({
    guest_sessions: () => found({ id: "s" }),
    orders: (columns) =>
      columns === "pix_state"
        ? pixRead
        : found({ id: uuid(2), number: 7, status: "aguardando_pagamento", payment_method: "pix", total_cents: 5000, run_id: null, dining_tables: null, order_addresses: null, order_items: [], order_status_events: [] }),
    order_payments: () => found({ qr_code: "QR-DO-PEDIDO", expires_at: new Date(Date.now() + 600_000).toISOString() }),
    restaurant_pix: () => found({ pix_key: "chave@casa.com", merchant_name: "Casa", merchant_city: "Curitiba" }),
    restaurants: () => found({ name: "Casa", phone: "41991314989" }),
  });
  const { GET } = loader({
    "next/headers": { cookies: async () => ({ get: () => ({ value: "guest" }) }) },
    ...quiet,
    "@/lib/supabase/server": { serviceClient: () => client },
    "@/lib/billing-server": {},
    "@/lib/payments/server": { syncPayment: async () => "ok" },
    "@/lib/marketplaces/process": {},
    "@/lib/marketplaces/server": { afterResponse: () => {} },
  })("src/app/api/restaurants/[id]/orders/[orderId]/route.ts");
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
