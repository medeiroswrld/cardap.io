import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { courierTokenHash } from "@/lib/courier-auth";
import { normalizePoints } from "@/lib/courier";

async function handlePOST(request: Request) {
  try {
    const tokenHash = courierTokenHash(request);
    const body = z.object({ run_id: z.uuid(), points: z.array(z.unknown()).max(200) }).parse(await request.json());
    // Malformed points are dropped here: SQL would raise a raw cast error on them.
    const points = normalizePoints(body.points);
    if (points.length === 0) return Response.json({ accepted: 0 }, { headers: noStore });
    const { data, error } = await serviceClient().rpc("courier_push_locations", {
      p_token_hash: tokenHash,
      p_run: body.run_id,
      p_points: points,
    });
    if (error) throw error;
    return Response.json({ accepted: data?.accepted ?? 0 }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/courier/locations", handlePOST);
