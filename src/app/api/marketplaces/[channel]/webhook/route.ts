import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { handleWebhook } from "@/lib/marketplaces/http";
import { afterResponse, marketplaceDeps } from "@/lib/marketplaces/server";
import type { Channel } from "@/lib/marketplaces/types";

type Context = { params: Promise<{ channel: string }> };

// Signing secrets per platform, read from env only (never logged).
const secretFor = (channel: Channel) =>
  channel === "ifood" ? process.env.IFOOD_CLIENT_SECRET : process.env.FOOD99_APP_SECRET;

async function handlePOST(request: Request, { params }: Context) {
  try {
    const { channel } = await params;
    // The signature covers the exact bytes sent, so read the raw text before any parsing.
    const rawBody = await request.text();
    const result = await handleWebhook(channel, rawBody, request.headers, { ...marketplaceDeps(), secretFor });
    if (result.after) afterResponse(result.after);
    return Response.json(result.body, { status: result.status, headers: noStore });
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/marketplaces/[channel]/webhook", handlePOST);
