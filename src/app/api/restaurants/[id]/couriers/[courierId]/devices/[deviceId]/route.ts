import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

async function handleDELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; courierId: string; deviceId: string }> },
) {
  try {
    checkOrigin(request);
    const p = await params;
    const id = z.uuid().parse(p.id);
    z.uuid().parse(p.courierId);
    const deviceId = z.uuid().parse(p.deviceId);
    const { supabase } = await requireMember(id, true);
    const { error } = await supabase.rpc("revoke_courier_device", { p_restaurant: id, p_device: deviceId });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const DELETE = withRequestLogging(
  "/api/restaurants/[id]/couriers/[courierId]/devices/[deviceId]",
  handleDELETE,
);
