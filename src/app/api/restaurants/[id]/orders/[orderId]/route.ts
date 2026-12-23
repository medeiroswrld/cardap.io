import { logFailure, withRequestLogging } from "@/lib/observability/logger";
import { errorCode, errorStatus } from "@/lib/observability/core";
import { cookies } from "next/headers";
import { z } from "zod";
import { requireMember, serviceClient } from "@/lib/supabase/server";
import { apiError, checkOrigin, hash, noStore } from "@/lib/server-security";
import { withOrderAddress } from "@/lib/embed";
import { bestEffort, courierForCustomer } from "@/lib/courier";
import { restaurantPlan } from "@/lib/billing-server";
import { orderTxid, pixHelpLink, pixPayload, pixReceiptLink } from "@/lib/pix";
import { pixCustomerNote, pixOpen, waitsForPix, type PixState } from "@/lib/pix-state";
import { syncPayment } from "@/lib/payments/server";
import { drainOutbox } from "@/lib/marketplaces/process";
import { afterResponse, marketplaceDeps } from "@/lib/marketplaces/server";
type Context = { params: Promise<{ id: string; orderId: string }> };
type Client = ReturnType<typeof serviceClient>;
type PixOrder = { id: string; number: number; status: string; payment_method: string | null; total_cents: number };

// What the customer pays and who to call about it. The automatic Pix brings its own code and time left;
// with the fixed key the code is made here and the customer sends the receipt.
async function pixForCustomer(client: Client, restaurantId: string, order: PixOrder) {
  if (order.payment_method !== "pix") return null;
  // Read apart from the order: the column only exists after migration 030 (42703 until then). Any other
  // failure ends the answer: taken for "no automatic Pix", it would show the fixed key next to a live QR.
  const { data: row, error } = await client.from("orders").select("pix_state").eq("id", order.id).maybeSingle();
  if (error && error.code !== "42703") throw error;
  const pix_state: PixState | null = row?.pix_state ?? null;
  const waiting = order.status === "aguardando_pagamento";
  if (!waiting && !pixCustomerNote({ status: order.status, pix_state }, "")?.help) return { pix_state };
  const automatic = pix_state !== null && pix_state !== "manual";
  const none = Promise.resolve({ data: null, error: null });
  const [charge, key, restaurant] = await Promise.all([
    waitsForPix({ status: order.status, pix_state })
      ? client.from("order_payments").select("qr_code,expires_at").eq("order_id", order.id).maybeSingle()
      : none,
    waiting && !automatic
      ? client.from("restaurant_pix").select("pix_key,merchant_name,merchant_city").eq("restaurant_id", restaurantId).maybeSingle()
      : none,
    client.from("restaurants").select("name,phone").eq("id", restaurantId).single(),
  ]);
  for (const read of [charge, key, restaurant]) if (read.error) logFailure(read.error, "supabase.orders");
  const name = restaurant.data?.name ?? "";
  const phone = restaurant.data?.phone;
  const message = { phone: phone ?? "", number: order.number, totalCents: order.total_cents, restaurantName: name };
  return {
    pix_state,
    restaurant_name: name,
    // Amount comes from the order saved by the server, never from the client.
    pix_code: automatic
      ? (charge.data?.qr_code ?? null)
      : key.data
        ? pixPayload({
            key: key.data.pix_key,
            name: key.data.merchant_name,
            city: key.data.merchant_city,
            amountCents: order.total_cents,
            txid: orderTxid(order.number),
          })
        : null,
    // Counted here: the phone's clock may be wrong. Negative: how long ago the time ended.
    pix_seconds_left: charge.data ? Math.round((Date.parse(charge.data.expires_at) - Date.now()) / 1000) : null,
    pix_whatsapp: !phone ? null : automatic ? pixHelpLink(message) : pixReceiptLink(message),
  };
}

