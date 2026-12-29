import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loader } from "./lib/ts-loader.mjs";

// Items the owner serves only at the table (products.table_only): whoever orders for pickup or delivery does
// not see them, and a bag that already has one is told what to do. The database refuses them on its own
// (test-online-orders.mjs).
const row = (id, name, over = {}) => ({
  id, restaurant_id: "r", category_id: "lanches", name, description: "", ingredients: "", allergens: "", price_cents: 1200,
  photo_url: null, published: true, available: true, archived: false, position: 0, ...over,
});
const catalog = (products) => ({
  plan: "profissional",
  restaurant: {
    id: "r", name: "Casa", slug: "casa", subtitle: "", phone: "", address: "", privacy_email: "", accepting_orders: true, opening_hours: [],
    menu_theme: {}, menu_start_view: "lista", bag_suggestions: ["suco", "batata"],
  },
  categories: [
    { id: "lanches", name: "Lanches", visible: true, position: 0 },
    { id: "sucos", name: "Sucos naturais", visible: true, position: 1 },
  ],
  products, media: [], tables: [{ id: "t", number: 7, active: true }], options: [], optionLinks: [], zones: [], pixOnline: false, cardOnline: false,
});
const juice = row("suco", "Suco de laranja", { category_id: "sucos", table_only: true });
const menu = [row("burger", "Burger da casa"), row("batata", "Batata frita"), juice];
const { catalogState } = loader()("src/lib/connected-types.ts");
const { menuProducts, rememberTable, rememberedTable, tableNumber, tableOnlyNames, withoutTableOnly } = loader()("src/lib/table-only.ts");
const ids = (products) => products.map((p) => p.id);
const item = (productId) => ({ productId, quantity: 1, note: "", price: 1200 });

test("whoever is at the table sees the whole menu; for pickup and delivery the marked items are not there", () => {
  const { products } = catalogState(catalog(menu));
  assert.deepEqual(ids(menuProducts(products, true)), ["burger", "batata", "suco"]);
  assert.deepEqual(ids(menuProducts(products, false)), ["burger", "batata"]);
  // Before migration 032 the column does not come, and nothing is hidden.
  const before = catalogState(catalog([row("burger", "Burger da casa"), row("suco", "Suco de laranja")]));
  assert.deepEqual(ids(menuProducts(before.products, false)), ["burger", "suco"]);
});

test("the bag knows which of its items stay at the table, each name once", () => {
  const { products } = catalogState(catalog(menu));
  assert.deepEqual(tableOnlyNames([item("burger"), item("suco"), { ...item("suco"), note: "sem gelo" }], products), ["Suco de laranja"]);
  assert.deepEqual(tableOnlyNames([item("burger"), item("saiu-do-cardapio")], products), []);
  // "Tirar da sacola" takes those out, and nothing else.
  const rest = withoutTableOnly([item("burger"), item("suco"), item("saiu-do-cardapio"), item("suco")], products);
  assert.deepEqual(rest.map((i) => i.productId), ["burger", "saiu-do-cardapio"]);
});

