export type Channel = "ifood" | "99food";

export type PlatformAddress = {
  street: string;
  number: string;
  complement: string;
  reference: string;
  neighborhood: string;
};

export type PlatformItem = {
  name: string;
  externalCode: string | null;
  quantity: number;
  unitPriceCents: number;
  details: string;
};

/** One discount and who pays it (iFood criteria: show the value and whether iFood or the store pays). */
export type PlatformBenefit = {
  /** "Desconto no pedido", "Desconto na taxa de entrega"... */
  label: string;
  valueCents: number;
  /** "iFood", "Loja"...: who pays which part of the discount. */
  sponsors: { name: string; valueCents: number }[];
};

/**
 * What the platform asks the board and the ticket to show (orders.external_info, migration 026).
 * Only these fields are kept, never the raw payload.
 */
export type PlatformOrderInfo = {
  /** Payment as the platform describes it, with the card brand: "Crédito VISA", "Vale-refeição SODEXO". */
  paymentDetail: string | null;
  /** Cash to collect on delivery or pickup (cash payments), for the change. */
  cashDueCents: number | null;
  /** Customer's CPF/CNPJ for the invoice, only when the customer gave it. */
  document: string | null;
  /** Code the platform courier gives when collecting the order (checked by the staff). */
  pickupCode: string | null;
  /** Delivery instructions ("Deixar na portaria"); printed on the ticket. */
  deliveryNotes: string | null;
  /** Other notes the platform sends with the order. */
  notes: string | null;
  benefits: PlatformBenefit[];
};

/** Channel-neutral order, as produced by each platform adapter. The platform total is authoritative. */
export type PlatformOrder = {
  externalId: string;
  displayId: string;
  storeId: string;
  createdAt: string;
  scheduledFor: string | null;
  fulfillment: "entrega" | "retirada";
  originalType: string;
  externalLogistics: boolean;
  customer: { name: string; phone: string };
  address: PlatformAddress | null;
  items: PlatformItem[];
  deliveryFeeCents: number;
  discountCents: number;
  totalCents: number;
  payment: { method: "online" | "dinheiro" | "cartao"; changeForCents: number | null };
  info: PlatformOrderInfo;
  raw: unknown;
};

export type OutboxAction = "confirm" | "start_preparation" | "ready" | "dispatch";
