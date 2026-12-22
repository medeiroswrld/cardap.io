import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember, serviceClient } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { platformMessageOf } from "@/lib/marketplaces/http";
import { drainOutbox } from "@/lib/marketplaces/process";
import { adapterFor, marketplaceDeps } from "@/lib/marketplaces/server";
import type { Channel } from "@/lib/marketplaces/types";

// Board actions on platform orders (iFood, 99Food). Receiving and operating orders never checks
// the plan or billing: losing a real customer's order is worse.
type Context = { params: Promise<{ id: string; orderId: string }> };
type Db = Awaited<ReturnType<typeof requireMember>>["supabase"];
type PlatformOrderRow = {
  id: string;
  status: string;
  channel: Channel;
  external_id: string;
  // kind absent: the customer asked; 'merchant': our request is pending; 'merchant_refused': the platform said no.
  cancel_request: {
    reason?: string | null;
    kind?: string | null;
    dispute_id?: string | null;
    accept_reason?: string | null;
  } | null;
};
const OPEN = ["aguardando_aceite", "recebido", "em_preparo", "pronto", "saiu_para_entrega"];

// Generic message as `error` (apiError); a platform refusal also carries the platform's own text.
// STALE_ORDER: the order changed meanwhile, often through the platform itself (iFood concludes a
// test order about 20 minutes after dispatch, or the customer cancels). It says so, like the board's
// own status changes, instead of apiError's generic text; the board refreshes the list on a 409.
const STALE_PLATFORM_ORDER ="Este pedido já foi atualizado pela plataforma ou por outra pessoa. A lista foi atualizada.";
async function failure(error: unknown) {
  const response = apiError(error);
  const platformMessage = platformMessageOf(error);
  const stale = error instanceof Error && error.message === "STALE_ORDER";
  if (!platformMessage && !stale) return response;
  const body = await response.json();
  return Response.json(
    { ...body, ...(stale ? { error: STALE_PLATFORM_ORDER } : {}), ...(platformMessage ? { platformMessage } : {}) },
    { status: response.status, headers: noStore },
  );
}

// Platform decisions (customer request answered, our cancel request taken) applied by the server,
// with the staff member as actor for the audit trail. Idempotent and valid from any open state,
// so a later platform event for the same change is a no-op.
async function applyPlatform(
  order: PlatformOrderRow,
  kind: "cancelled" | "cancel_request_closed" | "merchant_cancel_requested",
  reason: string | null,
  actor: string,
) {
  const { data, error } = await serviceClient().rpc("apply_platform_event", {
    p_channel: order.channel,
    p_external_id: order.external_id,
    p_kind: kind,
    p_reason: reason,
    p_payload: {},
    p_actor: actor,
  });
  if (error) throw error;
  return data;
}

async function platformOrder(supabase: Db, id: string, orderId: string): Promise<PlatformOrderRow> {
  const { data, error } = await supabase
    .from("orders")
    .select("id,status,channel,external_id,cancel_request")
    .eq("restaurant_id", id)
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw error;
  if (!data || data.channel === "propria" || !data.external_id) throw new Error("NOT_FOUND");
  return data as PlatformOrderRow;
}

const ids = async (params: Context["params"]) => {
  const { id, orderId } = await params;
  return { id: z.uuid().parse(id), orderId: z.uuid().parse(orderId) };
};

// Cancellation reasons accepted by the platform for this order.
async function handleGET(_request: Request, { params }: Context) {
  try {
    const { id, orderId } = await ids(params);
    const { supabase } = await requireMember(id);
    const order = await platformOrder(supabase, id, orderId);
    const reasons = await adapterFor(order.channel, { restaurantId: id }).cancellationReasons(order.external_id);
    return Response.json({ reasons }, { headers: noStore });
  } catch (error) {
    return failure(error);
  }
}

const action = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("cancel"),
    code: z.string().trim().min(1).max(64),
    reason: z.string().trim().min(3).max(300),
  }),
  z.object({ action: z.literal("answer_cancel"), accept: z.boolean() }),
  z.object({ action: z.literal("retry_sync") }),
  // A restaurant cancellation the platform never answered: staff checked the portal.
  z.object({ action: z.literal("confirm_cancelled") }),
  // "Seguir com o pedido" (pending request) or "Entendi" (refusal notice): clears the request.
  z.object({ action: z.literal("keep_order") }),
  // iFood, the restaurant's own delivery: the customer's delivery code. iFood checks it and
  // concludes the order; then it is delivered here too.
  z.object({ action: z.literal("deliver_with_code"), code: z.string().trim().regex(/^\d{4,8}$/) }),
]);

