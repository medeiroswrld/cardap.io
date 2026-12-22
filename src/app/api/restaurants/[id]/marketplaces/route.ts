import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { requirePlan } from "@/lib/billing-server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { adapterFor } from "@/lib/marketplaces/server";
import { marketplaceSettings as status } from "@/lib/marketplaces/settings";

type Context = { params: Promise<{ id: string }> };
const channel = z.enum(["ifood", "99food"]);

// Links of the restaurant (settings card and board). Any member: the board shows link errors.
async function handleGET(_request: Request, { params }: Context) {
  try {
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id);
    return Response.json(await status(supabase, id), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

// Links a store: owner, Profissional plan, and the platform must confirm access to the store (with
// the restaurant's own iFood authorization when it connected, else the app's token).
async function handlePUT(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    await requirePlan(id, "marketplace_orders", supabase);
    const body = z.object({ channel, storeId: z.string().trim().min(1).max(64) }).parse(await request.json());
    if (!(await adapterFor(body.channel, { restaurantId: id }).checkStoreAccess(body.storeId))) {
      throw new Error("STORE_NOT_AUTHORIZED");
    }
    const { error } = await supabase.rpc("link_marketplace", {
      p_restaurant: id,
      p_channel: body.channel,
      p_store: body.storeId,
    });
    if (error) throw error;
    return Response.json(await status(supabase, id), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

// 99Food commission used to estimate the channel's fee in Financeiro; null clears it.
async function handlePATCH(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    await requirePlan(id, "marketplace_orders", supabase);
    const body = z.object({ food99FeePercent: z.number().min(0).max(60).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6).nullable() }).parse(await request.json());
    const { error } = await supabase.rpc("set_food99_fee", { p_restaurant: id, p_percent: body.food99FeePercent });
    if (error) throw error;
    return Response.json(await status(supabase, id), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

// Unlinking never needs the plan, so a restaurant whose plan dropped can stop receiving orders. It
// also drops the restaurant's own iFood authorization (and a connection with no store picked yet).
async function handleDELETE(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    const which = channel.parse(new URL(request.url).searchParams.get("channel"));
    const { error } = await supabase.rpc("unlink_marketplace", { p_restaurant: id, p_channel: which });
    if (error) throw error.message === "NOT_FOUND" ? new Error("STORE_NOT_LINKED") : error;
    return Response.json(await status(supabase, id), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/restaurants/[id]/marketplaces", handleGET);
export const PUT = withRequestLogging("/api/restaurants/[id]/marketplaces", handlePUT);
export const PATCH = withRequestLogging("/api/restaurants/[id]/marketplaces", handlePATCH);
export const DELETE = withRequestLogging("/api/restaurants/[id]/marketplaces", handleDELETE);
