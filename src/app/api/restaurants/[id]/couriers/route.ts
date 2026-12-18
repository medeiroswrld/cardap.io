import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

type Context = { params: Promise<{ id: string }> };

async function handleGET(_request: Request, { params }: Context) {
  try {
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id);
    const [couriers, devices] = await Promise.all([
      supabase
        .from("couriers")
        .select("id,name,phone,fee_cents,active,created_at,last_seen_at")
        .eq("restaurant_id", id)
        .order("name"),
      // Column grants hide token_hash; only owners can read devices (RLS), staff get an empty list.
      supabase
        .from("courier_devices")
        .select("id,courier_id,platform,created_at,last_used_at,revoked_at")
        .eq("restaurant_id", id)
        .is("revoked_at", null),
    ]);
    if (couriers.error) throw couriers.error;
    if (devices.error) throw devices.error;
    return Response.json({ couriers: couriers.data, devices: devices.data }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    const body = z
      .object({
        id: z.uuid().nullish(),
        name: z.string().trim().min(2).max(60),
        phone: z.string().trim().max(30).nullish(),
        fee_cents: z.number().int().min(0).max(100000),
        active: z.boolean().default(true),
      })
      .parse(await request.json());
    const { data, error } = await supabase.rpc("save_courier", {
      p_restaurant: id,
      p_id: body.id ?? null,
      p_name: body.name,
      p_phone: body.phone || null,
      p_fee: body.fee_cents,
      p_active: body.active,
    });
    if (error) throw error;
    return Response.json({ id: data }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/restaurants/[id]/couriers", handleGET);
export const POST = withRequestLogging("/api/restaurants/[id]/couriers", handlePOST);
