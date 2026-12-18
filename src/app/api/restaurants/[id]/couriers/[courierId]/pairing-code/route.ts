import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string; courierId: string }> },
) {
  try {
    checkOrigin(request);
    const p = await params;
    const id = z.uuid().parse(p.id);
    const courierId = z.uuid().parse(p.courierId);
    const { supabase } = await requireMember(id, true);
    const { data, error } = await supabase.rpc("create_pairing_code", { p_restaurant: id, p_courier: courierId });
    if (error) throw error;
    return Response.json(data, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/couriers/[courierId]/pairing-code", handlePOST);
