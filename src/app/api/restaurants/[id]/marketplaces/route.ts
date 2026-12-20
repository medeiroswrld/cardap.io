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
  const { data, error } = await supabase.rpc("marketplace_status", { p_restaurant: id });
  if (error) throw error;
  return { links: data ?? [] };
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
export const DELETE = withRequestLogging("/api/restaurants/[id]/marketplaces", handleDELETE);
