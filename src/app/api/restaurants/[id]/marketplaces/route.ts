import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { requirePlan } from "@/lib/billing-server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { getAdapter } from "@/lib/marketplaces/adapter";

type Context = { params: Promise<{ id: string }> };
type Db = Awaited<ReturnType<typeof requireMember>>["supabase"];
const channel = z.enum(["ifood", "99food"]);

async function status(supabase: Db, id: string) {
  const ifoodAvailable = Boolean(process.env.IFOOD_CLIENT_ID);
  const food99Available = Boolean(process.env.FOOD99_APP_ID);
  // No platform configured: nothing can be linked, so the card says "Em breve" without the database
  // (this also lets the app run before migration 024 is applied).
  if (!ifoodAvailable && !food99Available)
    return { links: [], ifoodAvailable, food99Available, food99FeePercent: null };
  const { data, error } = await supabase.rpc("marketplace_status", { p_restaurant: id });
  if (error) throw error;
  // Only whether each platform is configured and the owner's own fee setting; never the credentials.
  const { data: restaurant, error: feeError } = await supabase
    .from("restaurants")
    .select("food99_fee_percent")
    .eq("id", id)
    .single();
  if (feeError) throw feeError;
  const fee = restaurant?.food99_fee_percent;
  return {
    links: data ?? [],
    ifoodAvailable,
    food99Available,
    food99FeePercent: fee === null || fee === undefined ? null : Number(fee),
  };
}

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

// Links a store: owner, Profissional plan, and the platform must confirm access to the store.
async function handlePUT(request: Request, { params }: Context) {
  try {
    checkOrigin(request);
    const id = z.uuid().parse((await params).id);
    const { supabase } = await requireMember(id, true);
    await requirePlan(id, "marketplace_orders", supabase);
    const body = z.object({ channel, storeId: z.string().trim().min(1).max(64) }).parse(await request.json());
    if (!(await getAdapter(body.channel).checkStoreAccess(body.storeId))) throw new Error("STORE_NOT_AUTHORIZED");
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

// Unlinking never needs the plan, so a restaurant whose plan dropped can stop receiving orders.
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
