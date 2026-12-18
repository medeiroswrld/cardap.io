import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { courierTokenHash } from "@/lib/courier-auth";

async function handlePOST(request: Request, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    const tokenHash = courierTokenHash(request);
    const orderId = z.uuid().parse((await params).orderId);
    const body = z
      .object({ result: z.enum(["entregue", "problema"]), reason: z.string().trim().max(200).optional() })
      .refine((b) => b.result !== "problema" || (b.reason?.length ?? 0) >= 3)
      .parse(await request.json());
    const { error } = await serviceClient().rpc("courier_finish_order", {
      p_token_hash: tokenHash,
      p_order: orderId,
      p_result: body.result,
      p_reason: body.result === "problema" ? body.reason! : null,
    });
    if (error) throw error;
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/courier/orders/[orderId]/finish", handlePOST);
