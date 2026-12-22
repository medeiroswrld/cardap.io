// What the board and the ticket show from orders.external_info (migration 026): the payment with
// the card brand, the CPF/CNPJ for the invoice, the pickup code, the delivery and order notes and
// each discount with who pays it (iFood homologation criteria). Pure and client-safe; own orders
// and orders imported before 026 have no info (null).
import type { PlatformBenefit, PlatformOrderInfo } from "./types";

const text = (value: unknown, max: number) =>
  (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "") || null;
const cents = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null);
const record = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** Reads orders.external_info defensively: anything malformed is left out. */
export function readOrderInfo(value: unknown): PlatformOrderInfo | null {
  const v = record(value);
  if (!v) return null;
  const document = typeof v.document === "string" && /^(\d{11}|\d{14})$/.test(v.document) ? v.document : null;
  const benefits: PlatformBenefit[] = (Array.isArray(v.benefits) ? v.benefits : []).flatMap((item) => {
    const b = record(item);
    const valueCents = cents(b?.valueCents);
    if (!b || !valueCents) return [];
    const sponsors = (Array.isArray(b.sponsors) ? b.sponsors : []).flatMap((entry) => {
      const s = record(entry);
      const name = text(s?.name, 40);
      const share = cents(s?.valueCents);
      return name && share ? [{ name, valueCents: share }] : [];
    });
    return [{ label: text(b.label, 60) ?? "Desconto", valueCents, sponsors }];
  });
  return {
    paymentDetail: text(v.paymentDetail, 200),
    cashDueCents: cents(v.cashDueCents),
    document,
    pickupCode: text(v.pickupCode, 32),
    deliveryNotes: text(v.deliveryNotes, 500),
    notes: text(v.notes, 1000),
    benefits: benefits.slice(0, 10),
  };
}

/**
 * An iFood order of the restaurant's own delivery that iFood concludes only with the customer's
 * delivery code (DELIVERY_DROP_CODE_REQUESTED; checked with verifyDeliveryCode).
 */
export function needsDeliveryCode(order: {
  channel?: string | null;
  fulfillment: string;
  external_logistics?: boolean | null;
  delivery_code_required?: boolean | null;
}) {
  return (
    order.channel === "ifood" &&
    order.fulfillment === "entrega" &&
    order.external_logistics !== true &&
    order.delivery_code_required === true
  );
}

/** "CPF 123.456.789-09" or "CNPJ 12.345.678/0001-95". */
export function documentLabel(document: string) {
  const d = document;
  if (d.length === 11) return `CPF ${d.slice(0, 3)}.${d.slice(3, 6)}.${d.slice(6, 9)}-${d.slice(9)}`;
  return `CNPJ ${d.slice(0, 2)}.${d.slice(2, 5)}.${d.slice(5, 8)}/${d.slice(8, 12)}-${d.slice(12)}`;
}

/** "Desconto no pedido -R$ 5,00 (quem paga: iFood R$ 3,00, Loja R$ 2,00)". */
export function benefitLine(benefit: PlatformBenefit, money: (cents: number) => string) {
  const who = benefit.sponsors.map((s) => `${s.name} ${money(s.valueCents)}`).join(", ");
  return `${benefit.label} -${money(benefit.valueCents)}${who ? ` (quem paga: ${who})` : ""}`;
}

/**
 * Change to bring for a cash payment: what the customer pays with, minus what is due in cash
 * (the platform's cash amount when known, else the order total). null when there is none.
 */
export function changeToBring(changeForCents: number | null | undefined, dueCents: number) {
  if (!changeForCents || changeForCents <= dueCents) return null;
  return changeForCents - dueCents;
}
