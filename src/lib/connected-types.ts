import type { Category, Product, Settings } from "./types";
import type { MenuTheme } from "./menu-theme";
import { isRestaurantOpen, openingMessage, weeklyHours } from "./opening-hours";
import type { Fulfillment, OrderStatus, PaymentMethod } from "./order-flow";
import type { PixState } from "./pix-state";
export type RestaurantRow = {
  id: string;
  name: string;
  slug: string;
  accepting_orders: boolean;
  timezone: string;
  opening_hours: { day: number; open: string; close: string }[];
  subtitle: string;
  menu_theme?: MenuTheme;
  phone: string;
  address: string;
  privacy_email: string;
  retention_days: number;
  google_review_url: string;
  feedback_enabled: boolean;
  pickup_enabled: boolean;
  delivery_enabled: boolean;
  delivery_min_order_cents: number;
  auto_accept_orders: boolean;
  crm_recurring_min_orders: number;
  crm_recurring_days: number;
  crm_vip_min_orders: number;
  crm_vip_min_spent_cents: number;
  crm_vip_days: number;
  crm_lapsed_days: number;
  bag_suggestions: string[];
  menu_start_view?: "lista" | "reels";
  table_ask_contact?: boolean;
  ifood_fee_percent?: number | string;
  courier_fee_from_cash?: boolean;
  courier_paid_failed_runs?: boolean;
  location_lat?: number | null;
  location_lng?: number | null;
};
export type DeliveryZone = {
  id: string;
  name: string;
  fee_cents: number;
  estimate_minutes: number;
  active: boolean;
  position: number;
};
export type OrderAddress = {
  zone_name: string;
  street: string;
  number: string;
  complement: string;
  reference: string;
};
export type CategoryRow = {
  id: string;
  restaurant_id: string;
  name: string;
  position: number;
  visible: boolean;
};
export type OptionRow = {
  id: string;
  restaurant_id: string;
  name: string;
  price_cents: number;
  active: boolean;
  offer_in_bag: boolean;
};
export type OptionLink = { product_id: string; option_id: string };
export type ProductRow = {
  id: string;
  restaurant_id: string;
  category_id: string;
  name: string;
  description: string;
  ingredients: string;
  removable_ingredients: string[];
  allergens: string;
  price_cents: number;
  photo_url: string | null;
  published: boolean;
  available: boolean;
  /** Only in orders for a table. Absent before migration 032. */
  table_only?: boolean;
  archived: boolean;
  position: number;
};
export type MediaRow = {
  id: string;
  product_id: string;
  provider_asset_id: string;
  version: string;
  state: string;
  playback_url: string | null;
  duration_seconds: number | null;
};
export type TableRow = { id: string; number: number; active: boolean };
export type RealOrder = {
  id: string;
  number: number;
  table_id: string | null;
  customer_name?: string;
  customer_phone?: string;
  total_cents: number;
  status: OrderStatus;
  fulfillment: Fulfillment;
  delivery_fee_cents: number;
  // "online" only on platform orders (paid on iFood/99Food).
  payment_method: PaymentMethod | "online" | null;
  change_for_cents: number | null;
  coupon_code?: string | null;
  discount_cents?: number;
  origin?: string | null;
  order_addresses: OrderAddress | null;
  first_order?: boolean;
  created_at: string;
  estimate_minutes: number | null;
  cancellation_reason: string | null;
  // Platform orders (migration 024). channel 'propria' is an order of the Fome Play menu.
  channel?: "propria" | "ifood" | "99food";
  external_id?: string | null;
  external_display_id?: string | null;
  // NULL counts as false (store delivery).
  external_logistics?: boolean | null;
  scheduled_for?: string | null;
  external_created_at?: string | null;
  auto_accepted?: boolean;
  sync_error?: string | null;
  // No kind: the customer asked the platform to cancel. kind 'merchant': the restaurant's request
  // waits for the platform; 'merchant_refused': the platform refused it (platform_reason).
  cancel_request?: {
    kind?: "merchant" | "merchant_refused" | null;
    reason?: string | null;
    expires_at?: string | null;
    // iFood HANDSHAKE_DISPUTE answered by the board (customer requests only).
    dispute_id?: string | null;
    accept_reason?: string | null;
    requested_at?: string | null;
    platform_reason?: string | null;
    // A refusal seen before our request was recorded (hidden on the board).
    early?: boolean | null;
  } | null;
  // Only the platform order type is kept ({ orderType }).
  external_payload?: unknown;
  // What the platform asks the board and the ticket to show (migration 026; read with
  // readOrderInfo): payment with the card brand, CPF/CNPJ, pickup code, notes, discounts.
  external_info?: unknown;
  // iFood asked for the customer's delivery code to conclude the order (own delivery).
  delivery_code_required?: boolean;
  // Delivery runs (migration 023). courier_* come from the embedded run, flattened by the workspace route.
  run_id?: string | null;
  out_at?: string | null;
  delivery_issue?: string | null;
  run_status?: string | null;
  courier_id?: string | null;
  courier_name?: string | null;
  // Present only while out for delivery on a plan with tracking (first name only, never the trail).
  courier?: {
    first_name: string;
    lat: number;
    lng: number;
    last_seen_at: string;
    restaurant: { lat: number; lng: number } | null;
  } | null;
  google_review_url?: string;
  feedback_enabled?: boolean;
  // The payment made on the menu: automatic Pix (migration 030) or card (031); null or absent: none.
  pix_state?: PixState | null;
  // Customer tracking only: what to pay, how long it can still be paid and who to call. card_url: Mercado
  // Pago's page, while it can be used; card_opened: false when it could not be opened.
  pix_code?: string | null;
  card_url?: string | null;
  card_opened?: boolean;
  pix_seconds_left?: number | null;
  pix_whatsapp?: string | null;
  restaurant_name?: string;
  dining_tables: { number: number } | null;
  order_items: {
    id: string;
    // NULL on platform items (no Fome Play product).
    product_id: string | null;
    product_name: string;
    quantity: number;
    unit_price_cents: number;
    note: string;
    removed_ingredients: string[];
    add_ons: import("./product-options").AddOn[];
    external_code?: string | null;
    details?: string | null;
  }[];
  order_status_events: { status: string; created_at: string }[];
};
export type Workspace = {
  restaurant: RestaurantRow;
  role: "owner" | "operations";
  // Effective billing state (everyone); plan and the billing summary come only for the owner.
  billing_state?: string;
  plan?: "essencial" | "profissional";
  billing?: {
    plan: string;
    cycle: "mensal" | "anual";
    status: string;
    founder: boolean;
    price_cents: number;
    current_period_end: string | null;
    overdue_since: string | null;
    cancel_at: string | null;
    pending_plan: string | null;
    pending_cycle: string | null;
  } | null;
  pix: { pix_key: string; merchant_name: string; merchant_city: string } | null;
  feedback: {
    id: string;
    product_id: string;
    liked: boolean;
    comment: string;
    comment_hidden: boolean;
    updated_at: string;
    products: { name: string } | null;
  }[];
  options: OptionRow[];
  optionLinks: OptionLink[];
  categories: CategoryRow[];
  products: ProductRow[];
  media: MediaRow[];
  tables: TableRow[];
  zones: DeliveryZone[];
  orders: RealOrder[];
  // The restaurant's payment account (automatic Pix and card). available: this server can connect one.
  // card: the owner's switch; absent before migration 031.
  payments?: {
    available: boolean;
    /** The restaurant for tests, the only one that also takes a test account. */
    test?: boolean;
    connected: boolean;
    broken?: boolean;
    live?: boolean;
    connected_at?: string;
    card?: boolean;
    /** Owner only: Mercado Pago did not create the latest charge, and its short code for why. */
    problem?: { code: string; card: boolean };
  };
  // Paid after the order was cancelled, or whose refund was refused: settled by the team.
  pix_problems?: { id: string; number: number; total_cents: number; pix_state: PixState; payment_method?: string | null }[];
  // iFood/99Food links of the restaurant (empty without a link).
  marketplace_status?: import("./order-board").MarketplaceLink[];
  // Owner only; empty for operations staff.
  coupons: import("./coupons").CouponRow[];
  origins: import("./origins").OriginRow[];
  photoMetrics: {
    product_id: string;
    photo_url: string;
    visible_seconds: number;
    qualified: boolean;
    created_at: string;
  }[];
  metrics: {
    product_id: string;
    media_id: string;
    media_version: string;
    watched_seconds: number;
    coverage: number;
    qualified: boolean;
    created_at: string;
  }[];
};
export type Catalog = {
  // Effective plan (restaurant_plan): Essencial menus show no upsell offers.
  plan: "essencial" | "profissional";
  restaurant: RestaurantRow;
  options: OptionRow[];
  optionLinks: OptionLink[];
  categories: CategoryRow[];
  products: ProductRow[];
  media: MediaRow[];
  tables: TableRow[];
  zones: DeliveryZone[];
  pixOnline: boolean;
  cardOnline: boolean;
};
export function catalogState(catalog: Catalog): {
  products: Product[];
  categories: Category[];
  settings: Settings;
} {
  return {
    products: catalog.products.map((p) => {
      const media = catalog.media.find(
        (m) => m.product_id === p.id && m.state === "ready",
      );
      return {
        id: p.id,
        restaurantId: catalog.restaurant.id,
        feedbackEnabled: catalog.restaurant.feedback_enabled,
        name: p.name,
        description: p.description,
        ingredients: p.ingredients,
        removableIngredients: p.removable_ingredients || [],
        addOns: (catalog.options || []).filter(
          (o) =>
            o.active &&
            catalog.optionLinks?.some(
              (l) => l.product_id === p.id && l.option_id === o.id,
            ),
        ),
        allergens: p.allergens,
        price: p.price_cents,
        categoryId: p.category_id,
        image: p.photo_url || "/images/placeholder.svg",
        photoAnalytics: p.photo_url
          ? { restaurantId: catalog.restaurant.id, url: p.photo_url }
          : undefined,
        video: media?.provider_asset_id
          ? media.playback_url || undefined
          : undefined,
        analytics: media
          ? {
              restaurantId: catalog.restaurant.id,
              mediaId: media.id,
              version: media.version,
              position: p.position,
            }
          : undefined,
        published: p.published,
        available: p.available,
        tableOnly: p.table_only === true,
      };
    }),
    categories: catalog.categories.map((c, i) => ({
      id: c.id,
      name: c.name,
      visible: c.visible,
      icon: ["burger", "fries", "drink", "dessert"][i % 4],
    })),
    settings: {
      name: catalog.restaurant.name,
      theme: catalog.restaurant.menu_theme ?? {},
      subtitle: catalog.restaurant.subtitle,
      accepting: isRestaurantOpen(catalog.restaurant),
      tables: Math.max(
        0,
        ...catalog.tables.filter((t) => t.active).map((t) => t.number),
      ),
      phone: catalog.restaurant.phone,
      address: catalog.restaurant.address,
      hours: catalog.restaurant.opening_hours
        .map(
          (h) =>
            `${["Dom", "Seg", "Ter", "Qua", "Qui", "Sex", "Sáb"][h.day]} ${h.open}–${h.close}`,
        )
        .join(" • "),
      privacyEmail: catalog.restaurant.privacy_email,
      bagSuggestions: catalog.restaurant.bag_suggestions ?? [],
      plan: catalog.plan,
      closedMessage: openingMessage(catalog.restaurant),
      weeklyHours: weeklyHours(catalog.restaurant.opening_hours),
      startView: catalog.restaurant.menu_start_view ?? "lista",
      tableAskContact: catalog.restaurant.table_ask_contact ?? true,
    },
  };
}
