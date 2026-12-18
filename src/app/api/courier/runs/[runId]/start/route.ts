import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { courierTokenHash } from "@/lib/courier-auth";

async function handlePOST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  try {
    const tokenHash = courierTokenHash(request);
    const runId = z.uuid().parse((await params).runId);
    const { error } = await serviceClient().rpc("courier_start_run", {
      p_token_hash: tokenHash,
      p_run: runId,
    });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/courier/runs/[runId]/start", handlePOST);
