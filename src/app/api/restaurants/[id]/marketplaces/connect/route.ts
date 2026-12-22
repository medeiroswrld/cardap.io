import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { requireMember } from "@/lib/supabase/server";
import { requirePlan } from "@/lib/billing-server";
import { apiError, checkOrigin, noStore } from "@/lib/server-security";
import { finishIfoodConnect, startIfoodConnect } from "@/lib/marketplaces/connect";
import { connectDeps } from "@/lib/marketplaces/server";
import { marketplaceSettings } from "@/lib/marketplaces/settings";

type Context = { params: Promise<{ id: string }> };

// Conectar iFood (lib/marketplaces/connect.ts). Owner and Profissional plan, like linking a store.
async function owner(request: Request, params: Context["params"]) {
  checkOrigin(request);
  const id = z.uuid().parse((await params).id);
  const { supabase } = await requireMember(id, true);
  await requirePlan(id, "marketplace_orders", supabase);
  return { id, supabase };
}

// Step 1: the link code the owner types in the iFood Partner Portal.
async function handlePOST(request: Request, { params }: Context) {
  try {
    const { id } = await owner(request, params);
    return Response.json(await startIfoodConnect(id, connectDeps()), { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

// Step 3: the authorization code the portal gave the owner. Saves the restaurant's authorization and
// answers the stores it covers; the screen then links the store through PUT ../marketplaces, which
// checks access with this authorization.
async function handlePUT(request: Request, { params }: Context) {
  try {
    const { id, supabase } = await owner(request, params);
    const body = z.object({ authorizationCode: z.string().trim().min(1).max(512) }).parse(await request.json());
    const { merchants } = await finishIfoodConnect(id, body.authorizationCode, connectDeps());
    return Response.json({ ...(await marketplaceSettings(supabase, id)), stores: merchants }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/restaurants/[id]/marketplaces/connect", handlePOST);
export const PUT = withRequestLogging("/api/restaurants/[id]/marketplaces/connect", handlePUT);