async function handleGET(_request: Request, { params }: Context) {
  try {
    const { id, orderId } = await params;
    z.uuid().parse(id);
    z.uuid().parse(orderId);
    const token = (await cookies()).get(`guest_${id}`)?.value;
    if (!token) throw new Error("GUEST_SESSION_EXPIRED");
    const client = serviceClient();
    const { data: session, error: sessionError } = await client
      .from("guest_sessions")
      .select("id")
      .eq("restaurant_id", id)
      .eq("token_hash", hash(token))
      .gt("expires_at", new Date().toISOString())
      .maybeSingle();
    if (sessionError) throw sessionError;
    if (!session) throw new Error("GUEST_SESSION_EXPIRED");
    const { data, error } = await client
      .from("orders")
      .select(
        "id,number,table_id,status,fulfillment,delivery_fee_cents,payment_method,change_for_cents,coupon_code,discount_cents,total_cents,created_at,estimate_minutes,cancellation_reason,run_id,dining_tables(number),order_addresses(zone_name,street,number,complement,reference),order_items(*),order_status_events(status,created_at)",
      )
      .eq("restaurant_id", id)
      // Platform orders have no guest session, so this also keeps them out of the tracking page.
      .eq("guest_session_id", session.id)
      .eq("id", orderId)
      .single();
    if (error && error.code !== "PGRST116") throw error;
    if (!data)
      return Response.json(
        { error: "Pedido não encontrado." },
        { status: 404, headers: noStore },
      );
    const { data: restaurant, error: restaurantError } =
      data.status === "entregue"
        ? await client
            .from("restaurants")
            .select("google_review_url,feedback_enabled")
            .eq("id", id)
            .single()
        : { data: null, error: null };
    if (restaurantError) logFailure(restaurantError, "supabase.orders");
    const pix = await pixForCustomer(client, id, data);
    // The customer is waiting: ask the provider too, at most every 15 s, in case its notice is late or lost
    // (sooner while there is no code to pay yet).
    if (pixOpen(pix?.pix_state)) afterResponse(() => syncPayment(orderId, pix?.pix_state === "criando" ? 5 : 15));
    // Courier only while this guest's order is out for delivery in an active run; first name and last position, never phone.
    let courier: (NonNullable<ReturnType<typeof courierForCustomer>> & { restaurant: { lat: number; lng: number } | null }) | null = null;
    const runId = data.run_id;
    if (data.status === "saiu_para_entrega" && runId) {
      courier = await bestEffort(async () => {
        const { data: run, error: runError } = await client
          .from("delivery_runs")
          .select("status,couriers(name,last_lat,last_lng,last_seen_at)")
          .eq("restaurant_id", id)
          .eq("id", runId)
          .maybeSingle();
        if (runError) throw runError;
        const person = Array.isArray(run?.couriers) ? run.couriers[0] : run?.couriers;
        if (!run || !person) return null;
        const visible = courierForCustomer({
          status: data.status,
          runStatus: run.status,
          plan: await restaurantPlan(id, client),
          courier: person,
        });
        if (!visible) return null;
        // The restaurant pin is exposed only together with a visible courier.
        const { data: pin, error: pinError } = await client
          .from("restaurants")
          .select("location_lat,location_lng")
          .eq("id", id)
          .maybeSingle();
        if (pinError) logFailure(pinError, "supabase.orders");
        return {
          ...visible,
          restaurant:
            pin?.location_lat != null && pin?.location_lng != null
              ? { lat: pin.location_lat, lng: pin.location_lng }
              : null,
        };
      }, (error) => logFailure(error, "supabase.orders"));
    }
    const { run_id: _runId, ...order } = data;
    void _runId;
    return Response.json(
      {
        ...withOrderAddress(order),
        courier,
        ...(pix ?? {}),
        google_review_url: restaurant?.google_review_url || "",
        feedback_enabled: restaurant?.feedback_enabled ?? true,
      },
      { headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}
async function handlePATCH(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const { id, orderId } = await params;
    z.uuid().parse(id);
    z.uuid().parse(orderId);
    const { supabase } = await requireMember(id);
    const body = z
      .object({
        status: z.enum([
          "recebido",
          "em_preparo",
          "pronto",
          "saiu_para_entrega",
          "entregue",
          "recusado",
          "cancelado",
        ]),
        expected_status: z.enum([
          "aguardando_pagamento",
          "aguardando_aceite",
          "recebido",
          "em_preparo",
          "pronto",
          "saiu_para_entrega",
        ]),
        reason: z.string().max(300).optional(),
        estimate: z.number().int().min(1).max(180).optional(),
      })
      .parse(await request.json());
    const { data, error } = await supabase.rpc("advance_order", {
      p_restaurant: id,
      p_order: orderId,
      p_expected: body.expected_status,
      p_status: body.status,
      p_reason: body.reason || null,
      p_estimate: body.estimate || null,
    });
    if (error) {
      // advance_order refuses to cancel or refuse a platform order: that goes through
      // /orders/[orderId]/platform, after the platform accepts.
      if (error.message === "PLATFORM_ORDER_ACTION" || errorStatus(errorCode(error)) >= 500) throw error;
      logFailure(error, "supabase.orders");
      return Response.json(
        {
          error:
            error.message === "STALE_ORDER"
              ? "Este pedido já foi atualizado por outra pessoa. A lista foi atualizada."
              : "O pedido mudou ou a transição não é permitida. Atualize e tente novamente.",
        },
        { status: errorStatus(errorCode(error)), headers: noStore },
      );
    }
    // The transition queued the platform call (platform orders only) in its transaction: send it
    // after the response; failures stay queued and show on the card as sync_error. For an own
    // order the claim simply returns nothing.
    afterResponse(() => drainOutbox(marketplaceDeps(), 20, orderId));
    // Same for its automatic Pix: a closed order has its charge cancelled or its money returned, and one
    // confirmed by hand can no longer be paid. Nothing to claim for the others.
    afterResponse(() => syncPayment(orderId, 0));
    return Response.json(data, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging(
  "/api/restaurants/[id]/orders/[orderId]",
  handleGET,
);

export const PATCH = withRequestLogging(
  "/api/restaurants/[id]/orders/[orderId]",
  handlePATCH,
);

// The calls to the provider go on after the response.
export const maxDuration = 60;
