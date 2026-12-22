import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";
import { courierTokenHash } from "@/lib/courier-auth";
import { adapterFor } from "@/lib/marketplaces/server";
import type { Channel } from "@/lib/marketplaces/types";

type Db = ReturnType<typeof serviceClient>;

// iFood (the restaurant's own delivery) may conclude the order only with the customer's delivery
// code. Same checks as courier_finish_order (device, run on the way, this courier's order).
async function deliveryCodeTarget(db: Db, tokenHash: string, orderId: string) {
  const { data, error } = await db.rpc("courier_delivery_code_target", { p_token_hash: tokenHash, p_order: orderId });
  // restaurant_id since 027: the order's iFood calls use its restaurant's own authorization.
  if (!error) return data as { channel: Channel; external_id: string; restaurant_id?: string; required: boolean };
  // Before migration 026 there is no code to check.
  if (error.code === "PGRST202") return null;
  throw error;
}

async function handlePOST(request: Request, { params }: { params: Promise<{ orderId: string }> }) {
  try {
    const tokenHash = courierTokenHash(request);
    const orderId = z.uuid().parse((await params).orderId);
    const body = z
      .object({
        result: z.enum(["entregue", "problema"]),
        reason: z.string().trim().max(200).optional(),
        code: z.string().trim().regex(/^\d{4,8}$/).optional(),
      })
      .refine((b) => b.result !== "problema" || (b.reason?.length ?? 0) >= 3)
      .parse(await request.json());
    const db = serviceClient();
    let verified = false;
    if (body.result === "entregue") {
      const target = await deliveryCodeTarget(db, tokenHash, orderId);
      if (target?.required) {
        if (!body.code) throw new Error("DELIVERY_CODE_REQUIRED");
        if (!(await adapterFor(target.channel, { restaurantId: target.restaurant_id }).verifyDeliveryCode(target.external_id, body.code))) {
          throw new Error("DELIVERY_CODE_INVALID");
        }
        verified = true;
      }
    }
    const { error } = await db.rpc("courier_finish_order", {
      p_token_hash: tokenHash,
      p_order: orderId,
      p_result: body.result,
      p_reason: body.result === "problema" ? body.reason! : null,
    });
    if (error) {
      // iFood concludes the order once it accepts the code: its CONCLUDED event may get here first.
      if (verified) {
        const { data } = await db.from("orders").select("status").eq("id", orderId).maybeSingle();
        if (data?.status === "entregue") return Response.json({ ok: true }, { headers: noStore });
      }
      throw error;
    }
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/courier/orders/[orderId]/finish", handlePOST);
