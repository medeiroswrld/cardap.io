import "server-only";
import { createHash } from "node:crypto";
import { errorCode, errorStatus } from "./observability/core";
import { logFailure } from "./observability/logger";
import { RateLimitError } from "./rate-limit-identity";
import { apiErrorMessages } from "./client-api";
export const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function checkOrigin(request: Request) {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (!configured) throw new Error("APP_URL_REQUIRED");
  const origin = request.headers.get("origin");
  if (origin !== new URL(configured).origin) throw new Error("ORIGIN_REJECTED");
  if (request.headers.get("sec-fetch-site") === "cross-site")
    throw new Error("ORIGIN_REJECTED");
}
export const noStore = { "Cache-Control": "private, no-store, max-age=0" };
export function apiError(error: unknown) {
  const message = errorCode(error);
  const status = errorStatus(message);
  logFailure(error);
  return Response.json(
    {
      error:
        message === "RATE_LIMITED"
          ? "Muitas tentativas em pouco tempo. Aguarde alguns minutos antes de tentar novamente ou chame a equipe."
          : message === "CLOSED"
            ? "O restaurante está com a conta bloqueada e não pode iniciar saídas agora. Fale com o restaurante."
          : ["PLAN_REQUIRED", "EMAIL_IN_USE", "INVALID_DOCUMENT", "BILLING_UNAVAILABLE", "FOUNDER_CONFIRM_REQUIRED", "WEAK_PASSWORD", "ASAAS_REJECTED", "HUMAN_CHECK_FAILED", "COURIER_TOKEN_INVALID", "PAIRING_CODE_INVALID", "RUN_NOT_ACTIVE", "ORDER_NOT_DISPATCHABLE", "COURIER_BUSY", "ALREADY_SETTLED", "LOCATION_THROTTLED", "TRACKING_NOT_IN_PLAN", "STORE_NOT_LINKED", "STORE_IN_USE", "STORE_NOT_AUTHORIZED", "MARKETPLACE_REJECTED", "MARKETPLACE_UNAVAILABLE", "PLATFORM_ORDER_ACTION", "DELIVERY_CODE_INVALID", "DELIVERY_CODE_REQUIRED", "CONNECT_EXPIRED", "CONNECT_CODE_INVALID", "PAYMENT_PENDING", "PAYMENT_UNAVAILABLE"].includes(message)
            ? apiErrorMessages[message]
          : message === "CUSTOMER_HAS_OPEN_ORDERS"
            ? "Este cliente tem pedido em andamento. Conclua ou cancele o pedido antes de excluir os dados."
          : message === "VIDEO_STORAGE_UNAVAILABLE"
            ? "O armazenamento de vídeos está indisponível. Tente novamente em instantes."
            : message === "VIDEO_UPLOAD_INCOMPLETE"
              ? "O envio do vídeo ainda não foi confirmado. Verifique sua conexão e tente novamente."
              : message === "STREAM_AUTH_FAILED"
                ? "O serviço de vídeos recusou o acesso. Confira a configuração do Cloudflare Stream antes de reenviar."
                : status === 503
                  ? "Serviço temporariamente indisponível. Tente novamente em instantes."
                  : status >= 500
                    ? "Ocorreu uma falha interna. Tente novamente em instantes."
                    : message === "GUEST_SESSION_EXPIRED"
                      ? "Sua sessão de pedidos expirou ou pertence a outro navegador. Fale com a equipe para acompanhar o pedido."
                      : status === 401
                        ? "Entre na sua conta para continuar."
                        : status === 403
                          ? "Acesso não permitido."
                          : "Não foi possível concluir a solicitação. Confira os dados e tente novamente.",
    },
    {
      status,
      headers:
        error instanceof RateLimitError
          ? { ...noStore, "Retry-After": String(error.retryAfter) }
          : noStore,
    },
  );
}
