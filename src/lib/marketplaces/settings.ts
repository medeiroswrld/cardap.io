import "server-only";
import { serviceClient, type requireMember } from "@/lib/supabase/server";
import { connectAvailable, isMissingTable } from "./connect";

type Db = Awaited<ReturnType<typeof requireMember>>["supabase"];
/** none: not connected by the owner; connected: Conectar iFood holds; reconnect: it expired or was revoked. */
export type IfoodConnection = "none" | "connected" | "reconnect";

// Read with the service role: the tokens table is never visible to users, only this state leaves it.
async function ifoodConnection(id: string): Promise<IfoodConnection> {
  const { data, error } = await serviceClient()
    .from("marketplace_credentials")
    .select("broken_at")
    .eq("restaurant_id", id)
    .eq("channel", "ifood")
    .maybeSingle();
  if (error) {
    // Before migration 027 there is no connection to read.
    if (isMissingTable(error)) return "none";
    throw error;
  }
  if (!data) return "none";
  return data.broken_at ? "reconnect" : "connected";
}

/**
 * The settings card's state: the restaurant's links, which platforms are configured, the owner's
 * Conectar iFood state and 99Food fee. Never a credential.
 */
export async function marketplaceSettings(supabase: Db, id: string) {
  const env = process.env as Record<string, string | undefined>;
  const ifoodAvailable = Boolean(env.IFOOD_CLIENT_ID);
  const ifoodConnect = connectAvailable(env);
  const food99Available = Boolean(env.FOOD99_APP_ID);
  // No platform configured: nothing can be linked, so the card says "Em breve" without the database
  // (this also lets the app run before migration 024 is applied).
  if (!ifoodAvailable && !ifoodConnect && !food99Available) {
    return { links: [], ifoodAvailable, ifoodConnect, ifoodConnection: "none" as IfoodConnection, food99Available, food99FeePercent: null };
  }
  const { data, error } = await supabase.rpc("marketplace_status", { p_restaurant: id });
  if (error) throw error;
  const { data: restaurant, error: feeError } = await supabase
    .from("restaurants")
    .select("food99_fee_percent")
    .eq("id", id)
    .single();
  if (feeError) throw feeError;
  const fee = restaurant?.food99_fee_percent;
  return {
    links: data ?? [],
    ifoodAvailable,
    ifoodConnect,
    ifoodConnection: ifoodConnect ? await ifoodConnection(id) : ("none" as IfoodConnection),
    food99Available,
    food99FeePercent: fee === null || fee === undefined ? null : Number(fee),
  };
}
