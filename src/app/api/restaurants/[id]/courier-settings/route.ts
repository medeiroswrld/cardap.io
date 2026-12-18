import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";

async function handlePOST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    const body = z
      .object({
        rules: z.object({ fee_from_cash: z.boolean(), paid_failed_runs: z.boolean() }).optional(),
        // lat/lng both set or both null (clears the location).
        location: z
          .object({
            lat: z.number().finite().min(-90).max(90).nullable(),
            lng: z.number().finite().min(-180).max(180).nullable(),
          })
          .refine((l) => (l.lat === null) === (l.lng === null))
          .optional(),
      })
      .refine((b) => b.rules || b.location)
      .parse(await request.json());
    if (body.rules) {
      const { error } = await supabase.rpc("save_courier_rules", {
        p_restaurant: id,
        p_fee_from_cash: body.rules.fee_from_cash,
        p_paid_failed: body.rules.paid_failed_runs,
      });
      if (error) throw error;
    }
    if (body.location) {
      const { error } = await supabase.rpc("save_restaurant_location", {
        p_restaurant: id,
        p_lat: body.location.lat,
        p_lng: body.location.lng,
      });
      if (error) throw error;
    }
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/courier-settings", handlePOST);