async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const { id, orderId } = await ids(params);
    const { supabase, user } = await requireMember(id);
    const body = action.parse(await request.json());
    const order = await platformOrder(supabase, id, orderId);

    if (body.action === "cancel") {
      if (!OPEN.includes(order.status) || order.cancel_request?.kind === "merchant") throw new Error("STALE_ORDER");
      // The platform decides first (members cannot cancel platform orders through advance_order).
      // A 2xx only means the platform took the request: the order stays open as "Cancelamento
      // solicitado" until the platform's cancelled event (or its refusal) arrives.
      await adapterFor(order.channel, { restaurantId: id }).requestCancel(order.external_id, body.code, body.reason);
      return Response.json(await applyPlatform(order, "merchant_cancel_requested", body.reason, user.id), { headers: noStore });
    }

    if (body.action === "answer_cancel") {
      // Only a customer's request is answered here (ours carry a kind).
      // The answer goes to the customer's dispute (iFood Handshake Platform); without one there is
      // nothing to answer here.
      const disputeId = order.cancel_request?.dispute_id;
      if (!OPEN.includes(order.status) || !order.cancel_request || order.cancel_request.kind || !disputeId) {
        throw new Error("STALE_ORDER");
      }
      await adapterFor(order.channel, { restaurantId: id }).answerCancelRequest(order.external_id, body.accept, {
        id: disputeId,
        acceptReason: order.cancel_request.accept_reason ?? null,
      });
      // The platform confirmed the answer: reflect it now instead of waiting for its event.
      const data = body.accept
        ? await applyPlatform(order, "cancelled", order.cancel_request.reason || "Cancelamento pedido pelo cliente", user.id)
        : await applyPlatform(order, "cancel_request_closed", null, user.id);
      return Response.json(data, { headers: noStore });
    }

    if (body.action === "confirm_cancelled") {
      // Staff saw it cancelled on the platform's portal: applied with them as the actor.
      if (!OPEN.includes(order.status) || order.cancel_request?.kind !== "merchant") throw new Error("STALE_ORDER");
      const data = await applyPlatform(order, "cancelled", order.cancel_request.reason ?? null, user.id);
      return Response.json(data, { headers: noStore });
    }

    if (body.action === "keep_order") {
      // Member-scoped RPC (is_member, restaurant and platform checks, audit row in SQL).
      const { data, error } = await supabase.rpc("marketplace_keep_order", { p_restaurant: id, p_order: orderId });
      if (error) throw error;
      return Response.json(data, { headers: noStore });
    }

    if (body.action === "deliver_with_code") {
      // Columns from 024 only, so the other actions never depend on migration 026.
      const { data: row, error: rowError } = await supabase
        .from("orders")
        .select("fulfillment,external_logistics")
        .eq("restaurant_id", id)
        .eq("id", orderId)
        .single();
      if (rowError) throw rowError;
      if (
        order.channel !== "ifood" ||
        order.status !== "saiu_para_entrega" ||
        row.fulfillment !== "entrega" ||
        row.external_logistics === true
      ) {
        throw new Error("STALE_ORDER");
      }
      if (!(await adapterFor(order.channel, { restaurantId: id }).verifyDeliveryCode(order.external_id, body.code))) {
        throw new Error("DELIVERY_CODE_INVALID");
      }
      // iFood accepted the code and concludes the order; its CONCLUDED event may already have
      // delivered it here, which is the same outcome.
      const { data, error } = await supabase.rpc("advance_order", {
        p_restaurant: id,
        p_order: orderId,
        p_expected: "saiu_para_entrega",
        p_status: "entregue",
        p_reason: null,
        p_estimate: null,
      });
      if (error) {
        const { data: now } = await supabase
          .from("orders")
          .select("status")
          .eq("restaurant_id", id)
          .eq("id", orderId)
          .maybeSingle();
        if (now?.status === "entregue") return Response.json({ id: orderId, status: "entregue" }, { headers: noStore });
        throw error;
      }
      return Response.json(data, { headers: noStore });
    }

    // retry_sync: given-up or failed outbound actions of this order are sent again now.
    const deps = marketplaceDeps();
    const retried = await deps.db.retryOutbox(id, orderId);
    const result = await drainOutbox(deps, 20, orderId);
    const { data, error } = await supabase
      .from("orders")
      .select("sync_error")
      .eq("restaurant_id", id)
      .eq("id", orderId)
      .single();
    if (error) throw error;
    return Response.json({ retried, ...result, sync_error: data.sync_error }, { headers: noStore });
  } catch (error) {
    return failure(error);
  }
}

export const GET = withRequestLogging("/api/restaurants/[id]/orders/[orderId]/platform", handleGET);
export const POST = withRequestLogging("/api/restaurants/[id]/orders/[orderId]/platform", handlePOST);
