"use client";
import type { ReactNode } from "react";
import { Button } from "./ui/button";
import { money } from "@/lib/utils";
import { missingForMinimum, orderTotals } from "@/lib/online-order";
import { paymentLabel } from "@/lib/order-flow";
import {
  paymentMethods,
  unavailableModeMessage,
  type FulfillmentDraft,
  type OnlineOptions,
} from "@/lib/fulfillment-draft";

export function FulfillmentFields({
  options,
  draft,
  onChange,
  table,
  notice,
}: {
  options: OnlineOptions;
  draft: FulfillmentDraft;
  onChange: (draft: FulfillmentDraft) => void;
  // When given, "Mesa" is offered next to pickup/delivery (order at the table, pay there).
  table?: { chosen: boolean; onChoose: (chosen: boolean) => void };
  // What the customer has to know about the choice, right under it.
  notice?: ReactNode;
}) {
  const atTable = !!table?.chosen;
  const set = (patch: Partial<FulfillmentDraft>) => onChange({ ...draft, ...patch });
  const pick = (fulfillment: FulfillmentDraft["fulfillment"]) => {
    table?.onChoose(false);
    set({ fulfillment });
  };
  const unavailable = atTable ? "" : unavailableModeMessage(draft, options);
  const delivering = draft.fulfillment === "entrega" && options.delivery;
  return (
    <div className="form-stack fulfillment-fields">
      <fieldset className="choice-group fulfillment-choice segmented-choice">
        <legend>Como você quer receber?</legend>
        <div className="segmented-track">
          {table && (
            <label className={`checkbox-label${atTable ? " is-checked" : ""}`}>
              <input
                type="radio"
                name="fulfillment"
                checked={atTable}
                onChange={() => table.onChoose(true)}
              />
              <span>Mesa</span>
            </label>
          )}
          {options.pickup && (
            <label
              className={`checkbox-label${!atTable && draft.fulfillment === "retirada" ? " is-checked" : ""}`}
            >
              <input
                type="radio"
                name="fulfillment"
                checked={!atTable && draft.fulfillment === "retirada"}
                onChange={() => pick("retirada")}
              />
              <span>Retirada</span>
            </label>
          )}
          {options.delivery && (
            <label
              className={`checkbox-label${!atTable && draft.fulfillment === "entrega" ? " is-checked" : ""}`}
            >
              <input
                type="radio"
                name="fulfillment"
                checked={!atTable && draft.fulfillment === "entrega"}
                onChange={() => pick("entrega")}
              />
              <span>Entrega</span>
            </label>
          )}
        </div>
      </fieldset>
      {notice}
      {atTable ? null : (
        <>
      {unavailable && (
        <p className="notice small" role="alert">
          {unavailable}
        </p>
      )}
      {delivering && (
        <>
          <label className="form-label">
            Bairro
            <select
              required
              value={draft.zoneId}
              onChange={(e) => set({ zoneId: e.target.value })}
            >
              <option value="">Escolha o bairro</option>
              {options.zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name} · {money(z.fee_cents)} · ~{z.estimate_minutes} min
                </option>
              ))}
            </select>
          </label>
          <div className="form-columns">
            <label className="form-label">
              Rua
              <input
                required
                minLength={3}
                maxLength={150}
                autoComplete="address-line1"
                value={draft.street}
                onChange={(e) => set({ street: e.target.value })}
              />
            </label>
            <label className="form-label">
              Número
              <input
                required
                maxLength={20}
                value={draft.number}
                onChange={(e) => set({ number: e.target.value })}
              />
            </label>
          </div>
          <label className="form-label">
            Complemento (opcional)
            <input
              maxLength={80}
              autoComplete="address-line2"
              value={draft.complement}
              onChange={(e) => set({ complement: e.target.value })}
            />
          </label>
          <label className="form-label">
            Ponto de referência (opcional)
            <input
              maxLength={150}
              value={draft.reference}
              onChange={(e) => set({ reference: e.target.value })}
            />
          </label>
        </>
      )}
      <fieldset className="choice-group fulfillment-choice">
        <legend>
          {options.pixOnline || options.cardOnline
            ? "Como você quer pagar?"
            : `Pagamento na ${draft.fulfillment === "entrega" ? "entrega" : "retirada"}`}
        </legend>
        {paymentMethods(options).map((method) => (
          <label className="checkbox-label" key={method}>
            <input
              type="radio"
              name="payment"
              checked={draft.payment === method}
              onChange={() => set({ payment: method, changeFor: "" })}
            />
            <span>{paymentLabel(method, !!options.pixOnline)}</span>
          </label>
        ))}
      </fieldset>
      {draft.payment === "pix" && options.pixOnline && (
        <p className="field-help">
          Você paga pelo Pix na próxima tela. O pedido vai para a cozinha assim que o pagamento for confirmado.
        </p>
      )}
      {draft.payment === "cartao_online" && options.cardOnline && (
        <>
          <p className="field-help">
            Você paga na página segura do Mercado Pago, na próxima tela. O pedido vai para a cozinha assim que o
            pagamento for aprovado.
          </p>
          <label className="form-label">
            Seu e-mail (o Mercado Pago pede para o cartão)
            <input
              required
              type="email"
              autoComplete="email"
              maxLength={128}
              placeholder="nome@exemplo.com.br"
              value={draft.email}
              onChange={(e) => set({ email: e.target.value })}
            />
          </label>
        </>
      )}
      {draft.payment === "dinheiro" && (
        <label className="form-label">
          Troco para quanto? (opcional)
          <input
            inputMode="decimal"
            placeholder="Ex.: 100 ou 100,00"
            value={draft.changeFor}
            onChange={(e) => set({ changeFor: e.target.value })}
          />
        </label>
      )}
        </>
      )}
    </div>
  );
}