test("the owner's form sends the mark, and only shows it when the column is there", () => {
  const admin = fs.readFileSync("src/components/connected-admin.tsx", "utf8");
  assert.match(admin, /action: "save_product",\s+product: \{[^}]*\btable_only: canMarkTableOnly \? edit\.table_only === true : undefined,/);
  assert.match(admin, /\{canMarkTableOnly && \(\s*<label[\s\S]{0,400}Só para pedidos na mesa/);
});

test("the table is remembered during the visit: whoever opens an order and comes back is still there", (t) => {
  const stored = new Map();
  globalThis.sessionStorage = { getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: (key) => stored.delete(key) };
  t.after(() => delete globalThis.sessionStorage);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T20:00:00Z") });
  assert.equal(rememberedTable("casa"), null);
  rememberTable("casa", 3);
  assert.equal(rememberedTable("casa"), 3);
  assert.equal(rememberedTable("outra-casa"), null, "each restaurant has its own tables");
  t.mock.timers.setTime(Date.parse("2026-12-29T22:59:00Z"));
  assert.equal(rememberedTable("casa"), 3);
  // Later, in the same tab, the same person orders from home.
  t.mock.timers.setTime(Date.parse("2026-12-29T23:01:00Z"));
  assert.equal(rememberedTable("casa"), null);
  for (const junk of ["", "3", "null", "{", '["x",1]', "[0,99999999999999]", "[2.5,99999999999999]"]) {
    stored.set("fp:mesa:casa", junk);
    assert.equal(rememberedTable("casa"), null, junk);
  }
  // "Não estou na mesa".
  rememberTable("casa", 3);
  rememberTable("casa", null);
  assert.equal(rememberedTable("casa"), null);
  // Blocked by the browser: the menu goes on without it.
  const denied = () => { throw new Error("denied"); };
  globalThis.sessionStorage = { getItem: denied, setItem: denied, removeItem: denied };
  rememberTable("casa", 3);
  rememberTable("casa", null);
  assert.equal(rememberedTable("casa"), null);
});

// The menu as the customer gets it, with every window open: the bag and the checkout come along.
const online = { pickup: true, delivery: true, minimum: 0, zones: [], pixOnline: false, cardOnline: false };
let reels; // what the menu in video was told
function screen({ products = menu, bag = [], over = {}, view = "lista", linkTable } = {}) {
  const load = loader({
    "next/link": { default: ({ href, children }) => createElement("a", { href }, children), __esModule: true },
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "./ui/dialog": { Modal: ({ title, children }) => createElement("section", { "aria-label": title }, children) },
    "./product-media": { ProductMedia: () => null },
    "./immersive-menu": { ImmersiveMenu: (props) => ((reels = props), null) },
    "./mode-toggle": { ModeToggle: () => null },
    "./product-feedback": { ProductFeedbackModal: () => null },
    "./use-menu-theme": { useMenuTheme() {} },
  });
  const { DemoContext } = load("src/components/demo-provider.tsx");
  const { MenuApp } = load("src/components/menu-app.tsx");
  const opened = catalog(products);
  opened.restaurant.menu_start_view = view;
  const value = {
    mode: "connected", slug: "casa", restaurantId: "r", ready: true, session: "", error: "", online,
    state: { version: 1, ...catalogState(opened), bag, orders: [], contacts: [] },
    update() {}, add() {}, checkout: async () => ({}), subscribe() {}, notify() {}, changeStatus() {}, ...over,
  };
  return renderToStaticMarkup(createElement(DemoContext.Provider, { value }, createElement(MenuApp, { linkTable })));
}

test("the link without a table hides the item, its category and its suggestion", () => {
  const html = screen({ bag: [item("burger")] });
  assert.match(html, /Burger da casa/);
  assert.match(html, /Adicionar Batata frita/);
  assert.doesNotMatch(html, /Suco de laranja|Sucos naturais/);
  assert.match(html, /2 opções/);
});

test("the QR code of a table opens the whole menu at once, with that table chosen", () => {
  const html = screen({ bag: [item("suco")], linkTable: 3 });
  assert.match(html, /Adicionar Suco de laranja/);
  assert.match(html, /3 opções/);
  assert.match(html, /<button class="table-pill">[\s\S]*?Mesa 03/);
  // The checkout starts on Mesa, with nothing to warn about.
  assert.match(html, /<input type="radio" name="fulfillment" checked=""\/><span>Mesa<\/span>/);
  assert.match(html, /<option value="3" selected="">Mesa 03<\/option>/);
  assert.doesNotMatch(html, /Só para quem está na mesa|Na mesa\?|Escolha sua mesa/);
  // What the address may bring.
  assert.deepEqual(["3", ["3", "4"], "0", "-1", "2.5", "x", "", undefined, null].map(tableNumber), [3, 3, null, null, null, null, null, null, null]);
});

test("a restaurant that only serves tables shows everything", () => {
  const html = screen({ bag: [item("burger")], over: { online: undefined } });
  assert.match(html, /Sucos naturais/);
  assert.match(html, /3 opções/);
  assert.match(html, /class="bag-suggestion">(?:(?!<\/div>)[\s\S])*Suco de laranja/);
  assert.doesNotMatch(html, /Só para quem está na mesa/);
});

test("the menu only names a table when it knows which one", () => {
  const pill = (html) => /<button class="table-pill">[\s\S]*?<\/button>/.exec(html)[0].replace(/<[^>]+>/g, "");
  const away = screen();
  assert.equal(pill(away), "Na mesa?");
  assert.doesNotMatch(away, /Você está na mesa/);
  const tables = screen({ over: { online: undefined } });
  assert.equal(pill(tables), "Mesa 01");
  assert.match(tables, /Você está na mesa <!-- -->01|Você está na mesa 01/);
  screen({ view: "reels" });
  assert.deepEqual([reels.table, ids(reels.items)], [0, ["burger", "batata"]]);
  screen({ view: "reels", over: { online: undefined } });
  assert.deepEqual([reels.table, ids(reels.items)], [1, ["burger", "batata", "suco"]]);
});

test("without the QR code, the customer at a table picks it to see the rest", () => {
  const info = (html) => /<section aria-label="Bem-vindo[\s\S]*?<\/section>/.exec(html)[0];
  assert.match(info(screen()), /<option value="" selected="">Escolha sua mesa<\/option>/);
  // Picked by mistake, there is a way back; where there is only the table, there is nowhere to go back to.
  assert.match(info(screen({ linkTable: 3 })), /<option value="">Não estou na mesa<\/option>[\s\S]*<option value="3" selected="">/);
  assert.doesNotMatch(info(screen({ over: { online: undefined } })), /<option value="">/);
});

test("the QR code of a table that is no longer there asks for the table, instead of showing another one", () => {
  const checkout = /<section aria-label="Falta pouco[\s\S]*?<\/section>/.exec(screen({ bag: [item("burger")], linkTable: 99 }))[0];
  assert.match(checkout, /<option value="" selected="">Escolha sua mesa<\/option>/);
});

test("the menu in video also asks for the table when it does not know it", () => {
  const { ImmersiveMenu } = loader({ "./product-media": { ProductMedia: () => null }, "./mode-toggle": { ModeToggle: () => null }, "./product-feedback": { SocialActions: () => null } })("src/components/immersive-menu.tsx");
  const caption = (table) => {
    const { products, categories } = catalogState(catalog(menu));
    const html = renderToStaticMarkup(createElement(ImmersiveMenu, { items: products, categories, category: "todos", query: "", name: "Casa", count: 0, ready: true, accepting: true, table }));
    return /<button class="immersive-restaurant">[\s\S]*?<\/button>/.exec(html)[0].replace(/<svg[\s\S]*?<\/svg>|<[^>]+>/g, "");
  };
  assert.equal(caption(0), "Casa·Na mesa?");
  assert.equal(caption(3), "Casa·Mesa 3");
});

test("a bag with an item only for tables is told what to do before asking for pickup or delivery", () => {
  const mixed = screen({ bag: [item("burger"), item("suco")] });
  assert.match(mixed, /role="alert"[^>]*>[^<]*<\/?[\s\S]*?Só para quem está na mesa: Suco de laranja\./);
  assert.match(mixed, /<button[^>]*>Tirar da sacola<\/button>/);
  // Nothing would be left to order.
  const alone = screen({ bag: [item("suco")] });
  assert.match(alone, /Só para quem está na mesa: Suco de laranja\. Para pedir, escolha Mesa\./);
  assert.doesNotMatch(alone, /Tirar da sacola/);
  assert.doesNotMatch(screen({ bag: [item("burger")] }), /Só para quem está na mesa/);
});

test("saving a product: the mark goes to the database only when the screen sent it", async () => {
  const saved = [];
  let exists = true;
  const query = {
    select: () => query, eq: () => query, maybeSingle: async () => ({ data: exists ? { id: "x" } : null, error: null }),
    update: (values) => (saved.push(["update", values]), { eq: () => ({ eq: async () => ({ error: null }) }) }),
    insert: async (values) => (saved.push(["insert", values]), { error: null }),
  };
  const { POST } = loader({
    "@/lib/observability/logger": { logFailure() {}, withRequestLogging: (_route, handler) => handler, logger: { warn() {}, error() {} } },
    "@/lib/supabase/server": { requireMember: async () => ({ supabase: { from: () => query } }) },
    "@/lib/billing-server": { requirePlan: async () => {} },
    "@/lib/server-security": { checkOrigin() {}, noStore: {}, apiError: (error) => { throw error; } },
    "@/lib/catalog-cache": { invalidateCatalog: async () => {} },
    "@/lib/cloudflare": {},
    "@/lib/sync-video": {},
  })("src/app/api/restaurants/[id]/catalog/route.ts");
  const id = "1a000000-0000-4000-8000-000000000001";
  const save = async (over) => {
    const product = { ...row(id, "Suco de laranja"), category_id: id, ...over };
    const answer = await POST(new Request("http://localhost/", { method: "POST", body: JSON.stringify({ action: "save_product", product }) }), { params: Promise.resolve({ id }) });
    assert.equal(answer.status, 200);
    const [how, values] = saved.pop();
    assert.equal(how, exists ? "update" : "insert");
    return "table_only" in values ? values.table_only : "not named";
  };
  // Before migration 032 there is no such column: naming it would refuse every save.
  assert.equal(await save({}), "not named");
  assert.equal(await save({ table_only: true }), true);
  assert.equal(await save({ table_only: false }), false, "the owner changed their mind");
  // The first product of a new restaurant: no other one tells the screen whether the column is there.
  exists = false;
  assert.equal(await save({ table_only: false }), "not named");
  assert.equal(await save({ table_only: true }), true);
});

test("the refusal of the server reaches the customer in plain words", () => {
  const { errorCode, errorStatus } = loader()("src/lib/observability/core.ts");
  const { apiErrorMessages } = loader()("src/lib/client-api.ts");
  assert.equal(errorCode({ code: "P0001", message: "TABLE_ONLY" }), "TABLE_ONLY");
  assert.equal(errorStatus("TABLE_ONLY"), 400);
  assert.match(apiErrorMessages.TABLE_ONLY, /só para pedidos na mesa/);
});
