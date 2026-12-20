import { createHash, timingSafeEqual } from "node:crypto";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, noStore } from "@/lib/server-security";

const digest = (value: string) => createHash("sha256").update(value).digest();

async function handleGET(request: Request) {
  try {
    const secret = process.env.CRON_SECRET;
    const given = request.headers.get("authorization") ?? "";
    if (!secret || !timingSafeEqual(digest(given), digest(`Bearer ${secret}`)))
      return Response.json({ error: "Entre na sua conta para continuar." }, { status: 401, headers: noStore });
    const { data, error } = await serviceClient().rpc("purge_courier_locations");
    if (error) throw error;
    // Safety net for the 7-day raw marketplace events (the reconcile cron also purges them).
    const events = await serviceClient().rpc("purge_marketplace_events");
    if (events.error) throw events.error;
    return Response.json({ deleted: data ?? 0, events: events.data ?? 0 }, { headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const GET = withRequestLogging("/api/cron/purge-courier-locations", handleGET);
