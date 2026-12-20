import { logFailure, withRequestLogging } from "@/lib/observability/logger";
import { errorCode, errorStatus } from "@/lib/observability/core";
import { cookies } from "next/headers";
import { z } from "zod";
import { requireMember, serviceClient } from "@/lib/supabase/server";
import { apiError, checkOrigin, hash, noStore } from "@/lib/server-security";
import { withOrderAddress } from "@/lib/embed";
import { bestEffort, courierForCustomer } from "@/lib/courier";
import { restaurantPlan } from "@/lib/billing-server";
import { orderTxid, pixPayload, pixReceiptLink } from "@/lib/pix";
import { drainOutbox } from "@/lib/marketplaces/process";
import { afterResponse, marketplaceDeps } from "@/lib/marketplaces/server";
type Context = { params: Promise<{ id: string; orderId: string }> };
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
      .eq("guest_session_id", session.id)
      .eq("channel", "propria") // platform orders have no Fome Play tracking page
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
    let payment: { pix_code: string | null; pix_whatsapp: string | null; restaurant_name: string } | null = null;
    if (data.status === "aguardando_pagamento") {
      const [pixRow, rest] = await Promise.all([
        client.from("restaurant_pix").select("pix_key,merchant_name,merchant_city").eq("restaurant_id", id).maybeSingle(),
        client.from("restaurants").select("name,phone").eq("id", id).single(),
      ]);
      if (pixRow.error) logFailure(pixRow.error, "supabase.orders");
      if (rest.error) logFailure(rest.error, "supabase.orders");
      const name = rest.data?.name ?? "";
      payment = {
        restaurant_name: name,
        // Amount comes from the order saved by the server, never from the client.
        pix_code: pixRow.data
          ? pixPayload({
              key: pixRow.data.pix_key,
              name: pixRow.data.merchant_name,
              city: pixRow.data.merchant_city,
              amountCents: data.total_cents,
              txid: orderTxid(data.number),
            })
          : null,
        pix_whatsapp: rest.data?.phone
          ? pixReceiptLink({ phone: rest.data.phone, number: data.number, totalCents: data.total_cents, restaurantName: name })
          : null,
      };
    }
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
        ...(payment ?? {}),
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
    const channelOf = async () => {
      const { data: row, error: rowError } = await supabase
        .from("orders")
        .select("channel")
        .eq("restaurant_id", id)
        .eq("id", orderId)
        .maybeSingle();
      if (rowError) throw rowError;
      return row?.channel as string | undefined;
    };
    // A platform order is cancelled or refused only after the platform accepts it, through
    // /orders/[orderId]/platform; never directly from the board.
    if ((body.status === "cancelado" || body.status === "recusado") && ![undefined, "propria"].includes(await channelOf()))
      throw new Error("STALE_ORDER");
    const { data, error } = await supabase.rpc("advance_order", {
      p_restaurant: id,
      p_order: orderId,
      p_expected: body.expected_status,
      p_status: body.status,
      p_reason: body.reason || null,
      p_estimate: body.estimate || null,
    });
    if (error) {
      if (errorStatus(errorCode(error)) >= 500) throw error;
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
    // after the response; failures stay queued and show on the card as sync_error.
    afterResponse(async () => {
      const channel = await channelOf();
      if (channel && channel !== "propria") await drainOutbox(marketplaceDeps(), 20, orderId);
    });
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
