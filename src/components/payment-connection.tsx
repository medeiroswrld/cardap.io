"use client";
import { useState } from "react";
import { requestJson } from "@/lib/client-api";
import type { Workspace } from "@/lib/connected-types";
import type { ConnectResult } from "@/lib/payments/connection";
import { isShortCode } from "@/lib/pix-state";
import { Button } from "./ui/button";

/** What the owner reads when Mercado Pago sends them back (?pix= and ?codigo=, from the callback route). */
const PIX_RETURN: Record<ConnectResult | "cancelado" | "expirado" | "erro", string> = {
  conectado: "Mercado Pago conectado. Faça um pedido pequeno no Pix para conferir: ele se confirma sozinho.",
  recusado: "O Mercado Pago não aceitou a autorização. Conecte de novo.",
  andamento:
    "Há pedidos esperando o pagamento na conta atual. Espere esses pedidos terminarem e conecte a outra conta. Se não param de chegar, pause os pedidos antes.",
  teste: "Essa é uma conta de teste do Mercado Pago. Conecte a conta de verdade do restaurante.",
  cancelado: "A autorização foi cancelada no Mercado Pago. Nada mudou.",
  expirado: "O prazo para conectar acabou. Comece de novo.",
  erro: "Não foi possível concluir a conexão com o Mercado Pago. Tente de novo em instantes.",
};

export function pixReturnNotice(result: string | null, reason: string | null) {
  if (result === null || !Object.hasOwn(PIX_RETURN, result)) return null;
  const message = PIX_RETURN[result as keyof typeof PIX_RETURN];
  return { connected: result === "conectado", message: isShortCode(reason) ? `${message} (código: ${reason})` : message };
}

// Nothing in the account to fix: it did not answer in time, something failed there or here, or our keys or
// the authorization were missing then (without them now, this is not on the screen).
const PASSING =
  /^(no_answer|unexpected_answer|internal(_error)?|http_(408|423|425|429|5\d\d)|resource_locked|usage_quota_exceeded|idempotency_\w+|not_configured|not_connected|(invalid|expired)_grant|unauthorized_client|renewing|reconnected)$/;

// What the owner can do about it, by Mercado Pago's code. It documents none for an account without a Pix
// key, the usual cause, so that one is only suggested.
function chargeTip({ code, card }: { code: string; card: boolean }) {
  if (PASSING.test(code)) return "Costuma ser passageiro: o próximo pedido tenta de novo.";
  if (code === "PA_UNAUTHORIZED_RESULT_FROM_POLICIES")
    return "Ele não liberou essa conta para cobrar pela internet: fale com o suporte do Mercado Pago.";
  if (code === "invalid_users_involved")
    return "Ele não mistura conta de teste com conta de verdade: desconecte e conecte a sua conta.";
  return card
    ? "Se continuar, desligue o cartão abaixo. Para o Pix, a conta precisa ter uma chave Pix, cadastrada no app do Mercado Pago."
    : "Se a conta não tem chave Pix, cadastre uma no app do Mercado Pago e faça outro pedido.";
}

