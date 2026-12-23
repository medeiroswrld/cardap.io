/**
 * The situation of an order's payment on the menu (orders.pix_state, migrations 030 and 031), for the
 * routes and the screens: the automatic Pix, and the card, which came later and shares it. An order without
 * one (cash, card machine, the fixed Pix key, iFood) has null, and undefined before the migration.
 */
export type PixState =
  | "criando"
  | "pendente"
  | "recusado"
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

/** A provider's short code: the only part of its answers that goes in an address or on the screen. */
export const isShortCode = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_]{1,60}$/i.test(value);

/** Where the owner lands back from Mercado Pago: how the connection went and, when there is one, the code for why. */
export const pixReturnQuery = (result: string, reason?: unknown) => `?pix=${result}${isShortCode(reason) ? `&codigo=${reason}` : ""}`;

type Maybe = PixState | null | undefined;
type PixOrder = { status: string; pix_state?: Maybe; payment_method?: string | null };

/** The server still has a call to make to the provider (claim_order_payments). */
export const OPEN_PIX: PixState[] = ["criando", "pendente", "recusado", "cancelar", "devolver"];
/** The restaurant still has money to settle with the customer (resolve_order_pix). */
export const PIX_PROBLEMS: PixState[] = ["pago_cancelado", "devolucao_recusada"];
/** The customer did pay, whatever happened to the order afterwards. */
const PAID: PixState[] = ["pago", "divergente", "pago_cancelado", "devolver", "devolvido", "devolucao_recusada", "resolvido"];

const among = (states: PixState[], state: Maybe) => state != null && states.includes(state);
export const pixOpen = (state: Maybe) => among(OPEN_PIX, state);
export const pixPaid = (state: Maybe) => among(PAID, state);

export const paidByCard = (order: Pick<PixOrder, "payment_method">) => order.payment_method === "cartao_online";
/** What the team's buttons call the payment. */
export const paymentNoun = (order: Pick<PixOrder, "payment_method">) => (paidByCard(order) ? "pagamento" : "Pix");
// "O Pix de R$ 32,00 foi devolvido": the same sentences serve both.
const paymentOf = (order: PixOrder, total: string) =>
  paidByCard(order) ? `pagamento de ${total} no cartão` : `Pix de ${total}`;

/** Waiting for a payment that confirms itself: nobody has to look at the bank for it. */
export function waitsForPix(order: PixOrder) {
  return order.status === "aguardando_pagamento" && among(["criando", "pendente", "recusado"], order.pix_state);
}

/** Not an order for the team (yet): waiting for its payment, or cancelled because nobody paid. */
export function pixUnpaid(order: PixOrder) {
  return waitsForPix(order) || (order.status === "cancelado" && (order.pix_state === "cancelar" || order.pix_state === "cancelado"));
}

/** Cancelling an order that was paid returns the money (order_pix_on_close). */
export const cancelRefunds = (state: Maybe) => state === "pago" || state === "divergente";

type WaitingOrder = PixOrder & { created_at: string };
const minutesSince = (order: WaitingOrder, now: number) => (now - Date.parse(order.created_at)) / 60_000;

/**
 * Its 30 minutes are over, and so are the few the routine takes to close it: Mercado Pago stopped
 * answering or the authorization was lost. It may have been paid, so a person has to look.
 */
export const pixStuck = (order: WaitingOrder, now: number) => waitsForPix(order) && minutesSince(order, now) >= 33;

/** What the order's card on the board says while it waits for its payment. */
export function pixWaitingNote(order: WaitingOrder, now: number) {
  if (paidByCard(order)) {
    if (pixStuck(order, now))
      return "O prazo acabou e o Mercado Pago ainda não disse se este pagamento passou; ele pode estar em análise. Veja no app dele: se foi aprovado, confirme à mão; se não, cancele o pedido.";
    if (order.pix_state === "recusado") return "O pagamento não passou. O cliente ainda pode tentar outro cartão ou pagar com Pix.";
    return order.pix_state === "criando" ? "Abrindo a página do cartão…" : "Confirma sozinho assim que o cliente pagar.";
  }
  if (pixStuck(order, now))
    return "O prazo acabou e o Mercado Pago não respondeu. Veja no app dele se este Pix caiu: se caiu, confirme à mão; se não, cancele o pedido.";
  if (order.pix_state !== "criando") return "Confirma sozinho assim que o cliente pagar.";
  return minutesSince(order, now) < 1
    ? "Gerando o código do Pix…"
    : "O Mercado Pago ainda não gerou o código deste Pix. Se repetir, veja se a conta tem uma chave Pix cadastrada.";
}

/** What the team reads on the card, besides the payment line. */
export function pixTeamNote(order: PixOrder, total: string): { text: string; attention: boolean } | null {
  const payment = paymentOf(order, total);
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
            text: `O cliente pagou no ${paidByCard(order) ? "cartão" : "Pix"} um valor diferente de ${total}. Confira no app do Mercado Pago e confirme o pedido, ou cancele para devolver.`,
            attention: true,
          }
        : { text: `Confirmado com um ${paidByCard(order) ? "pagamento no cartão" : "Pix"} de valor diferente de ${total}.`, attention: false };
    case "devolver":
      return { text: `Devolvendo o ${payment} ao cliente…`, attention: false };
    case "devolvido":
      return { text: `O ${payment} foi devolvido ao cliente.`, attention: !["cancelado", "recusado"].includes(order.status) };
    case "pago_cancelado":
      return { text: `O cliente pagou ${paidByCard(order) ? `${total} no cartão` : `o Pix de ${total}`} depois do cancelamento.`, attention: true };
    case "devolucao_recusada":
      // Mostly the balance (the fee came out of it, and the whole amount goes back), or the account was disconnected.
      return { text: `O Mercado Pago não devolveu o ${payment} ao cliente. Confira se a conta está conectada e tem saldo.`, attention: true };
    case "resolvido":
      return { text: `${payment.replace(/^p/, "P")} já resolvido com o cliente.`, attention: false };
    default:
      return null;
  }
}

/** What the customer reads about money that has to come back, or that came with another amount. */
export function pixCustomerNote(order: PixOrder, total: string): { text: string; help: boolean } | null {
  const payment = paymentOf(order, total);
  switch (order.pix_state) {
    case "divergente":
      return order.status === "aguardando_pagamento"
        ? {
            text: `Recebemos um ${paidByCard(order) ? "pagamento no cartão" : "Pix"} com valor diferente do pedido. O restaurante está conferindo.`,
            help: true,
          }
        : null;
    case "devolver":
      return { text: `Estamos devolvendo o seu ${payment}.`, help: false };
    case "devolvido":
      return {
        text: paidByCard(order)
          ? `O seu ${payment} foi estornado. O valor aparece na fatura conforme o prazo do banco do cartão.`
          : `O seu ${payment} foi devolvido para a conta de onde saiu.`,
        help: false,
      };
    case "pago_cancelado":
      return {
        text: `O seu ${payment} ${paidByCard(order) ? "entrou" : "caiu"} depois que o pedido foi cancelado. O restaurante já foi avisado para devolver.`,
        help: true,
      };
    case "devolucao_recusada":
      return { text: `A devolução do seu ${payment} ainda não saiu. O restaurante já foi avisado.`, help: true };
    case "resolvido":
      return { text: `O restaurante marcou a devolução do seu ${payment} como resolvida. Se ainda falta algo, fale com ele.`, help: true };
    default:
      return null;
  }
}
