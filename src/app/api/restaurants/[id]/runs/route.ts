import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

type Context = { params: Promise<{ id: string }> };

async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id);
    const body = z
      .object({ courier_id: z.uuid(), order_ids: z.array(z.uuid()).min(1).max(20) })
      .parse(await request.json());
    const { data, error } = await supabase.rpc("assign_run", {
      p_restaurant: id,
      p_courier: body.courier_id,
      p_orders: [...new Set(body.order_ids)],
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
    const { supabase } = await requireMember(id);
    const run = z.uuid().parse(new URL(request.url).searchParams.get("id"));
    const { error } = await supabase.rpc("unassign_run", { p_restaurant: id, p_run: run });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/runs", handlePOST);
export const DELETE = withRequestLogging("/api/restaurants/[id]/runs", handleDELETE);
