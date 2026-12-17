import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { courierTokenHash } from "@/lib/courier-auth";

async function handleGET(request: Request) {
  try {
    const { data, error } = await serviceClient().rpc("courier_me", {
      p_token_hash: courierTokenHash(request),
    });
    if (error) throw error;
    return Response.json(data, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/courier/me", handleGET);
