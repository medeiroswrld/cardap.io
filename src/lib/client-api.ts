export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly code?: string,
    // A platform's own refusal text (iFood/99Food board actions), shown under the generic message.
    public readonly platformMessage?: string,
  ) {
    super(requestId ? `${message} Referência: ${requestId}` : message);
    this.name = "ApiRequestError";
  }
}
export function apiErrorCode(error: unknown): string | undefined {
  return error instanceof ApiRequestError ? error.code : undefined;
}
export const apiErrorMessages: Record<string, string> = {
  LOW_CONTRAST: "Essas cores deixam o texto difícil de ler. Escolha cores com mais contraste.",
  PRICE_CHANGED:
    "Um preço mudou. Remova o item da sacola e adicione novamente para conferir o valor atual.",
  OPTIONS_CHANGED:
    "Um ingrediente ou adicional mudou. Remova o item da sacola e escolha novamente.",
  UNAVAILABLE:
    "Um produto não está mais disponível. Revise sua sacola.",
  TABLE_ONLY:
    "Tem item na sacola que é só para pedidos na mesa. Escolha Mesa ou tire o item da sacola.",
  CLOSED: "O restaurante não está recebendo pedidos agora.",
  PICKUP_DISABLED: "Este restaurante não está aceitando pedidos para retirada agora.",
  DELIVERY_DISABLED: "Este restaurante não está fazendo entregas agora.",
  INVALID_ZONE: "Escolha um bairro atendido pela entrega.",
  INVALID_ADDRESS: "Confira rua e número do endereço de entrega.",
  BELOW_MINIMUM: "O pedido ainda não atingiu o valor mínimo para entrega.",
  INVALID_PAYMENT: "Esta forma de pagamento não está disponível agora. Escolha outra para continuar.",
  INVALID_CHANGE: "O troco precisa ser para um valor igual ou maior que o total, e só vale para dinheiro.",
  CUSTOMER_HAS_OPEN_ORDERS:
    "Este cliente tem pedido em andamento. Conclua ou cancele o pedido antes de excluir os dados.",
  COUPON_INVALID: "Cupom não encontrado.",
  COUPON_EXPIRED: "Este cupom expirou.",
  COUPON_MIN_ORDER: "Este cupom vale só para pedidos a partir do valor mínimo definido pelo restaurante.",
  COUPON_EXCEEDS_TOTAL: "O desconto não pode ser maior que o pedido. Adicione mais itens.",
  COUPON_DUPLICATE: "Já existe um cupom com esse código.",
  COUPON_USED: "Este cupom já foi usado em pedidos. Você pode pausá-lo.",
  DUE_DATE_REQUIRED: "Informe o vencimento da conta.",
  LIMIT_REACHED: "Limite de 20 origens atingido.",
  PLAN_REQUIRED: "Disponível no plano Profissional.",
  ASAAS_REJECTED: "O Asaas recusou a operação. Confira os dados e tente de novo.",
  EMAIL_IN_USE: "Este e-mail já tem conta. Entre para continuar.",
  HUMAN_CHECK_FAILED: "Não conseguimos confirmar que você não é um robô. Marque a verificação e tente de novo.",
  INVALID_DOCUMENT: "CPF ou CNPJ inválido.",
  BILLING_UNAVAILABLE: "Assinaturas indisponíveis no momento. Fale com a gente.",
  FOUNDER_CONFIRM_REQUIRED:
    "Você perde o preço de fundador ao trocar de plano ou ciclo. Confirme para continuar.",
  WEAK_PASSWORD: "Essa senha é fraca ou muito comum. Use pelo menos 8 caracteres, misturando letras e números.",
  UNAUTHORIZED: "Sua sessão expirou. Atualize a página e tente novamente.",
  GUEST_SESSION_EXPIRED: "Sua sessão expirou. Atualize a página e tente novamente.",
  COURIER_TOKEN_INVALID: "Este aparelho não está mais conectado. Peça um novo código ao restaurante.",
  PAIRING_CODE_INVALID: "Código inválido ou expirado. Peça um novo código ao restaurante.",
  RUN_NOT_ACTIVE: "Esta saída não está mais ativa. Atualize a tela.",
  ORDER_NOT_DISPATCHABLE: "Este pedido não pode ser despachado agora. Atualize a lista.",
  COURIER_BUSY: "Este entregador já tem uma saída em andamento.",
  ALREADY_SETTLED: "Este dia já foi acertado para este entregador.",
  LOCATION_THROTTLED: "Localização enviada muito rápido. Aguarde alguns segundos.",
  TRACKING_NOT_IN_PLAN: "O rastreamento está disponível no plano Profissional.",
  STORE_NOT_LINKED: "Esta loja não está vinculada ao Fome Play.",
  STORE_IN_USE: "Esta loja já está vinculada a outro restaurante.",
  STORE_NOT_AUTHORIZED:
    "O Fome Play ainda não tem acesso a esta loja. Autorize o Fome Play no portal do parceiro e tente de novo.",
  MARKETPLACE_REJECTED: "A plataforma recusou a operação. Atualize o pedido e tente de novo.",
  MARKETPLACE_UNAVAILABLE: "A plataforma não respondeu. Tente de novo em instantes.",
  PLATFORM_ORDER_ACTION: "Pedidos de plataforma são cancelados pelo botão da plataforma.",
  DELIVERY_CODE_INVALID: "Código de entrega incorreto. Confira com o cliente e tente de novo.",
  DELIVERY_CODE_REQUIRED: "Este pedido do iFood precisa do código de entrega do cliente.",
  CONNECT_EXPIRED: "O código do iFood expirou. Clique em Conectar iFood e comece de novo.",
  CONNECT_CODE_INVALID:
    "O iFood não aceitou este código de autorização. Ele vale 5 minutos e só funciona com o código mais recente, porque cada clique em Conectar iFood cria um novo. Clique em Cancelar e em Conectar iFood para começar de novo.",
  PAYMENT_PENDING:
    "Há pedidos esperando o pagamento agora. Espere esses pedidos terminarem e tente de novo. Se não param de chegar, pause os pedidos antes.",
  PAYMENT_UNAVAILABLE: "O Mercado Pago não respondeu. Tente de novo em instantes.",
  RATE_LIMITED:
    "Muitas tentativas em pouco tempo. Aguarde alguns minutos antes de tentar novamente ou chame a equipe.",
};
export async function requestJson<T>(
  url: string,
  body?: unknown,
  method = "POST",
): Promise<T> {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : method,
    headers:
      body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const reference = response.headers.get("X-Request-ID");
  const requestId =
    reference &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      reference,
    )
      ? reference
      : undefined;
  const data = await response.json().catch(() => {
    throw new ApiRequestError(
      "Não foi possível ler a resposta. Tente novamente.",
      response.status,
      requestId,
    );
  });
  if (!response.ok) {
    throw new ApiRequestError(
      (typeof data.error === "string" && Object.hasOwn(apiErrorMessages, data.error)
        ? apiErrorMessages[data.error]
        : data.error) || "Não foi possível concluir. Tente novamente.",
      response.status,
      requestId,
      typeof data.error === "string" && Object.hasOwn(apiErrorMessages, data.error)
        ? data.error
        : undefined,
      typeof data.platformMessage === "string" && data.platformMessage ? data.platformMessage : undefined,
    );
  }
  return data as T;
}
