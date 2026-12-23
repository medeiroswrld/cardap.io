import "server-only";
import { cookies } from "next/headers";
import { hash } from "./server-security";
import type { serviceClient } from "./supabase/server";

/** The menu session of whoever is asking (cookie guest_<restaurant>, 12 h): it ties an order to its customer. */
export async function requireGuest(restaurantId: string, client: ReturnType<typeof serviceClient>): Promise<string> {
  const token = (await cookies()).get(`guest_${restaurantId}`)?.value;
  if (!token) throw new Error("GUEST_SESSION_EXPIRED");
  const { data, error } = await client
    .from("guest_sessions")
    .select("id")
    .eq("restaurant_id", restaurantId)
    .eq("token_hash", hash(token))
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("GUEST_SESSION_EXPIRED");
  return data.id;
}
