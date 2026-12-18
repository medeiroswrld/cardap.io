import Constants from "expo-constants";
import type { Point, SendResult } from "./queue";

export const API_URL: string =
  (Constants.expoConfig?.extra?.apiUrl as string | undefined) ?? "https://cardap-io-lilac.vercel.app";

export type Order = {
  id: string;
  number: number;
  status: string;
  customer_name: string | null;
  customer_phone: string | null;
  street: string | null;
  address_number: string | null;
  complement: string | null;
  reference: string | null;
  zone_name: string | null;
  payment_method: string;
  total_cents: number;
  change_for_cents: number | null;
  pix_paid: boolean;
  delivery_issue: string | null;
};

export type Me = {
  restaurant: { id: string; name: string };
  courier: { name: string };
  tracking: boolean;
  run: { id: string; status: "atribuida" | "em_rota"; orders: Order[] } | null;
};

/** Error bodies are `{ error: "<Portuguese message>" }`: callers branch on `status`, show `message`. */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const GENERIC = "Não foi possível falar com o servidor. Confira a internet e tente de novo.";

async function request<T>(path: string, init: { method?: string; token?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, GENERIC);
  }
  const json = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) throw new ApiError(res.status, json?.error || GENERIC);
  return json as T;
}

export function pair(code: string) {
  return request<{ token: string; restaurant: { id: string; name: string }; courier: { name: string } }>(
    "/api/courier/pair",
    { method: "POST", body: { code, platform: "android" } },
  );
}

export const getMe = (token: string) => request<Me>("/api/courier/me", { token });

export const startRun = (token: string, runId: string) =>
  request<{ id: string; status: string }>(`/api/courier/runs/${runId}/start`, { method: "POST", token });

export const finishOrder = (token: string, orderId: string, result: "entregue" | "problema", reason?: string) =>
  request<{ ok: true }>(`/api/courier/orders/${orderId}/finish`, {
    method: "POST",
    token,
    body: result === "problema" ? { result, reason } : { result },
  });

/** Maps an HTTP status of POST /locations to the queue's decision. */
export function statusToResult(status: number): SendResult {
  if (status >= 200 && status < 300) return "ok";
  // 409 run not active; 403 plan without tracking or restaurant blocked; 401 revoked pairing.
  if (status === 409 || status === 403 || status === 401) return "stop";
  return "retry"; // 429, 5xx, network (0) and anything unexpected
}

export async function pushLocations(
  token: string,
  runId: string,
  points: Point[],
): Promise<{ result: SendResult; status: number }> {
  try {
    await request("/api/courier/locations", { method: "POST", token, body: { run_id: runId, points } });
    return { result: "ok", status: 200 };
  } catch (e) {
    const status = e instanceof ApiError ? e.status : 0;
    return { result: statusToResult(status), status };
  }
}
