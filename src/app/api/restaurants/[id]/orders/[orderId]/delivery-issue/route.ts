import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string; orderId: string }> },
) {
  try {
    checkOrigin(request);
    const p = await params;
    const id = z.uuid().parse(p.id);
    const orderId = z.uuid().parse(p.orderId);
    const { supabase } = await requireMember(id);
    const { error } = await supabase.rpc("retry_delivery_issue", { p_restaurant: id, p_order: orderId });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/orders/[orderId]/delivery-issue", handlePOST);
