// Owner finance (migration 020): shared types and text helpers.
import { money } from "./utils";

export const EXPENSE_CATEGORIES = [
  { key: "insumos", label: "Insumos" },
  { key: "embalagens", label: "Embalagens" },
  { key: "funcionarios", label: "Funcionários" },
  { key: "aluguel", label: "Aluguel" },
  { key: "contas", label: "Contas (luz, água, gás, internet)" },
  { key: "marketing", label: "Marketing" },
  { key: "impostos", label: "Impostos" },
  { key: "outros", label: "Outros" },
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number]["key"];

export const METHOD_LABELS: Record<string, string> = {
  dinheiro: "Dinheiro",
  cartao: "Cartão",
  cartao_online: "Cartão pelo cardápio",
  pix: "Pix",
  mesa: "Mesa (pago no local)",
  outro: "Outro",
  ifood: "iFood (pedidos)",
  "99food": "99Food",
};

// fee_cents comes only on the platform methods (ifood, 99food); 99Food has none until its fee is set.
export type FinanceMethod = { method: string; orders: number; total_cents: number; fee_cents?: number };
export type FinanceSales = {
  methods: FinanceMethod[];
  items_cents: number;
  delivery_fees_cents: number;
  discount_cents: number;
  sold_cents: number;
  machine_fee_cents: number;
  platform_fee_cents?: number;
};
export type CashDay = FinanceSales & {
  day: string;
  other_income: { id: string; description: string; amount_cents: number }[];
  other_income_cents: number;
  net_cents: number;
};
export type FinanceEntry = {
  id: string;
  kind: "expense" | "income";
  description: string;
  category: ExpenseCategory | null;
  amount_cents: number;
  entry_date: string;
  due_date: string | null;
  paid_at: string | null;
};
export type FinanceMonth = {
  month: string;
  sales: FinanceSales;
  other_income_cents: number;
  expenses_cents: number;
  profit_cents: number;
  previous_profit_cents: number;
  by_category: { category: ExpenseCategory; total_cents: number }[];
  entries: FinanceEntry[];
};
export type Bill = {
  id: string;
  description: string;
  category: ExpenseCategory;
  amount_cents: number;
  entry_date: string;
  due_date: string;
};
export type PaidBill = {
  id: string;
  description: string;
  category: ExpenseCategory;
  amount_cents: number;
  due_date: string | null;
  paid_at: string;
};
export type Bills = {
  today: string;
  open: Bill[];
  due_this_week: number;
  recently_paid: PaidBill[];
};
// online_card_fee_percent: the card paid on the menu; absent before migration 031, null while the machine's fee
// is the one used for it.
export type PaymentFees = { card_fee_percent: number; pix_fee_percent: number; online_card_fee_percent?: number | null };

export function methodFeeCents(m: FinanceMethod): number {
  return m.fee_cents && m.fee_cents > 0 ? m.fee_cents : 0;
}

// The commission line only exists when there is a platform commission to show.
export function platformFeeLine(sales: { platform_fee_cents?: number }): { label: string; cents: number } | null {
  const cents = sales.platform_fee_cents ?? 0;
  return cents > 0 ? { label: "Comissão estimada", cents } : null;
}

const METHOD_ORDER = ["dinheiro", "cartao", "cartao_online", "pix", "mesa", "outro"];
const PLATFORM_ORDER = ["ifood", "99food"];

function dayMonth(day: string) {
  const [, m, d] = day.split("-");
  return `${d}/${m}`;
}

export function cashSummaryText(day: CashDay, restaurant: string): string {
  const parts: string[] = [];
  for (const key of METHOD_ORDER) {
    const found = day.methods.find((m) => m.method === key);
    if (!found) continue;
    const label = key === "mesa" ? "Mesa" : METHOD_LABELS[key];
    parts.push(`${label} ${money(found.total_cents)}`);
  }
  // Platform sales (iFood, 99Food) and their estimated commission: Líquido already subtracts it.
  for (const key of PLATFORM_ORDER) {
    const found = day.methods.find((m) => m.method === key);
    if (found) parts.push(`${METHOD_LABELS[key]} ${money(found.total_cents)}`);
  }
  if (day.other_income_cents > 0) parts.push(`Outras ${money(day.other_income_cents)}`);
  const commission = platformFeeLine(day);
  if (commission) parts.push(`${commission.label} −${money(commission.cents)}`);
  parts.push(`Líquido ${money(day.net_cents)}`);
  const head = `Caixa ${dayMonth(day.day)}`;
  return `${restaurant ? `${restaurant} · ` : ""}${head} — ${parts.join(" · ")}`;
}

export function dayNumber(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function dueLabel(
  due: string,
  today: string,
): { text: string; tone: "danger" | "warning" | "neutral" } {
  const diff = dayNumber(due) - dayNumber(today);
  if (diff < 0) {
    return { text: diff === -1 ? "Venceu ontem" : `Venceu há ${-diff} dias`, tone: "danger" };
  }
  if (diff === 0) return { text: "Vence hoje", tone: "warning" };
  return {
    text: diff === 1 ? "Vence amanhã" : `Vence em ${diff} dias`,
    tone: diff <= 7 ? "warning" : "neutral",
  };
}

export function percentChange(current: number, previous: number): string | null {
  if (!(previous > 0)) return null;
  const pct = Math.round(((current - previous) / previous) * 100);
  return pct < 0 ? `−${-pct}%` : `+${pct}%`;
}

export const isFinanceDay = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

export function addDays(iso: string, days: number) {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function localParts(nowIso: string, timeZone: string) {
  const at = new Date(nowIso);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const hour =
    Number(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(at)) % 24;
  return { day, hour };
}

// Default day for the cash screen: before 05:00 local the "day" is still last night's service.
export function defaultCashDay(nowIso: string, timeZone: string): string {
  const { day, hour } = localParts(nowIso, timeZone);
  return hour < 5 ? addDays(day, -1) : day;
}

// Keeps a picked cash day inside [today - 90, today]; null when it is not a valid day.
export function clampCashDay(value: string, today: string): string | null {
  if (!isFinanceDay(value)) return null;
  const min = addDays(today, -90);
  if (value < min) return min;
  if (value > today) return today;
  return value;
}

// Platform commission field: "" clears it (value null); otherwise 0 to 60 with up to 2 decimals. null = invalid.
export function parseCommission(raw: string): { value: number | null } | null {
  const t = raw.trim().replace(",", ".");
  if (t === "") return { value: null };
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= 60 ? { value: n } : null;
}
