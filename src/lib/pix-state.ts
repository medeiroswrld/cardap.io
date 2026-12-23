/**
 * The situation of an order's automatic Pix (orders.pix_state, migration 030), for the routes and the
 * screens. An order without one (cash, card, the fixed Pix key, iFood) has null, and undefined before
 * the migration.
 */
export type PixState =
  | "criando"
  | "pendente"
  | "manual"
  | "pago"
  | "divergente"
  | "pago_cancelado"
  | "cancelar"
  | "cancelado"
  | "devolver"
  | "devolvido"
  | "devolucao_recusada"
  | "resolvido";

type Maybe = PixState | null | undefined;
type PixOrder = { status: string; pix_state?: Maybe };

/** The server still has a call to make to the provider (claim_order_payments). */
export const OPEN_PIX: PixState[] = ["criando", "pendente", "cancelar", "devolver"];
/** The restaurant still has money to settle with the customer (resolve_order_pix). */
export const PIX_PROBLEMS: PixState[] = ["pago_cancelado", "devolucao_recusada"];
/** The customer did pay, whatever happened to the order afterwards. */
const PAID: PixState[] = ["pago", "divergente", "pago_cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"];

const among = (states: PixState[], state: Maybe) => state != null && states.includes(state);
export const pixOpen = (state: Maybe) => among(OPEN_PIX, state);
export const pixPaid = (state: Maybe) => among(PAID, state);

/** Waiting for a Pix that confirms itself: nobody has to look at the bank for it. */
export function waitsForPix(order: PixOrder) {
  return order.status === "aguardando_pagamento" && (order.pix_state === "criando" || order.pix_state === "pendente");
}

/** Not an order for the team (yet): waiting for its automatic Pix, or cancelled because nobody paid. */
export function pixUnpaid(order: PixOrder) {
  return waitsForPix(order) || (order.status === "cancelado" && (order.pix_state === "cancelar" || order.pix_state === "cancelado"));
}

/** Cancelling an order that was paid returns the money (order_pix_on_close). */
export const cancelRefunds = (state: Maybe) => state === "pago" || state === "divergente";

/** What the card says while the order waits for its automatic Pix, `minutes` after it was placed. */
export function pixWaitingNote(state: Maybe, minutes: number) {
  if (state !== "criando") return "Confirma sozinho assim que o cliente pagar.";
  return minutes < 1
    ? "Gerando o código do Pix…"
    : "O Mercado Pago ainda não gerou o código deste Pix. Se repetir, veja se a conta tem uma chave Pix cadastrada.";
}

/** What the team reads on the card, besides the payment line. */
export function pixTeamNote(order: PixOrder, total: string): { text: string; attention: boolean } | null {
  switch (order.pix_state) {
    case "manual":
      return order.status === "aguardando_pagamento"
        ? {
            text: "O Mercado Pago não gerou este Pix, então o cliente paga na sua chave: confira no seu banco antes de confirmar. Se repetir, veja se a conta do Mercado Pago tem uma chave Pix cadastrada.",
            attention: true,
          }
        : null;
    case "divergente":
      return order.status === "aguardando_pagamento"
        ? {
            text: `O cliente pagou no Pix um valor diferente de ${total}. Confira no app do Mercado Pago e confirme o pedido, ou cancele para devolver.`,
            attention: true,
          }
        : { text: `Confirmado com um Pix de valor diferente de ${total}.`, attention: false };
    case "devolver":
      return { text: `Devolvendo o Pix de ${total} ao cliente…`, attention: false };
    case "devolvido":
      return { text: `O Pix de ${total} foi devolvido ao cliente.`, attention: !["cancelado", "recusado"].includes(order.status) };
    case "pago_cancelado":
      return { text: `O cliente pagou o Pix de ${total} depois do cancelamento.`, attention: true };
    case "devolucao_recusada":
      return { text: `O Mercado Pago não devolveu o Pix de ${total} ao cliente.`, attention: true };
    case "resolvido":
      return { text: `Pix de ${total} já resolvido com o cliente.`, attention: false };
    default:
      return null;
  }
}

/** What the customer reads about money that has to come back, or that came with another amount. */
export function pixCustomerNote(order: PixOrder, total: string): { text: string; help: boolean } | null {
  switch (order.pix_state) {
    case "divergente":
      return order.status === "aguardando_pagamento"
        ? { text: "Recebemos um Pix com valor diferente do pedido. O restaurante está conferindo.", help: true }
        : null;
    case "devolver":
      return { text: `Estamos devolvendo o seu Pix de ${total}.`, help: false };
    case "devolvido":
      return { text: `O seu Pix de ${total} foi devolvido para a conta de onde saiu.`, help: false };
    case "pago_cancelado":
      return { text: `O seu Pix de ${total} caiu depois que o pedido foi cancelado. O restaurante já foi avisado para devolver.`, help: true };
    case "devolucao_recusada":
      return { text: `A devolução do seu Pix de ${total} ainda não saiu. O restaurante já foi avisado.`, help: true };
    case "resolvido":
      return { text: `O restaurante marcou a devolução do seu Pix de ${total} como resolvida. Se ainda falta algo, fale com ele.`, help: true };
    default:
      return null;
  }
}
