"use client";
import { useState } from "react";
import { requestJson } from "@/lib/client-api";
import { money } from "@/lib/utils";
import type { OnlineMethod } from "@/lib/payments/types";
import type { RealOrder } from "@/lib/connected-types";
import { nothingToPay, timeLeft } from "./pix-payment";

/**
 * An order to be paid by card. The customer pays on Mercado Pago's page, in this same tab, and comes back
 * here: no card data is ever typed in Fome Play. `returned` only says the customer is back from there;
 * whether it was paid is always what the server says.
 */
export function CardPayment({
  order,
  restaurantId,
  returned,
  onChange,
}: {
  order: RealOrder;
  restaurantId: string;
  returned: boolean;
  onChange: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<OnlineMethod | null>(null);
  const [error, setError] = useState("");
  const over = nothingToPay(order);
  const left = order.pix_seconds_left ?? null;

  const change = async (method: OnlineMethod) => {
    setBusy(method);
    setError("");
    try {
      const now = await requestJson<Pick<RealOrder, "card_url">>(
        `/api/restaurants/${restaurantId}/orders/${order.id}/payment`,
        { method },
      );
      if (method === "cartao_online" && now.card_url) {
        // Busy while the browser goes, and working again for whoever comes back with the Back button.
        window.location.assign(now.card_url);
        setTimeout(() => setBusy(null), 5000);
        return;
      }
      await onChange();
    } catch (err) {
      setError((err as Error).message);
      // The page that was open may have been closed before the failure.
      await onChange();
    }
    setBusy(null);
  };
  const withPix = (
    <button type="button" className="button button-outline" disabled={!!busy} onClick={() => void change("pix")}>
      {busy === "pix" ? "Gerando o Pix…" : "Pagar com Pix"}
    </button>
  );

  return (
    <section className="pix-payment" aria-label="Pagamento com cartão">
      <h3>
        {over ? "Pagamento de " : "Pague "}
        {money(order.total_cents)} no cartão
      </h3>
      {over ? (
        <p role="status">{over}</p>
      ) : order.pix_state === "recusado" ? (
        <>
          <p role="status">
            {order.card_opened === false
              ? "Não deu para abrir o pagamento. Tente o cartão de novo ou pague com Pix."
              : "O pagamento não passou. Confira os dados do cartão, tente outro ou pague com Pix."}
          </p>
          <button
            type="button"
            className="button button-primary"
            disabled={!!busy}
            onClick={() => void change("cartao_online")}
          >
            {busy === "cartao_online" ? "Abrindo…" : order.card_opened === false ? "Tentar de novo" : "Tentar outro cartão"}
          </button>
          {withPix}
        </>
      ) : !order.card_url ? (
        <p role="status">Abrindo a página do cartão…</p>
      ) : (
        <>
          {returned ? (
            <p role="status">
              Conferindo o seu pagamento com o Mercado Pago. Assim que ele aprovar, o pedido vai para a cozinha. Se você
              ainda não pagou, continue por aqui:
            </p>
          ) : (
            <p>
              Você paga na página segura do Mercado Pago e volta para cá. Assim que for aprovado, o pedido vai direto
              para a cozinha.
            </p>
          )}
          <a className={`button ${returned ? "button-outline" : "button-primary"}`} href={order.card_url}>
            {returned ? "Voltar para a página do cartão" : "Pagar com cartão"}
          </a>
          {withPix}
        </>
      )}
      {!over && left !== null && <p>Você tem mais {timeLeft(left)} para pagar.</p>}
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      {order.pix_whatsapp && (
        <a className="button button-outline" href={order.pix_whatsapp} target="_blank" rel="noopener noreferrer">
          Preciso de ajuda com o pagamento
        </a>
      )}
    </section>
  );
}