// Rows rendered inside the checkout summary, after the item list.
export function FulfillmentTotals({
  options,
  draft,
  subtotal,
  discount,
}: {
  options: OnlineOptions;
  draft: FulfillmentDraft;
  subtotal: number;
  discount?: { code: string; cents: number } | null;
}) {
  const zone = options.zones.find((z) => z.id === draft.zoneId) ?? null;
  const totals = orderTotals(subtotal, draft.fulfillment, zone);
  return (
    <>
      <div>
        <span>Subtotal</span>
        <strong>{money(totals.subtotal)}</strong>
      </div>
      <DiscountRow discount={discount} />
      {draft.fulfillment === "entrega" && (
        <div>
          <span>Taxa de entrega</span>
          <strong>{zone ? money(totals.fee) : "Escolha o bairro"}</strong>
        </div>
      )}
      <div className="total-row">
        <span>
          Total •{" "}
          {draft.payment === "pix" && options.pixOnline
            ? "Pix na próxima tela"
            : draft.payment === "cartao_online"
              ? options.cardOnline
                ? "cartão na próxima tela"
                : "escolha como pagar"
              : `pagamento na ${draft.fulfillment === "entrega" ? "entrega" : "retirada"}`}
        </span>
        <strong>{money(totals.total - (discount?.cents ?? 0))}</strong>
      </div>
    </>
  );
}

export function DiscountRow({ discount }: { discount?: { code: string; cents: number } | null }) {
  if (!discount || discount.cents <= 0) return null;
  return (
    <div className="discount-row">
      <span>Desconto ({discount.code})</span>
      <strong>−{money(discount.cents)}</strong>
    </div>
  );
}

/** The bag has something the restaurant only serves at the table, and this is for pickup or delivery. */
export function TableOnlyNotice({
  names,
  onRemove,
}: {
  names: string[];
  /** Absent when nothing else would be left in the bag. */
  onRemove?: () => void;
}) {
  if (!names.length) return null;
  return (
    <div className="notice small" role="alert">
      <span>
        {`Só para quem está na mesa: ${names.join(", ")}. ${onRemove ? "Para retirada ou entrega, tire da sacola." : "Para pedir, escolha Mesa."}`}
      </span>
      {onRemove && (
        <Button type="button" variant="outline" onClick={onRemove}>
          Tirar da sacola
        </Button>
      )}
    </div>
  );
}

export function MinimumNotice({
  options,
  draft,
  subtotal,
}: {
  options: OnlineOptions;
  draft: FulfillmentDraft;
  subtotal: number;
}) {
  const missing =
    draft.fulfillment === "entrega" ? missingForMinimum(subtotal, options.minimum) : 0;
  if (missing <= 0) return null;
  return (
    <p className="notice small" role="status">
      Faltam {money(missing)} para o pedido mínimo da entrega ({money(options.minimum)}).
    </p>
  );
}
