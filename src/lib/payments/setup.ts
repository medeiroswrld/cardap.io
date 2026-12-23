/**
 * What is wrong with this server's payments of the menu (docs/piloto.md), for whoever runs Fome Play:
 * without a key or migration 030 the owner's screen shows no way to connect, and nothing says why.
 * Anyone can read it, so it brings only names that are already in .env.example and short codes, never a value.
 */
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
