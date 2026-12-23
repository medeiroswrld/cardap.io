import { test } from "node:test";
import assert from "node:assert/strict";
import { loader } from "./lib/ts-loader.mjs";

const f = loader()("src/lib/finance.ts");
const norm = (s) => s.replace(/ /g, " ");

test("expense categories and method labels", () => {
  assert.deepEqual(f.EXPENSE_CATEGORIES.map((c) => c.key), ["insumos", "embalagens", "funcionarios", "aluguel", "contas", "marketing", "impostos", "outros"]);
  assert.equal(f.METHOD_LABELS.mesa, "Mesa (pago no local)");
  assert.equal(f.METHOD_LABELS.cartao, "Cartão");
  assert.equal(f.METHOD_LABELS.cartao_online, "Cartão pelo cardápio");
  const online = { day: "2026-11-02", methods: [{ method: "cartao_online", orders: 1, total_cents: 3000 }, { method: "cartao", orders: 1, total_cents: 2000 }], other_income_cents: 0, net_cents: 4800 };
  assert.equal(norm(f.cashSummaryText(online, "")), "Caixa 02/11 — Cartão R$ 20,00 · Cartão pelo cardápio R$ 30,00 · Líquido R$ 48,00");
});

test("cash summary text lists present methods in order", () => {
  const day = {
    day: "2026-11-18",
    methods: [
      { method: "pix", orders: 2, total_cents: 41000 },
      { method: "dinheiro", orders: 3, total_cents: 32000 },
      { method: "mesa", orders: 1, total_cents: 18000 },
      { method: "cartao", orders: 5, total_cents: 124000 },
    ],
    other_income_cents: 60000,
    net_cents: 271240,
  };
  assert.equal(
    norm(f.cashSummaryText(day, "")),
    "Caixa 18/11 — Dinheiro R$ 320,00 · Cartão R$ 1.240,00 · Pix R$ 410,00 · Mesa R$ 180,00 · Outras R$ 600,00 · Líquido R$ 2.712,40",
  );
  const small = { day: "2026-11-02", methods: [{ method: "pix", orders: 1, total_cents: 1000 }], other_income_cents: 0, net_cents: 1000 };
  assert.equal(norm(f.cashSummaryText(small, "Bar do Zé")), "Bar do Zé · Caixa 02/11 — Pix R$ 10,00 · Líquido R$ 10,00");
});

test("due labels", () => {
  const t = "2026-11-18";
  assert.deepEqual(f.dueLabel("2026-11-10", t), { text: "Venceu há 8 dias", tone: "danger" });
  assert.deepEqual(f.dueLabel("2026-11-17", t), { text: "Venceu ontem", tone: "danger" });
  assert.deepEqual(f.dueLabel("2026-11-18", t), { text: "Vence hoje", tone: "warning" });
  assert.deepEqual(f.dueLabel("2026-11-19", t), { text: "Vence amanhã", tone: "warning" });
  assert.deepEqual(f.dueLabel("2026-11-25", t), { text: "Vence em 7 dias", tone: "warning" });
  assert.deepEqual(f.dueLabel("2026-11-26", t), { text: "Vence em 8 dias", tone: "neutral" });
  assert.deepEqual(f.dueLabel("2026-12-02", "2026-11-30"), { text: "Vence em 2 dias", tone: "warning" });
});

test("percent change", () => {
  assert.equal(f.percentChange(112, 100), "+12%");
  assert.equal(f.percentChange(95, 100), "−5%");
  assert.equal(f.percentChange(100, 100), "+0%");
  assert.equal(f.percentChange(10, 0), null);
  assert.equal(f.percentChange(10, -5), null);
});

test("finance day validation", () => {
  assert.equal(f.isFinanceDay("2026-11-18"), true);
  assert.equal(f.isFinanceDay("2026-02-30"), false);
  assert.equal(f.isFinanceDay("18/11/2026"), false);
});

test("default cash day before 05:00 local is yesterday", () => {
  // 07:59Z = 04:59 in Sao Paulo (UTC-3)
  assert.equal(f.defaultCashDay("2026-11-18T07:59:00Z", "America/Sao_Paulo"), "2026-11-17");
  assert.equal(f.defaultCashDay("2026-11-18T08:00:00Z", "America/Sao_Paulo"), "2026-11-18");
  assert.equal(f.defaultCashDay("2026-11-18T03:00:00Z", "America/Sao_Paulo"), "2026-11-17");
  assert.equal(f.defaultCashDay("2026-11-18T07:59:00Z", "UTC"), "2026-11-18");
  assert.equal(f.defaultCashDay("2026-11-18T04:59:00Z", "UTC"), "2026-11-17");
  assert.equal(f.defaultCashDay("2026-11-18T05:00:00Z", "UTC"), "2026-11-18");
  assert.equal(f.defaultCashDay("2026-12-01T00:30:00Z", "UTC"), "2026-11-30");
});

