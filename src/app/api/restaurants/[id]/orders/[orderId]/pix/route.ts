import { z } from "zod";
import { logFailure, withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { syncPayment } from "@/lib/payments/server";
import { pixOpen } from "@/lib/pix-state";

type Context = { params: Promise<{ id: string; orderId: string }> };

// The team's buttons on a payment made on the menu, Pix or card. check: "Conferir Pix", ask the provider now.
// refund: "Devolver Pix". resolved: "Já resolvi", settled with the customer. Answers the order's situation.
async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const { id, orderId } = await params;
    z.uuid().parse(id);
    z.uuid().parse(orderId);
    const { supabase } = await requireMember(id);
    const { action } = z.object({ action: z.enum(["check", "refund", "resolved"]) }).parse(await request.json());
    const current = async () => {
      const { data, error } = await supabase
        .from("orders")
        .select("status,pix_state")
        .eq("restaurant_id", id)
        .eq("id", orderId)
        .single();
      if (error) throw error;
      return data;
    };
    if (action === "check") {
      // syncPayment runs with the service role: the order has to be this restaurant's.
      await current();
    } else {
      const { error } = await supabase.rpc("resolve_order_pix", {
        p_restaurant: id,
        p_order: orderId,
        p_refund: action === "refund",
      });
      if (error) {
        if (error.message !== "STALE_ORDER") throw error;
        logFailure(error, "supabase.orders");
        return Response.json(
          { error: "Este pagamento já foi atualizado por outra pessoa. A lista foi atualizada." },
          { status: 409, headers: noStore },
        );
      }
    }
    let result = action === "resolved" ? "ok" : await syncPayment(orderId, 0);
    let order = await current();
    if (action === "check" && result === "skipped" && pixOpen(order.pix_state)) {
      // Another server is asking right now (the customer's screen does it too): its answer takes a moment.
      await new Promise((done) => setTimeout(done, 1500));
      result = await syncPayment(orderId, 0);
      order = await current();
    }
    if (action === "check" && result !== "ok" && pixOpen(order.pix_state)) throw new Error("PAYMENT_UNAVAILABLE");
    return Response.json(order, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/orders/[orderId]/pix", handlePOST);

// A few calls of up to 6 s each to the provider.
export const maxDuration = 60;
