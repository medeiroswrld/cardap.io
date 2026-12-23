import { ApiRequestError } from "./client-api";

// "Meus pedidos" keeps up to 30 order ids on the phone, but only the guest session that placed an
// order (12 h) can read it. Ids from an older session answer 404 and come back in `gone`, so the
// page drops them instead of hiding the current order. Any other failure rejects.
export async function loadGuestOrders<T>(ids: string[], load: (id: string) => Promise<T>) {
  const gone: string[] = [];
  const results = await Promise.all(
    ids.map((id) =>
      load(id).then(
        (order) => ({ order }),
        (error: unknown) => {
          if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
          gone.push(id);
          return null;
        },
      ),
    ),
  );
  return { orders: results.flatMap((result) => (result ? [result.order] : [])), gone };
}

/**
 * How the customer came back from Mercado Pago's page (the addresses of payments/mercadopago.ts): "feito"
 * after paying, "voltou" when the card was refused or they gave up. It only chooses words: whether the order
 * was paid is always what the server says.
 */
export type CardReturn = "feito" | "voltou";

// Mercado Pago's app opens the phone's own browser to come back, which may not be the one of the order: it
// has no session here (401) or has one of another visit (404).
const ELSEWHERE: Record<CardReturn, string> = {
  feito:
    "Se o pagamento foi aprovado, o restaurante já recebeu o seu pedido. Para acompanhar, volte ao navegador ou aplicativo em que você fez o pedido.",
  voltou:
    "O pagamento não foi concluído. Para tentar de novo ou pagar com Pix, volte ao navegador ou aplicativo em que você fez o pedido.",
};

/** What the order's screen says when it could not read the order. */
export function trackingError(error: unknown, returned: CardReturn | null): string {
  const elsewhere = error instanceof ApiRequestError && (error.status === 401 || error.status === 404);
  return returned && elsewhere ? ELSEWHERE[returned] : (error as Error).message;
}
