import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { requireGuest } from "@/lib/guest-auth";
import { enforcePublicLimit } from "@/lib/rate-limit";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { paymentForCustomer } from "@/lib/payments/customer";
import { restartCharge } from "@/lib/payments/server";
import { paidByCard, waitsForPix } from "@/lib/pix-state";

type Context = { params: Promise<{ id: string; orderId: string }> };

// The customer's buttons in an order to be paid by card: another card after a refusal, or Pix instead
// (restartPayment in payments/engine.ts). Answers the payment the way the order's GET does.
async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const { id, orderId } = await params;
    z.uuid().parse(id);
    z.uuid().parse(orderId);
    const { method } = z.object({ method: z.enum(["cartao_online", "pix"]) }).parse(await request.json());
    const client = serviceClient();
    const guest = await requireGuest(id, client);
    const current = async () => {
      const { data, error } = await client
        .from("orders")
        .select("id,number,status,payment_method,total_cents,pix_state")
        .eq("restaurant_id", id)
        .eq("guest_session_id", guest)
        .eq("id", orderId)
        .maybeSingle();
      if (error) throw error;
      if (!data) throw new Error("NOT_FOUND");
      return data;
    };
    let order = await current();
    let result: Awaited<ReturnType<typeof restartCharge>> = "ok";
    if (paidByCard(order) && waitsForPix(order)) {
      await enforcePublicLimit(request, id, "order_online", orderId);
      result = await restartCharge(orderId, method);
      order = await current();
    }
    // Paid or closed meanwhile also answers the tap: the screen shows it.
    if (waitsForPix(order) && (order.payment_method !== method || order.pix_state === "recusado")) {
      const error =
        result === "ok"
          ? "Não dá mais para usar cartão neste pedido. Pague com Pix ou fale com o restaurante."
          : order.pix_state !== "recusado"
            ? "Não deu para trocar agora: o Mercado Pago não respondeu ou este pagamento ainda está em análise. Tente de novo em instantes."
            : method === "pix"
              ? "O Pix não pôde ser gerado agora. Tente de novo em instantes, use o cartão ou fale com o restaurante."
              : "A página do cartão não abriu agora. Tente de novo em instantes ou pague com Pix.";
      return Response.json({ error }, { status: result === "ok" ? 409 : 503, headers: noStore });
    }
    return Response.json(
      { status: order.status, payment_method: order.payment_method, ...(await paymentForCustomer(client, id, order)) },
      { headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/orders/[orderId]/payment", handlePOST);

// Up to a few calls of 6 s each to the provider.
export const maxDuration = 60;
