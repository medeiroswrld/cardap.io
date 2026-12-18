import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

async function handleDELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; courierId: string }> },
) {
  try {
    checkOrigin(request);
    const p = await params;
    const id = z.uuid().parse(p.id);
    const courierId = z.uuid().parse(p.courierId);
    const { supabase } = await requireMember(id, true);
    const { error } = await supabase.rpc("remove_courier", { p_restaurant: id, p_id: courierId });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const DELETE = withRequestLogging("/api/restaurants/[id]/couriers/[courierId]", handleDELETE);
