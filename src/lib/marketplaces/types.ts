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
  raw: unknown;
};

export type OutboxAction = "confirm" | "start_preparation" | "ready" | "dispatch";
