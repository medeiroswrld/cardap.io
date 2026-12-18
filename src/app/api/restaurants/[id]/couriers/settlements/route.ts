import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { requirePlan } from "@/lib/billing-server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { isFinanceDay } from "@/lib/finance";

type Context = { params: Promise<{ id: string }> };
const day = z
  .string()
  .refine((v) => isFinanceDay(v) && v >= "2000-01-01" && v <= "2100-12-31");

async function handleGET(request: Request, { params }: Context) {
  try {
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    await requirePlan(id, "courier_tracking", supabase);
    const parsed = day.parse(new URL(request.url).searchParams.get("day") ?? "");
    const { data, error } = await supabase.rpc("courier_day_summary", { p_restaurant: id, p_day: parsed });
    if (error) throw error;
    return Response.json(data, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    await requirePlan(id, "courier_tracking", supabase);
    const body = z.object({ courier_id: z.uuid(), day }).parse(await request.json());
    const { data, error } = await supabase.rpc("settle_courier_day", {
      p_restaurant: id,
      p_courier: body.courier_id,
      p_day: body.day,
    });
    if (error) throw error;
    return Response.json({ id: data }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

async function handleDELETE(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    const settlement = z.uuid().parse(new URL(request.url).searchParams.get("id"));
    const { error } = await supabase.rpc("undo_courier_settlement", { p_restaurant: id, p_settlement: settlement });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/restaurants/[id]/couriers/settlements", handleGET);
export const POST = withRequestLogging("/api/restaurants/[id]/couriers/settlements", handlePOST);
export const DELETE = withRequestLogging("/api/restaurants/[id]/couriers/settlements", handleDELETE);
