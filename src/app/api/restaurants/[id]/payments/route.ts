import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { requirePlan } from "@/lib/billing-server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { invalidateCatalog } from "@/lib/catalog-cache";
import { startPaymentConnect } from "@/lib/payments/connection";
import { paymentDeps } from "@/lib/payments/server";

type Context = { params: Promise<{ id: string }> };

// The restaurant's own payment account (lib/payments/connection.ts). Owner only; what the screen shows
// comes with the workspace. Connecting takes the Profissional plan, disconnecting never does.
async function handlePOST(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase, user } = await requireMember(id, true);
    await requirePlan(id, "pix_auto", supabase);
    // The provider's page where the owner authorizes Fome Play; it sends them back to the callback.
    return Response.json(await startPaymentConnect({ restaurantId: id, userId: user.id }, paymentDeps()), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

// "Aceitar cartão de crédito pelo cardápio": off until the owner turns it on. Off works on any plan.
async function handlePATCH(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { card } = z.object({ card: z.boolean() }).parse(await request.json());
    const { supabase } = await requireMember(id, true);
    if (card) await requirePlan(id, "pix_auto", supabase);
    const { error } = await supabase.rpc("set_online_card", { p_restaurant: id, p_enabled: card });
    if (error) throw error;
    await invalidateCatalog(supabase, id);
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

async function handleDELETE(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    const { error } = await supabase.rpc("disconnect_payments", { p_restaurant: id });
    if (error) throw error;
    // Without the account the menu stops offering the card, and Pix too when there is no fixed key.
    await invalidateCatalog(supabase, id);
    return Response.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/payments", handlePOST);
export const PATCH = withRequestLogging("/api/restaurants/[id]/payments", handlePATCH);
export const DELETE = withRequestLogging("/api/restaurants/[id]/payments", handleDELETE);
