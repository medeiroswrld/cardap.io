/**
 * What is wrong with the payments of the menu, when no screen would say it: with this server
 * (paymentSetup, for whoever runs Fome Play) and with a restaurant's own account (chargeProblem, for its
 * owner). Only names that are already in .env.example and short codes, never a value.
 */
import type { serviceClient } from "@/lib/supabase/server";
import { isShortCode, paidByCard, type PixState } from "../pix-state";
import { createMercadoPago } from "./mercadopago";
import type { PaymentDeps } from "./types";

const REQUIRED = ["MERCADOPAGO_CLIENT_SECRET", "MERCADOPAGO_WEBHOOK_SECRET", "NEXT_PUBLIC_APP_URL"];
// Empty is fine: the code knows both.
const OPTIONAL = ["MERCADOPAGO_CLIENT_ID", "MERCADOPAGO_TEST_RESTAURANT"];
const NOBODY = "00000000-0000-0000-0000-000000000000";

type Database = { rpc(name: string, args: Record<string, string>): PromiseLike<{ error: { code?: string } | null }> };

// A space or a quote copied along with a value breaks it as much as leaving it empty.
const broken = (value: string) => /COLE_AQUI|[\s"']/.test(value);

/** Whether the function, and so its migration, is in the database; null when the database does not say. */
async function has(db: Database, name: string, args: Record<string, string>): Promise<boolean | null> {
  const { error } = await db.rpc(name, args);
  if (!error) return true;
  return error.code === "PGRST202" ? false : null;
}

/** Without a key or migration 030 the owner's screen shows no way to connect. Anyone can read this answer. */
export async function paymentSetup(deps: Pick<PaymentDeps, "fetch" | "env" | "now">, db: Database) {
  const { env } = deps;
  const faltam = [
    ...REQUIRED.filter((name) => !env[name] || broken(env[name])),
    ...OPTIONAL.filter((name) => broken(env[name] ?? "")),
  ];
  const [app, pix, card] = await Promise.all([
    faltam.length > 0 ? "sem_chaves" : createMercadoPago(deps).check(),
    has(db, "payment_account", { p_provider: "mercadopago", p_account: "-" }),
    has(db, "restaurant_card_enabled", { p_restaurant: NOBODY }),
  ]);
  return { faltam, mercado_pago: app, migracao_030: pix, migracao_031: card };
}

type Order = { id: string; created_at: string; pix_state?: PixState | null; payment_method?: string | null };
// Orders that may be without a charge. The other states only come after one.
const NO_CHARGE: (PixState | null | undefined)[] = ["criando", "manual", "recusado", "cancelado"];

/**
 * Why the provider did not create the restaurant's latest charge, or null. `orders` come newest first. An
 * account without a Pix key connects like any other: only its first order finds out, and that order goes
 * on with the fixed key as if nothing had happened. What failed before `connectedAt` was up to another
 * account, or to an authorization that was given again since.
 */
export async function chargeProblem(
  client: Pick<ReturnType<typeof serviceClient>, "from">,
  orders: Order[],
  connectedAt: string,
): Promise<{ code: string; card: boolean } | null> {
  const latest = orders.find((order) => order.pix_state);
  if (!latest || !NO_CHARGE.includes(latest.pix_state) || Date.parse(latest.created_at) < Date.parse(connectedAt)) return null;
  const { data, error } = await client.from("order_payments").select("external_id,last_error").eq("order_id", latest.id).maybeSingle();
  if (error) throw error;
  return data && data.external_id === null && isShortCode(data.last_error) ? { code: data.last_error, card: paidByCard(latest) } : null;
}
