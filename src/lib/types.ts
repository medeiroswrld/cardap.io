import type { AddOn } from "./product-options";
import type { MenuTheme } from "./menu-theme";
export type Category = {
  id: string;
  name: string;
  icon: string;
  visible: boolean;
};
export type Product = {
  id: string;
  restaurantId?: string;
  feedbackEnabled?: boolean;
  name: string;
  description: string;
  ingredients: string;
  removableIngredients?: string[];
  addOns?: AddOn[];
  allergens: string;
  price: number;
  categoryId: string;
  image: string;
  video?: string;
  photoAnalytics?: { restaurantId: string; url: string };
  analytics?: {
    restaurantId: string;
    mediaId: string;
    version: string;
    position: number;
  };
  published: boolean;
  available: boolean;
  /** Only in orders for a table. */
  tableOnly?: boolean;
  featured?: boolean;
  tag?: string;
};
export type BagItem = {
  removedIngredients?: string[];
  addOns?: AddOn[];
  productId: string;
  quantity: number;
  note: string;
  price: number;
};
export type Status =
  "recebido" | "em_preparo" | "pronto" | "entregue" | "cancelado";
export type Order = {
  id: string;
  number: number;
  session: string;
  customer: string;
  phone: string;
  table: number;
  items: (BagItem & { name: string })[];
  total: number;
  status: Status;
  createdAt: string;
  history: { status: Status; at: string }[];
  estimate?: number;
  reason?: string;
  idempotencyKey: string;
  fingerprint: string;
  illustrative?: boolean;
};
export type Contact = {
  id: string;
  name: string;
  phone: string;
  firstAt: string;
  lastAt: string;
  consent: "autorizado" | "nao_autorizado" | "revogado";
  source: string;
  events: { at: string; action: string; text: string; version: string }[];
};
export type Settings = {
  name: string;
  subtitle: string;
  accepting: boolean;
  tables: number;
  phone: string;
  address: string;
  hours: string;
  privacyEmail: string;
  bagSuggestions?: string[];
  // Effective plan of a connected menu; Essencial shows no bag upsell. Absent in the demo.
  plan?: "essencial" | "profissional";
  // Why ordering is unavailable ("Fechado agora · abre hoje às 18:00"), null when open.
  closedMessage?: string | null;
  weeklyHours?: string;
  startView?: "lista" | "reels";
  // Table checkout shows the (optional) name and WhatsApp fields.
  tableAskContact?: boolean;
  theme?: MenuTheme;
};
export type DemoState = {
  version: 1;
  products: Product[];
  categories: Category[];
  bag: BagItem[];
  orders: Order[];
  contacts: Contact[];
  settings: Settings;
};
export const statusNames: Record<Status, string> = {
  recebido: "Recebido",
  em_preparo: "Em preparo",
  pronto: "Pronto",
  entregue: "Entregue",
  cancelado: "Cancelado",
};
export const statusFlow: Status[] = [
  "recebido",
  "em_preparo",
  "pronto",
  "entregue",
];
