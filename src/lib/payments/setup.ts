/**
 * What the server still lacks for the payments of the menu (docs/piloto.md), for whoever runs Fome Play:
 * without a key or migration 030 the owner's screen shows no way to connect, and nothing says why.
 * Anyone can read it, so it brings only names that are already in .env.example, never a value.
 */
import type { Env } from "./types";

const KEYS = ["MERCADOPAGO_CLIENT_ID", "MERCADOPAGO_CLIENT_SECRET", "MERCADOPAGO_WEBHOOK_SECRET", "NEXT_PUBLIC_APP_URL"];
const NOBODY = "00000000-0000-0000-0000-000000000000";

type Database = { rpc(name: string, args: Record<string, string>): PromiseLike<{ error: { code?: string } | null }> };

// A space or a quote copied along with the key breaks it as much as leaving it empty.
const filled = (value: string | undefined) => Boolean(value) && !/COLE_AQUI|[\s"']/.test(value ?? "");

/** Whether the function, and so its migration, is in the database; null when the database does not say. */
async function has(db: Database, name: string, args: Record<string, string>): Promise<boolean | null> {
  const { error } = await db.rpc(name, args);
  if (!error) return true;
  return error.code === "PGRST202" ? false : null;
}

export async function paymentSetup(env: Env, db: Database) {
  const [pix, card] = await Promise.all([
    has(db, "payment_account", { p_provider: "mercadopago", p_account: "-" }),
    has(db, "restaurant_card_enabled", { p_restaurant: NOBODY }),
  ]);
  return {
    faltam: KEYS.filter((name) => !filled(env[name])),
    restaurante_de_teste: filled(env.MERCADOPAGO_TEST_RESTAURANT),
    migracao_030: pix,
    migracao_031: card,
  };
}
