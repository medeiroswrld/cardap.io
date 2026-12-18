import { randomBytes } from "node:crypto";
import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/logger";
import { serviceClient } from "@/lib/supabase/server";
import { apiError, hash, noStore } from "@/lib/server-security";
import { rateLimitAddress, rateLimitHash } from "@/lib/rate-limit-identity";

async function handlePOST(request: Request) {
  try {
    const body = z
      .object({ code: z.string().regex(/^[0-9]{6}$/), platform: z.enum(["android", "web"]) })
      .parse(await request.json());
    const address = rateLimitAddress(request.headers, process.env.VERCEL === "1");
    const ipHash = rateLimitHash(process.env.RATE_LIMIT_HASH_KEY, "courier", "pair", address);
    // 32 random bytes, base64url (43 chars). Only the hash reaches the database; the token is never logged.
    const token = randomBytes(32).toString("base64url");
    const { data, error } = await serviceClient().rpc("courier_pair", {
      p_code: body.code,
      p_token_hash: hash(token),
      p_ip_hash: ipHash,
      p_platform: body.platform,
    });
    if (error) throw error;
    // courier_pair returns (not raises) a wrong code so the attempt stays counted: never hand out a token then.
    if (!data || typeof data !== "object" || "error" in data) throw new Error("PAIRING_CODE_INVALID");
    return Response.json(
      { token, restaurant: data.restaurant, courier: data.courier },
      { headers: noStore },
    );
  } catch (error) {
    return apiError(error);
  }
}

export const POST = withRequestLogging("/api/courier/pair", handlePOST);