/** The restaurant's own Mercado Pago account: with it, the Pix of the menu confirms itself and the card can be taken. */
export function PaymentConnection({
  restaurantId,
  payments,
  inPlan,
  hasKey,
  busy,
  onChanged,
}: {
  restaurantId: string;
  payments: NonNullable<Workspace["payments"]>;
  /** False on Essencial, for an account connected before a plan change. */
  inPlan: boolean;
  /** The fixed key (PixSettings), which takes over when there is no account. */
  hasKey: boolean;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const endpoint = `/api/restaurants/${restaurantId}/payments`;
  const disabled = busy || working;
  const accountWorks = inPlan && payments.available && payments.connected && !payments.broken;

  async function run(work: () => Promise<void>) {
    setError("");
    setWorking(true);
    try {
      await work();
    } catch (err) {
      setError((err as Error).message);
      setWorking(false);
    }
  }
  // Leaves for Mercado Pago's page: the button stays busy while the browser goes, and works again for
  // someone who comes back with the browser's Back button.
  const connect = () =>
    void run(async () => {
      const { url } = await requestJson<{ url: string }>(endpoint, {});
      window.location.assign(url);
      setTimeout(() => setWorking(false), 5000);
    });
  const disconnect = () => {
    const after = hasKey
      ? "Os próximos pedidos com Pix usam a sua chave e a equipe confirma cada um."
      : "No cardápio, o Pix volta a ser pago na entrega ou na retirada.";
    const card = payments.card ? " O cartão pelo cardápio também para." : "";
    // Without the account the refund is refused, and the team has to settle it by hand.
    const paid = " Pedido já pago só é devolvido por aqui com a conta conectada: se for cancelar algum, cancele antes.";
    if (!window.confirm(`Desconectar o Mercado Pago? ${after}${card}${paid}`)) return;
    void run(async () => {
      await requestJson(endpoint, {}, "DELETE");
      await onChanged();
      setWorking(false);
    });
  };
  const takeCard = (card: boolean) =>
    void run(async () => {
      await requestJson(endpoint, { card }, "PATCH");
      await onChanged();
      setWorking(false);
    });

  return (
    <section className="admin-panel connected-panel form-stack" aria-labelledby="payment-connection-title">
      {/* The card came with migration 031. */}
      <h2 id="payment-connection-title">
        {payments.card === undefined ? "Pix que se confirma sozinho" : "Pix e cartão pelo cardápio"}
      </h2>
      {payments.connected ? (
        <>
          <p>
            <strong>Mercado Pago</strong> · {payments.broken ? "Desconectado" : "Conectado"}
            {payments.live === false && " (conta de teste)"}
          </p>
          {!payments.available ? (
            <p className="notice">
              O Pix que se confirma sozinho está desligado no momento.{" "}
              {hasKey
                ? "Os pedidos novos usam a chave Pix abaixo e a equipe confirma cada um."
                : "Cadastre a chave Pix abaixo para continuar recebendo, com a equipe confirmando cada pagamento."}
              {payments.card && " O cartão saiu do cardápio."}
            </p>
          ) : !inPlan ? (
            <p className="notice">
              O Pix que se confirma sozinho faz parte do plano Profissional. No plano atual, os pedidos usam a chave Pix
              abaixo.{payments.card && " O cartão saiu do cardápio."}
            </p>
          ) : payments.broken ? (
            <p role="alert" className="form-error">
              O Mercado Pago não aceita mais a autorização do restaurante. Conecte de novo para o Pix voltar a se
              confirmar sozinho{payments.card && " e o cartão voltar ao cardápio"}.
            </p>
          ) : (
            <p className="field-help">
              O cliente paga e o pedido vai direto para a cozinha. O dinheiro cai na conta do restaurante no Mercado
              Pago. Pedido pago e cancelado tem o {payments.card ? "dinheiro" : "Pix"} devolvido por aqui.
            </p>
          )}
          {accountWorks && payments.problem && (
            <p role="alert" className="form-error">
              O Mercado Pago não gerou a cobrança do último pedido (código: {payments.problem.code}).{" "}
              {chargeTip(payments.problem)}
            </p>
          )}
          {accountWorks && payments.test && payments.live && (
            <p className="notice">
              Este cardápio de demonstração está cobrando de verdade. Quando terminar o teste, cancele os pedidos pagos,
              para o dinheiro voltar, e só depois desconecte a conta.
            </p>
          )}
          {/* Absent before migration 031. */}
          {accountWorks && payments.card !== undefined && (
            <>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={payments.card}
                  disabled={disabled}
                  onChange={(e) => takeCard(e.target.checked)}
                />
                <span>Aceitar cartão de crédito pelo cardápio</span>
              </label>
              <div className="field-help payment-help">
                <p>
                  O cliente paga na página do Mercado Pago e o pedido vai direto para a cozinha. Vale para retirada e
                  entrega. No débito, só o cartão virtual da Caixa funciona pela internet.
                </p>
                <p>
                  A taxa do cartão é maior que a do Pix e depende do prazo para receber: confira no app do Mercado Pago.
                  Se o cliente contestar a compra no banco dele, o valor pode sair da conta do restaurante.
                </p>
                {!payments.card && (
                  <p>
                    Antes de ligar, recarregue a página nos aparelhos da equipe: quadro, cozinha e entregador. Uma tela
                    aberta há dias pode não reconhecer o pedido pago com cartão.
                  </p>
                )}
              </div>
            </>
          )}
        </>
      ) : payments.test ? (
        <div className="field-help payment-help">
          <p>
            Este é o cardápio de demonstração, mas <strong>a cobrança é de verdade</strong>: o dinheiro cai na conta que
            você conectar. Para testar, peça algo barato, pague e cancele o pedido para receber de volta. Só depois
            desconecte a conta.
          </p>
          <p>
            O Mercado Pago usa a conta que já estiver aberta neste navegador. Ela precisa ter uma chave Pix e um pouco de
            saldo, que cobre a taxa na hora de devolver.
          </p>
        </div>
      ) : (
        <div className="field-help payment-help">
          <p>
            Conecte a conta do Mercado Pago do restaurante. O cliente paga e o pedido vai direto para a cozinha, sem
            ninguém conferir o banco. O dinheiro cai na conta do restaurante, com a taxa do Mercado Pago por Pix
            recebido.
          </p>
          <p>Antes de conectar, cadastre uma chave Pix no Mercado Pago: sem ela, o código do pedido não é gerado.</p>
          <p>
            Recebe no Nubank ou em outro banco? Use uma conta do Mercado Pago só para receber e transfira o saldo para o
            seu banco. Ou receba direto nele com a chave Pix abaixo: aí a equipe confirma cada pagamento.
          </p>
          {payments.card !== undefined && (
            <p>Com a conta conectada, dá para aceitar também cartão de crédito pelo cardápio.</p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="marketplace-actions">
        {inPlan && payments.available && (!payments.connected || payments.broken) && (
          <Button type="button" disabled={disabled} onClick={connect}>
            {working ? "Abrindo…" : payments.connected ? "Conectar de novo" : "Conectar Mercado Pago"}
          </Button>
        )}
        {payments.connected && (
          <Button type="button" variant="outline" disabled={disabled} onClick={disconnect}>
            Desconectar
          </Button>
        )}
      </div>
    </section>
  );
}
