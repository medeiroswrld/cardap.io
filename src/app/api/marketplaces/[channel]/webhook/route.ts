import { withRequestLogging } from "@/lib/observability/logger";
import { apiError, noStore } from "@/lib/server-security";
import { bodyTooLarge, handleWebhook } from "@/lib/marketplaces/http";
import { afterResponse, marketplaceDeps } from "@/lib/marketplaces/server";
import type { Channel } from "@/lib/marketplaces/types";

type Context = { params: Promise<{ channel: string }> };

// Signing secrets per platform, read from env only (never logged). iFood signs each event with the
// secret of the app the store authorized: the Fome Play app or the Conectar iFood app.
const secretFor = (channel: Channel) =>
  channel === "ifood"
    ? [process.env.IFOOD_CLIENT_SECRET, process.env.IFOOD_CONNECT_CLIENT_SECRET]
    : process.env.FOOD99_APP_SECRET;

async function handlePOST(request: Request, { params }: Context) {
  try {
    const { channel } = await params;
    // Refuse a declared oversized body before reading it; handleWebhook checks the read size too.
    if (bodyTooLarge(request.headers))
      return Response.json({ error: "PAYLOAD_TOO_LARGE" }, { status: 413, headers: noStore });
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

// The after() work (20 s budget, fetch retries) runs within this limit.
export const maxDuration = 60;
