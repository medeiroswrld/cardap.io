import { logFailure, withRequestLogging } from "@/lib/observability/logger";
import { errorCode, errorStatus } from "@/lib/observability/core";
import { cookies } from "next/headers";
import { z } from "zod";
import { enforcePublicLimit } from "@/lib/rate-limit";
import { serviceClient } from "@/lib/supabase/server";
import { readBilling } from "@/lib/billing-server";
import { gateOrder } from "@/lib/plans";
import { orderPayload } from "@/lib/order-payload";
import { startCharge } from "@/lib/payments/server";
import { apiError, checkOrigin, hash, noStore } from "@/lib/server-security";
async function handlePOST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const payload = orderPayload.parse(await request.json());
    const token = (await cookies()).get(`guest_${id}`)?.value;
    if (!token) throw new Error("UNAUTHORIZED");
    await enforcePublicLimit(request, id, "order");
    if (payload.fulfillment === "mesa")
      await enforcePublicLimit(request, id, "order_table", payload.table_id);
    else await enforcePublicLimit(request, id, "order_online", hash(token));
    // Billing not in good standing pauses orders (the menu stays online); Essencial has no coupons.
    const service = serviceClient();
    // A failing billing read must never stop orders: readBilling then answers profissional/ativo.
    const { plan, state } = await readBilling(id);
    const gated = gateOrder(payload, plan, state);
    if (gated.blocked)
      return Response.json({ error: "CLOSED" }, { status: errorStatus("CLOSED"), headers: noStore });
    // Table orders omit `fulfillment` so the idempotency fingerprint of
    // pre-deploy pending orders still matches; the DB defaults it to 'mesa'.
    const { fulfillment, ...rest } = gated.payload;
    const { data, error } = await service.rpc("place_guest_order", {
      p_restaurant: id,
      p_token_hash: hash(token),
      p_key: payload.key,
      p_payload: fulfillment === "mesa" ? rest : gated.payload,
    });
    if (error) {
      const code = errorCode(error);
      if (errorStatus(code) >= 500) throw error;
      logFailure(error, "supabase.orders");
      return Response.json(
        { error: code },
        {
          status: errorStatus(code),
          headers: noStore,
        },
      );
    }
    // Automatic Pix or card (migrations 030 and 031): the order is placed whatever the provider answers.
    if (data?.pix_auto) await startCharge(data.id);
    return Response.json({ order: data }, { status: 201, headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging(
  "/api/restaurants/[id]/orders",
  handlePOST,
);

// The charge goes on being created after the response.
export const maxDuration = 60;
