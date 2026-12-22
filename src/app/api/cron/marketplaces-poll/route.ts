import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { connectAvailable } from "@/lib/marketplaces/connect";
import { handlePoll } from "@/lib/marketplaces/http";
import { pollConnected } from "@/lib/marketplaces/process";
import { marketplaceDeps } from "@/lib/marketplaces/server";

// Called every 30 s by Supabase Cron (029, pg_cron + pg_net) with Bearer CRON_SECRET, only while a
// restaurant is connected through Conectar iFood: its events come by polling (no webhook).
// Without the Conectar iFood keys nothing is polled: those restaurants wait (5-minute reconcile).
async function handlePOST(request: Request) {
  try {
    const result = await handlePoll(request.headers.get("authorization"), {
      secret: process.env.CRON_SECRET,
      run: () =>
        connectAvailable(process.env)
          ? pollConnected(marketplaceDeps())
          : Promise.resolve({ polled: 0, processed: 0, pending: 0, errors: [] }),
    });
    return Response.json(
      result.status === 401 ? { error: "Entre na sua conta para continuar." } : result.body,
      { status: result.status, headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/cron/marketplaces-poll", handlePOST);

// The run stops starting work after 20 s; pg_net waits 25 s (029).
export const maxDuration = 30;