test("clamp cash day", () => {
  assert.equal(f.clampCashDay("2026-11-18", "2026-11-18"), "2026-11-18");
  assert.equal(f.clampCashDay("2026-11-19", "2026-11-18"), "2026-11-18");
  assert.equal(f.clampCashDay("2026-01-01", "2026-11-18"), "2026-08-20");
  assert.equal(f.clampCashDay("", "2026-11-18"), null);
  assert.equal(f.dayNumber("2026-11-19") - f.dayNumber("2026-11-18"), 1);
});

test("platform channel labels and estimated commission", () => {
  assert.equal(f.METHOD_LABELS.ifood, "iFood (pedidos)");
  assert.equal(f.METHOD_LABELS["99food"], "99Food");
  assert.equal(f.methodFeeCents({ method: "ifood", orders: 1, total_cents: 1000, fee_cents: 270 }), 270);
  assert.equal(f.methodFeeCents({ method: "99food", orders: 1, total_cents: 1000, fee_cents: 0 }), 0);
  assert.equal(f.methodFeeCents({ method: "pix", orders: 1, total_cents: 1000 }), 0);
  assert.equal(f.methodFeeCents({ method: "ifood", orders: 1, total_cents: 1000 }), 0);
  assert.equal(f.platformFeeLine({ platform_fee_cents: 0 }), null);
  assert.equal(f.platformFeeLine({}), null);
  assert.deepEqual(f.platformFeeLine({ platform_fee_cents: 8350 }), { label: "Comissão estimada", cents: 8350 });
  assert.equal(f.platformFeeLine({ platform_fee_cents: 8350 }).cents, 8350);
});
test("cash summary lists platform sales after own methods, with the commission Líquido subtracts", () => {
  const day = { day: "2026-11-18", methods: [{ method: "ifood", orders: 2, total_cents: 25000 }], other_income_cents: 0, net_cents: 25000 };
  assert.equal(norm(f.cashSummaryText(day, "")), "Caixa 18/11 — iFood (pedidos) R$ 250,00 · Líquido R$ 250,00");
  const mixed = {
    day: "2026-11-18",
    methods: [
      { method: "ifood", orders: 2, total_cents: 25000, fee_cents: 5000 },
      { method: "pix", orders: 1, total_cents: 1000 },
      { method: "99food", orders: 1, total_cents: 2000, fee_cents: 0 },
    ],
    platform_fee_cents: 5000,
    other_income_cents: 0,
    net_cents: 23000,
  };
  assert.equal(
    norm(f.cashSummaryText(mixed, "")),
    "Caixa 18/11 — Pix R$ 10,00 · iFood (pedidos) R$ 250,00 · 99Food R$ 20,00 · Comissão estimada −R$ 50,00 · Líquido R$ 230,00",
  );
});
test("platform commission input accepts 0-60 or empty", () => {
  assert.deepEqual(f.parseCommission("20"), { value: 20 });
  assert.deepEqual(f.parseCommission(" 12,5 "), { value: 12.5 });
  assert.deepEqual(f.parseCommission("0"), { value: 0 });
  assert.deepEqual(f.parseCommission("60"), { value: 60 });
  assert.deepEqual(f.parseCommission(""), { value: null });
  assert.deepEqual(f.parseCommission("  "), { value: null });
  for (const bad of ["60,01", "61", "-1", "abc", "1,234", "1,2,3"]) assert.equal(f.parseCommission(bad), null, bad);
});

test("fees form: the card on the menu follows the machine's fee until the owner gives it one", () => {
  const { feesToSave } = loader({ "@/lib/client-api": {} })("src/components/payment-fees-settings.tsx");
  const fees = { card_fee_percent: 3.49, pix_fee_percent: 0.99 };
  // Before migration 031 the field does not exist (undefined); after it, null while it has no fee of its own.
  for (const none of [undefined, null]) assert.deepEqual(feesToSave("3,49", "0,99", none), fees);
  assert.deepEqual(feesToSave("3,49", "0,99", "4,98"), { ...fees, online_card_fee_percent: 4.98 });
  assert.deepEqual(feesToSave("", " ", ""), { card_fee_percent: 0, pix_fee_percent: 0, online_card_fee_percent: 0 });
  for (const wrong of [["15,01", "0", null], ["0", "x", null], ["0", "0", "-1"]]) assert.equal(feesToSave(...wrong), null);
});
