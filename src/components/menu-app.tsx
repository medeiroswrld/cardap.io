"use client";
import { OrderChoices } from "./order-choices";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Flame,
  Hamburger,
  IceCreamBowl,
  Info,
  Clapperboard,
  List,
  MapPin,
  Minus,
  Play,
  Plus,
  Search,
  ShoppingBag,
  Soup,
  Sparkles,
  Utensils,
  GlassWater,
  X,
} from "lucide-react";
import { useDemo, type OnlineChoice } from "./demo-provider";
import { categoryThumb } from "@/lib/menu-look";
import { hasOwnStyle } from "@/lib/menu-theme";
import { useMenuTheme } from "./use-menu-theme";
import { Brand, DemoBanner } from "./brand";
import { Button } from "./ui/button";
import { Modal } from "./ui/dialog";
import { ProductMedia } from "./product-media";
import { ImmersiveMenu } from "./immersive-menu";
import { ModeToggle } from "./mode-toggle";
import { ProductFeedbackModal } from "./product-feedback";
import { money } from "@/lib/utils";
import {
  isValidChange,
  missingForMinimum,
  orderTotals,
} from "@/lib/online-order";
import {
  draftToChoice,
  initialDraft,
  reconcileDraft,
  unavailableModeMessage,
} from "@/lib/fulfillment-draft";
import {
  DiscountRow,
  FulfillmentFields,
  FulfillmentTotals,
  MinimumNotice,
  TableOnlyNotice,
} from "./fulfillment-fields";
import type { Product } from "@/lib/types";
import { BagOffers, useBagOffers } from "./bag-offers";
import { CouponField, useCoupon } from "./coupon-field";
import { isCouponRefreshCode } from "@/lib/coupons";
import { apiErrorCode, apiErrorMessages } from "@/lib/client-api";
import {
  menuProducts,
  rememberTable,
  rememberedTable,
  tableNumber,
  tableOnlyNames,
  withoutTableOnly,
} from "@/lib/table-only";
import { captureCampaignParams } from "@/lib/campaign-params";
const categoryIcons: Record<string, typeof Hamburger> = {
  burger: Hamburger,
  fries: Soup,
  drink: GlassWater,
  dessert: IceCreamBowl,
};
/** linkTable: the table of the QR code, so that the page already comes with its menu. */
export function MenuApp({ linkTable = null }: { linkTable?: number | null }) {
  const { state, ready, add, notify, mode, slug, online } = useDemo();
  useMenuTheme(state.settings.theme);
  const rawCover = state.settings.theme?.cover_url;
  const safeCover =
    rawCover && /^https:\/\/[^"'()\\\s]+$/.test(rawCover)
      ? rawCover
      : undefined;
  const [category, setCategory] = useState("todos");
  const [query, setQuery] = useState("");
  // Each restaurant picks how its menu opens; the demo keeps the reels.
  const [view, setView] = useState<"feed" | "list">(() =>
    state.settings.startView === "lista" ? "list" : "feed",
  );
  const [reelsStart, setReelsStart] = useState<string | undefined>();
  const [selected, setSelected] = useState<Product | null>(null);
  const [feedbackProduct, setFeedbackProduct] = useState<Product | null>(null);
  const [bagOpen, setBagOpen] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [newsOpen, setNewsOpen] = useState(false);
  const [table, setTable] = useState(linkTable ?? (mode === "demo" ? 4 : 1));
  const [hasTable, setHasTable] = useState(linkTable !== null);
  // The list is costly to lay out the first time (text and images of every
  // dish). While the reels are open it is built once in the background,
  // invisible ("warming"), then parked with content-visibility so it costs
  // nothing until the customer switches to it.
  const [listState, setListState] = useState<"off" | "warming" | "parked">(
    () => (view === "list" ? "parked" : "off"),
  );
  const showList = () => {
    setListState("parked");
    setView("list");
  };
  useEffect(() => {
    if (view !== "feed" || !ready || listState === "parked") return;
    if (listState === "warming") {
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setListState("parked"));
      });
      return () => cancelAnimationFrame(frame);
    }
    // Safari has no requestIdleCallback: there the delay alone schedules it.
    const hasIdle = typeof requestIdleCallback === "function";
    let idle = 0;
    const delay = setTimeout(() => {
      if (hasIdle)
        idle = requestIdleCallback(() => setListState("warming"), {
          timeout: 3000,
        });
      else setListState("warming");
    }, 1500);
    return () => {
      clearTimeout(delay);
      if (hasIdle && idle) cancelIdleCallback(idle);
    };
  }, [view, ready, listState]);
  useEffect(() => {
    // Campaign links: keep ?cupom=/?origem= for the session and clean the URL.
    if (mode === "connected") captureCampaignParams(slug);
    queueMicrotask(() => {
      const known =
        tableNumber(new URLSearchParams(window.location.search).get("mesa")) ??
        (mode === "connected" ? rememberedTable(slug) : null);
      if (known !== null) {
        setTable(known);
        setHasTable(true);
        rememberTable(slug, known);
      }
    });
  }, [mode, slug]);
  // Came by the QR code of a table, picked one, or the restaurant only serves tables. Everybody else is
  // ordering for pickup or delivery, and does not see what is only served at the table.
  const atTable = hasTable || !online;
  const products = useMemo(() => menuProducts(state.products, atTable), [state.products, atTable]);
  // Null: "Não estou na mesa".
  const sitAt = (number: number | null) => {
    setHasTable(number !== null);
    if (number !== null) setTable(number);
    rememberTable(slug, number);
  };
  const categories = state.categories.filter(
    (c) =>
      c.visible &&
      products.some((p) => p.categoryId === c.id && p.published),
  );
  const thumbs = useMemo(
    () =>
      new Map(
        state.categories.map((c) => [c.id, categoryThumb(products, c.id)] as const),
      ),
    [state.categories, products],
  );
  const items = products.filter(
    (p) =>
      p.published &&
      categories.some((c) => c.id === p.categoryId) &&
      (category === "todos" || p.categoryId === category) &&
      `${p.name} ${p.description}`
        .toLocaleLowerCase("pt-BR")
        .includes(query.toLocaleLowerCase("pt-BR")),
  );
  const count = state.bag.reduce((sum, i) => sum + i.quantity, 0);
  const total = state.bag.reduce((sum, i) => sum + i.quantity * i.price, 0);
  const closedMessage =
    state.settings.closedMessage ?? "Estamos com os pedidos pausados.";
  const videoItems = products.filter(
    (p) =>
      p.published && p.video && categories.some((c) => c.id === p.categoryId),
  );
  const openReels = (productId: string) => {
    setCategory("todos");
    setQuery("");
    setReelsStart(productId);
    setView("feed");
  };
  const choose = (id: string) => {
    setCategory(id);
    requestAnimationFrame(() =>
      document
        .querySelector(".mobile-categories .category-button.active")
        ?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
  };
  const quickAdd = (p: Product) => {
    if (p.removableIngredients?.length || p.addOns?.length) {
      setSelected(p);
      return;
    }
    try {
      add({ productId: p.id, quantity: 1, note: "", price: p.price });
    } catch (e) {
      notify((e as Error).message);
    }
  };
  const categoryButtons = (
    <>
      <button
        className={`category-button ${category === "todos" ? "active" : ""}`}
        onClick={() => choose("todos")}
      >
        <span className="category-thumb" aria-hidden="true">
          <Utensils size={21} />
        </span>
        <span>Para você</span>
        <ChevronRight size={16} />
      </button>
      {categories.map((c) => {
        const Icon = categoryIcons[c.icon] || Utensils;
        const thumb = thumbs.get(c.id);
        return (
          <button
            key={c.id}
            className={`category-button ${category === c.id ? "active" : ""}`}
            onClick={() => choose(c.id)}
          >
            <span className="category-thumb" aria-hidden="true">
              {thumb ? (
                <img src={thumb} alt="" width={56} height={56} loading="lazy" decoding="async" />
              ) : (
                <Icon size={21} />
              )}
            </span>
            <span>{c.name}</span>
            <ChevronRight size={16} />
          </button>
        );
      })}
    </>
  );
  const regularCatalog = (
    <>
      <DemoBanner />
      <header className="customer-header">
        <Brand />
        <nav className="header-nav" aria-label="Principal">
          <Link href={`/r/${slug}`} className="current">
            Cardápio
          </Link>
          <Link href={`/r/${slug}/pedidos`}>Meus pedidos</Link>
        </nav>
        <div className="header-actions">
          {!hasOwnStyle(state.settings.theme) && <ModeToggle compact />}
          <button className="table-pill" onClick={() => setInfoOpen(true)}>
            <MapPin size={16} />
            <span>{atTable ? `Mesa ${String(table).padStart(2, "0")}` : "Na mesa?"}</span>
            <ChevronDown size={14} />
          </button>
          <button
            className="mobile-bag button button-icon button-outline"
            aria-label={`Abrir sacola com ${count} itens`}
            onClick={() => setBagOpen(true)}
          >
            <ShoppingBag size={21} />
            {count > 0 && <span className="count-dot">{count}</span>}
          </button>
        </div>
      </header>
      <main className="menu-main">
        <div
          className={`menu-intro${safeCover ? " has-cover" : ""}`}
          style={
            safeCover ? { backgroundImage: `url("${safeCover}")` } : undefined
          }
        >
          <div>
            <div className="open-label">
              <span
                className={state.settings.accepting ? "open-dot" : "closed-dot"}
              />
              {state.settings.accepting
                ? "A casa está aberta"
                : "Pedidos pausados"}
              <span className="intro-dot">·</span>
              <span>Feito na hora, pra você</span>
            </div>
            <h1>
              Deu fome?{" "}
              <span>
                {mode === "demo"
                  ? "Deixa com a Brasa."
                  : `Escolha no ${state.settings.name}.`}
              </span>
            </h1>
            <p>Conheça os sabores da casa. Seu próximo favorito está aqui.</p>
          </div>
          <button className="restaurant-info" onClick={() => setInfoOpen(true)}>
            <Info size={17} /> Sobre a casa
          </button>
        </div>
        {!state.settings.accepting && (
          <div className="notice closed-notice" role="status">
            <Clock3 size={18} />
            <div>
              <strong>{closedMessage}</strong>
              {state.settings.weeklyHours && (
                <span>Horário: {state.settings.weeklyHours}</span>
              )}
              <span>Você pode continuar explorando o cardápio.</span>
            </div>
          </div>
        )}
        {videoItems.length > 0 && (
          <section className="video-strip" aria-label="Pratos em vídeo">
            <h2>Veja em vídeo</h2>
            <div className="video-strip-row">
              {videoItems.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="video-strip-card"
                  onClick={() => openReels(p.id)}
                  aria-label={`Ver vídeo de ${p.name}`}
                >
                  <img src={p.image} alt="" />
                  <span className="video-strip-play">
                    <Play size={18} fill="currentColor" />
                  </span>
                  <span className="video-strip-name">{p.name}</span>
                </button>
              ))}
            </div>
          </section>
        )}
        <div className="menu-workspace">
          <aside className="menu-left">
            <div className="category-heading">O que vai ser hoje?</div>
            <nav className="desktop-categories" aria-label="Categorias">
              {categoryButtons}
            </nav>
            <div className="house-note">
              <Flame size={25} />
              <h3>
                Da nossa brasa.
                <br />
                Do seu jeito.
              </h3>
              <p>Ingredientes de verdade e cuidado em cada pedido.</p>
              <span>Preparado aqui, na hora.</span>
            </div>
            <button className="news-link" onClick={() => setNewsOpen(true)}>
              <Sparkles size={17} />
              <span>Receber novidades</span>
              <ArrowRight size={15} />
            </button>
            <div className="powered-by">
              Cardápio feito para abrir o apetite.
            </div>
          </aside>
          <section className="menu-center" aria-label="Produtos">
            <div className="menu-toolbar">
              <label className="search-field">
                <Search size={19} />
                <input
                  aria-label="Buscar no cardápio"
                  placeholder="Qual é a sua vontade?"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    aria-label="Limpar busca"
                    onClick={() => setQuery("")}
                  >
                    <X size={16} />
                  </button>
                )}
              </label>
              <div className="view-switch" aria-label="Modo de visualização">
                <button
                  aria-label="Visualizar feed"
                  aria-pressed={false}
                  onClick={() => setView("feed")}
                >
                  <Clapperboard size={18} />
                </button>
                <button
                  className="active"
                  aria-label="Visualizar lista"
                  aria-pressed={true}
                >
                  <List size={19} />
                </button>
              </div>
            </div>
            <div className="feed-meta">
              <span>
                {query
                  ? `Resultados para “${query}”`
                  : category === "todos"
                    ? "Escolhas que dão água na boca"
                    : categories.find((c) => c.id === category)?.name}
              </span>
              <span>{items.length} opções</span>
            </div>
            <div
              className="product-list"
              role="region"
              aria-label="Cardápio em lista"
            >
              {items.length === 0 ? (
                <div className="empty-state">
                  <Search size={32} />
                  <h2>Nada por aqui ainda</h2>
                  <p>Tente outro nome ou explore todas as categorias.</p>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setQuery("");
                      choose("todos");
                    }}
                  >
                    Ver todo o cardápio
                  </Button>
                </div>
              ) : (
                items.map((p, index) => (
                  <article
                    key={p.id}
                    className={`food-card ${!p.available ? "unavailable" : ""}`}
                    aria-label={`${p.name}, ${index + 1} de ${items.length}`}
                  >
                    <div className="food-visual">
                      {/* Parked in the background: no photo views are counted. */}
                      <ProductMedia
                        key={p.video || p.image}
                        product={p}
                        suspended={view !== "list"}
                      />
                    </div>
                    <div className="food-bottom">
                      <div className="list-product-info">
                        <h2>
                          <button onClick={() => setSelected(p)}>
                            {p.name}
                          </button>
                        </h2>
                        <p>{p.description}</p>
                      </div>
                      <div className="price-block">
                        <span>
                          {p.available ? "Feito na hora" : "Volta em breve"}
                        </span>
                        <strong>{money(p.price)}</strong>
                      </div>
                      <Button
                        disabled={
                          !ready || !p.available || !state.settings.accepting
                        }
                        onClick={() => quickAdd(p)}
                        aria-label={`Adicionar ${p.name}`}
                      >
                        <Plus size={18} />
                        <span>
                          {!p.available
                            ? "Indisponível"
                            : !state.settings.accepting
                              ? "Fechado"
                              : "Adicionar"}
                        </span>
                      </Button>
                    </div>
                  </article>
                ))
              )}
            </div>
          </section>
          <aside className="bag-aside">
            <Bag atTable={atTable} onCheckout={() => setCheckoutOpen(true)} />
            <div className="payment-note">
              <Check size={16} />
              <span>Peça por aqui. Pague no local.</span>
            </div>
            {atTable && (
              <div className="table-service">
                <Utensils size={17} />
                <div>
                  <strong>
                    Você está na mesa {String(table).padStart(2, "0")}
                  </strong>
                  <p>A gente leva o pedido até você.</p>
                </div>
              </div>
            )}
          </aside>
        </div>
      </main>
      <nav className="mobile-categories" aria-label="Categorias do cardápio">
        {categoryButtons}
      </nav>
      {count > 0 && (
        <button className="floating-bag" onClick={() => setBagOpen(true)}>
          <span>
            <span className="bag-count">{count}</span> Ver minha sacola
          </span>
          <strong>
            {money(total)} <ChevronRight size={16} />
          </strong>
        </button>
      )}
    </>
  );
  return (
    <div
      className={`customer-app ${view === "feed" ? "reels-mode" : "list-mode"}`}
    >
      {view === "feed" ? (
        <ImmersiveMenu
          logoUrl={state.settings.theme?.logo_url}
          showModeToggle={!hasOwnStyle(state.settings.theme)}
          ready={ready}
          items={items}
          categories={categories}
          category={category}
          choose={choose}
          query={query}
          setQuery={setQuery}
          name={state.settings.name}
          demo={mode === "demo"}
          count={count}
          table={atTable ? table : 0}
          accepting={state.settings.accepting}
          closedMessage={closedMessage}
          startId={reelsStart}
          blocked={
            !!selected ||
            !!feedbackProduct ||
            bagOpen ||
            checkoutOpen ||
            infoOpen ||
            newsOpen
          }
          onProduct={setSelected}
          onBag={() => setBagOpen(true)}
          onInfo={() => setInfoOpen(true)}
          onList={showList}
          onFeedback={setFeedbackProduct}
        />
      ) : null}
      {listState !== "off" && (
        <div
          className={`list-host${view === "list" ? "" : ` list-${listState}`}`}
          inert={view !== "list"}
          aria-hidden={view !== "list" || undefined}
        >
          {regularCatalog}
        </div>
      )}
      <ProductFeedbackModal
        restaurantId={feedbackProduct?.restaurantId || ""}
        product={feedbackProduct}
        onClose={() => setFeedbackProduct(null)}
      />
      <Modal open={bagOpen} onOpenChange={setBagOpen} title="Sua sacola">
        <Bag
          inModal
          atTable={atTable}
          onCheckout={() => {
            setBagOpen(false);
            setCheckoutOpen(true);
          }}
        />
      </Modal>
      <Modal
        open={checkoutOpen}
        onOpenChange={setCheckoutOpen}
        title="Falta pouco para matar a fome"
        description={
          online
            ? "Confira seus dados e escolha se é na mesa, retirada ou entrega."
            : "Confira seus dados. O pagamento é feito no local."
        }
      >
        <Checkout table={table} hasTable={hasTable} onSit={sitAt} />
      </Modal>
      <Modal
        open={!!selected}
        onOpenChange={(v) => {
          if (!v) setSelected(null);
        }}
        title={selected?.name || "Produto"}
        description="Conheça os ingredientes e deixe o pedido do seu jeito."
      >
        {selected?.restaurantId && selected.feedbackEnabled !== false && (
          <button
            className="button button-outline"
            onClick={() => {
              setFeedbackProduct(selected);
              setSelected(null);
            }}
          >
            Curtidas e comentários
          </button>
        )}
        {selected && (
          <ProductDetail
            key={selected.id}
            product={selected}
            onClose={() => setSelected(null)}
          />
        )}
      </Modal>
      <Modal
        open={infoOpen}
        onOpenChange={setInfoOpen}
        title={`Bem-vindo ao ${state.settings.name}`}
        description="Uma casa de burgers, bons ingredientes e boas escolhas."
      >
        <div className="info-lines">
          <p>
            <MapPin size={20} />
            {state.settings.address}
          </p>
          <p>
            <Clock3 size={20} />
            {state.settings.hours}
          </p>
          <p>
            <Utensils size={20} />
            Atendimento na mesa • pagamento no local
          </p>
        </div>
        <label className="form-label">
          Sua mesa
          <select
            value={atTable ? table : ""}
            onChange={(e) => sitAt(tableNumber(e.target.value))}
          >
            {online && <option value="">{atTable ? "Não estou na mesa" : "Escolha sua mesa"}</option>}
            {Array.from({ length: state.settings.tables }, (_, i) => (
              <option key={i} value={i + 1}>
                Mesa {String(i + 1).padStart(2, "0")}
              </option>
            ))}
          </select>
        </label>
        <p className="field-help">
          Confira o número indicado na sua mesa antes de pedir.
        </p>
        <Button className="full-width" onClick={() => setInfoOpen(false)}>
          Continuar no cardápio
        </Button>
        <div className="restaurant-quick-links">
          <Link href={`/r/${slug}/pedidos`}>Meus pedidos</Link>
          <button
            onClick={() => {
              setInfoOpen(false);
              setNewsOpen(true);
            }}
          >
            Receber novidades
          </button>
          <Link
            href={mode === "demo" ? "/privacidade" : `/r/${slug}/privacidade`}
          >
            Privacidade
          </Link>
        </div>
      </Modal>
      <Modal
        open={newsOpen}
        onOpenChange={setNewsOpen}
        title="Um lugar para as boas novidades"
        description={`Escolha receber novidades e ofertas do ${state.settings.name}.`}
      >
        <Newsletter onComplete={() => setNewsOpen(false)} />
      </Modal>
    </div>
  );
}
// The "Antes de fechar…" step shows at most once per page load (visit).
let upsellPromptShown = false;

export function Bag({
  onCheckout,
  atTable,
  inModal = false,
}: {
  onCheckout: () => void;
  atTable: boolean;
  inModal?: boolean;
}) {
  const { state, update, notify, ready } = useDemo();
  const count = state.bag.reduce((s, i) => s + i.quantity, 0);
  const total = state.bag.reduce((s, i) => s + i.quantity * i.price, 0);
  const offers = useBagOffers(atTable);
  const [prompting, setPrompting] = useState(false);
  const showPrompt = prompting && count > 0;
  const change = (index: number, delta: number) => {
    const nextCount = state.bag.reduce(
      (sum, b, i) =>
        sum +
        (i === index
          ? Math.max(0, Math.min(20, b.quantity + delta))
          : b.quantity),
      0,
    );
    if (nextCount === 0) setPrompting(false);
    try {
      update((s) => ({
        ...s,
        bag: s.bag
          .map((b, i) =>
            i === index
              ? { ...b, quantity: Math.min(20, b.quantity + delta) }
              : b,
          )
          .filter((b) => b.quantity > 0),
      }));
    } catch {
      notify("Não foi possível atualizar a sacola. Tente novamente.");
    }
  };
  const finish = () => {
    if (!upsellPromptShown && offers.hasOffers) {
      upsellPromptShown = true;
      setPrompting(true);
      return;
    }
    setPrompting(false);
    onCheckout();
  };
  return (
    <div className={`bag-panel ${inModal ? "bag-modal" : ""}`}>
      {!inModal && (
        <div className="bag-heading">
          <h2>
            <ShoppingBag size={20} />
            Sua sacola
          </h2>
          <span>
            {count} {count === 1 ? "item" : "itens"}
          </span>
        </div>
      )}
      {showPrompt ? (
        <div className="bag-prompt">
          <h3>Antes de fechar…</h3>
          <BagOffers offers={offers} />
          <Button
            className="full-width"
            disabled={!count || !ready || !state.settings.accepting}
            onClick={finish}
          >
            {offers.hasOffers ? "Não, obrigado, finalizar" : "Finalizar pedido"}
          </Button>
          <button
            type="button"
            className="button button-ghost"
            onClick={() => setPrompting(false)}
          >
            Voltar para a sacola
          </button>
        </div>
      ) : (
        <>
          {!count ? (
            <div className="bag-empty">
              <div className="empty-bag-icon">
                <ShoppingBag size={35} strokeWidth={1.25} />
                <span>+</span>
              </div>
              <h3>
                Uma boa escolha
                <br />
                começa por aqui.
              </h3>
              <p>
                Adicione seus favoritos e deixe
                <br />o resto com a gente.
              </p>
              <span className="empty-bag-line" />
            </div>
          ) : (
            <div className="bag-items">
              {state.bag.map((item, i) => {
                const p = state.products.find((p) => p.id === item.productId);
                return (
                  <div key={`${item.productId}-${i}`} className="bag-item">
                    <img src={p?.image || "/images/burger.jpg"} alt="" />
                    <div>
                      <strong>{p?.name || "Produto removido"}</strong>
                      <span>{money(item.price)}</span>
                      <OrderChoices
                        removed={item.removedIngredients}
                        additions={item.addOns}
                      />
                      {item.note && <small>{item.note}</small>}
                      <div className="quantity-control">
                        <button
                          aria-label={`Diminuir ${p?.name}`}
                          onClick={() => change(i, -1)}
                        >
                          <Minus size={13} />
                        </button>
                        <span>{item.quantity}</span>
                        <button
                          aria-label={`Aumentar ${p?.name}`}
                          disabled={item.quantity >= 20}
                          onClick={() => change(i, 1)}
                        >
                          <Plus size={13} />
                        </button>
                      </div>
                    </div>
                    <button
                      className="remove-item"
                      aria-label={`Remover ${p?.name}`}
                      onClick={() => change(i, -item.quantity)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {count > 0 && <BagOffers offers={offers} />}
        </>
      )}
      <div className="bag-summary">
        <div>
          <span>Subtotal</span>
          <strong>{money(total)}</strong>
        </div>
        <div className="total-row">
          <span>Total do pedido</span>
          <strong>{money(total)}</strong>
        </div>
        <Button
          className="full-width"
          disabled={!count || !ready || !state.settings.accepting}
          onClick={finish}
        >
          Revisar pedido <ArrowRight size={17} />
        </Button>
        <p>Sem taxa de serviço adicionada por aqui.</p>
      </div>
    </div>
  );
}
function ProductDetail({
  product,
  onClose,
}: {
  product: Product;
  onClose: () => void;
}) {
  const { add, notify, state } = useDemo();
  const [quantity, setQuantity] = useState(1);
  const [note, setNote] = useState("");
  const [removed, setRemoved] = useState<string[]>([]);
  const [optionIds, setOptionIds] = useState<string[]>([]);
  const additions = (product.addOns || []).filter((o) =>
    optionIds.includes(o.id),
  );
  const unitPrice =
    product.price + additions.reduce((sum, o) => sum + o.price_cents, 0);
  return (
    <div className="product-detail">
      <img src={product.image} alt={product.name} />
      <p>{product.ingredients}</p>
      <div className="allergen-note">
        <Info size={16} />
        {product.allergens}
      </div>
      {!!product.removableIngredients?.length && (
        <fieldset className="choice-group">
          <legend>Ingredientes incluídos</legend>
          <p className="field-help">
            Desmarque o que deseja retirar. O preço permanece o mesmo.
          </p>
          {product.removableIngredients.map((name) => (
            <label className="choice-row" key={name}>
              <input
                type="checkbox"
                checked={!removed.includes(name)}
                onChange={(e) =>
                  setRemoved(
                    e.target.checked
                      ? removed.filter((v) => v !== name)
                      : [...removed, name],
                  )
                }
              />
              <span>{name}</span>
              <small>{removed.includes(name) ? "Retirar" : "Incluído"}</small>
            </label>
          ))}
        </fieldset>
      )}
      {!!product.addOns?.length && (
        <fieldset className="choice-group">
          <legend>Adicionais opcionais</legend>
          <p className="field-help">
            Marque o que quiser acrescentar. Valores por unidade.
          </p>
          {product.addOns.map((o) => (
            <label className="choice-row" key={o.id}>
              <input
                type="checkbox"
                checked={optionIds.includes(o.id)}
                disabled={optionIds.length >= 30 && !optionIds.includes(o.id)}
                onChange={(e) =>
                  setOptionIds(
                    e.target.checked
                      ? [...optionIds, o.id]
                      : optionIds.filter((id) => id !== o.id),
                  )
                }
              />
              <span>{o.name}</span>
              <small>
                {o.price_cents ? "+ " + money(o.price_cents) : "Grátis"}
              </small>
            </label>
          ))}
        </fieldset>
      )}
      <label className="form-label">
        Alguma observação?
        <textarea
          maxLength={300}
          placeholder="Ex.: sem cebola, por favor."
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <div className="product-detail-footer">
        <div className="quantity-control large">
          <button
            aria-label="Diminuir quantidade"
            disabled={quantity === 1}
            onClick={() => setQuantity(quantity - 1)}
          >
            <Minus size={16} />
          </button>
          <strong>{quantity}</strong>
          <button
            aria-label="Aumentar quantidade"
            disabled={quantity === 20}
            onClick={() => setQuantity(quantity + 1)}
          >
            <Plus size={16} />
          </button>
        </div>
        {!state.settings.accepting && (
          <p className="detail-closed" role="status">
            {state.settings.closedMessage ?? "Estamos com os pedidos pausados."}
          </p>
        )}
        <Button
          disabled={!product.available || !state.settings.accepting}
          onClick={() => {
            try {
              add({
                productId: product.id,
                quantity,
                note,
                price: unitPrice,
                removedIngredients: removed,
                addOns: additions.map(({ id, name, price_cents }) => ({
                  id,
                  name,
                  price_cents,
                })),
              });
              onClose();
            } catch (e) {
              notify((e as Error).message);
            }
          }}
        >
          {product.available
            ? `Adicionar • ${money(unitPrice * quantity)}`
            : "Indisponível"}
        </Button>
      </div>
    </div>
  );
}
function Checkout({
  table,
  hasTable,
  onSit,
}: {
  table: number;
  hasTable: boolean;
  /** The table picked here counts for the menu too. */
  onSit: (table: number) => void;
}) {
  const router = useRouter();
  const { state, update, checkout, mode, slug, online, restaurantId } = useDemo();
  // The customer picks Mesa, Retirada or Entrega; a catalog refresh never
  // switches the choice by itself. A QR code link (?mesa=) starts on Mesa.
  const canTable = state.settings.tables > 0;
  const [onTable, setOnTable] = useState(() => !online || (hasTable && canTable));
  const useOnline = !onTable && !!online;
  // At the table name and WhatsApp are optional, and the restaurant may hide them.
  const showContact = !onTable || state.settings.tableAskContact !== false;
  const [draft, setDraft] = useState(() =>
    online ? initialDraft(online) : null,
  );
  if (draft && online) {
    const reconciled = reconcileDraft(draft, online);
    if (reconciled !== draft) setDraft(reconciled);
  }
  const onlineGone = !onTable && !online;
  const tableOnly = useOnline ? tableOnlyNames(state.bag, state.products) : [];
  const removeTableOnly = () => {
    try {
      update((s) => ({ ...s, bag: withoutTableOnly(s.bag, s.products) }));
      setError("");
    } catch {
      setError("Não foi possível atualizar a sacola. Tente novamente.");
    }
  };
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  // Without a QR code, or with one of a table that is gone, the customer picks the table on purpose (no
  // silent "Mesa 01").
  const [chosenTable, setChosenTable] = useState(() =>
    (hasTable || !online) && table <= state.settings.tables ? table : 0,
  );
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = useRef<string>("");
  const total = state.bag.reduce((s, i) => s + i.price * i.quantity, 0);
  const zone = draft && online ? online.zones.find((z) => z.id === draft.zoneId) ?? null : null;
  const fee = useOnline && draft ? orderTotals(total, draft.fulfillment, zone).fee : 0;
  // The coupon field only exists for real restaurants (hidden in the demo).
  const coupon = useCoupon({
    restaurantId: mode === "connected" ? restaurantId : undefined,
    slug,
    subtotal: total,
    fee,
  });
  const tableSelect = (
    <label className="form-label">
      Mesa
      <select
        required
        value={chosenTable || ""}
        onChange={(e) => {
          setChosenTable(Number(e.target.value));
          onSit(Number(e.target.value));
        }}
      >
        {!chosenTable && <option value="">Escolha sua mesa</option>}
        {Array.from({ length: state.settings.tables }, (_, i) => (
          <option key={i} value={i + 1}>
            Mesa {String(i + 1).padStart(2, "0")}
          </option>
        ))}
      </select>
    </label>
  );
  const discount = coupon.effective
    ? { code: coupon.effective.code, cents: coupon.discount }
    : null;
  return (
    <form
      className="form-stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || coupon.busy) return;
        setBusy(true);
        setError("");
        let couponSent = false;
        try {
          let choice: OnlineChoice | undefined;
          if (useOnline) {
            if (!online || !draft)
              throw new Error(
                "Este restaurante deixou de aceitar pedidos para retirada e entrega agora.",
              );
            const unavailable = unavailableModeMessage(draft, online);
            if (unavailable) throw new Error(unavailable);
            if (tableOnly.length > 0) throw new Error(apiErrorMessages.TABLE_ONLY);
            if (
              draft.fulfillment === "entrega" &&
              missingForMinimum(total, online.minimum) > 0
            )
              throw new Error(
                "O pedido ainda não atingiu o valor mínimo para entrega.",
              );
            if (
              draft.fulfillment === "entrega" &&
              (draft.street.trim().length < 3 || draft.number.trim().length < 1)
            )
              throw new Error("Confira rua e número do endereço de entrega.");
            choice = draftToChoice(draft, online.zones);
            if (
              choice.changeFor !== null &&
              !isValidChange(
                choice.changeFor,
                orderTotals(total, draft.fulfillment, zone).total - coupon.discount,
                choice.payment,
              )
            )
              throw new Error(
                "O troco precisa ser para um valor igual ou maior que o total.",
              );
          }
          if (coupon.pendingTyped)
            throw new Error(
              "Toque em Aplicar para usar o cupom, ou limpe o campo para continuar sem ele.",
            );
          if (!key.current) key.current = crypto.randomUUID();
          couponSent = !!coupon.effective;
          const order = await checkout({
            name: showContact ? name : "",
            phone: showContact ? phone : "",
            table: chosenTable,
            consent: showContact && consent,
            key: key.current,
            online: choice,
            coupon: coupon.effective
              ? { code: coupon.effective.code, expectedDiscountCents: coupon.discount }
              : undefined,
          });
          router.push(`/r/${slug}/pedido/${order.id}`);
        } catch (error) {
          const message = (error as Error).message;
          setError(message);
          setBusy(false);
          // An order that carried a coupon and failed on price/coupon: show the current preview.
          if (couponSent && isCouponRefreshCode(apiErrorCode(error))) coupon.refresh();
        }
      }}
    >
      {mode === "demo" && (
        <div className="notice small">
          Pedido de demonstração. Seus dados ficam apenas neste navegador. Use
          dados fictícios para testar.
        </div>
      )}
      {showContact && (
      <label className="form-label">
        {onTable ? "Seu nome (opcional)" : "Como podemos chamar você?"}
        <input
          required={!onTable}
          minLength={onTable ? undefined : 2}
          maxLength={80}
          autoComplete="given-name"
          placeholder="Seu nome"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      )}
      <div className="form-columns">
        {showContact && (
        <label className="form-label">
          {onTable ? "WhatsApp com DDD (opcional)" : "WhatsApp com DDD"}
          <input
            required={!onTable}
            type="tel"
            inputMode="tel"
            autoComplete="tel-national"
            pattern="[0-9()+.\s-]{8,24}"
            placeholder="(11) 99999-9999"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </label>
        )}
        {onTable && !online && tableSelect}
      </div>
      {onlineGone && (
        <p className="notice small" role="alert">
          Este restaurante deixou de aceitar pedidos para retirada e entrega
          agora.
        </p>
      )}
      {draft && online && (
        <FulfillmentFields
          options={online}
          draft={draft}
          onChange={setDraft}
          table={canTable ? { chosen: onTable, onChoose: setOnTable } : undefined}
          notice={
            <TableOnlyNotice
              names={tableOnly}
              onRemove={withoutTableOnly(state.bag, state.products).length > 0 ? removeTableOnly : undefined}
            />
          }
        />
      )}
      {onTable && online && tableSelect}
      <div className="checkout-summary">
        {state.bag.map((i, index) => (
          <div key={index}>
            <span>
              {i.quantity}×{" "}
              {state.products.find((p) => p.id === i.productId)?.name}
              <OrderChoices
                removed={i.removedIngredients}
                additions={i.addOns}
              />
              {i.note && <small>{i.note}</small>}
            </span>
            <strong>{money(i.quantity * i.price)}</strong>
          </div>
        ))}
        {useOnline && draft && online ? (
          <FulfillmentTotals
            options={online}
            draft={draft}
            subtotal={total}
            discount={discount}
          />
        ) : (
          onTable && (
            <>
              {discount && (
                <div>
                  <span>Subtotal</span>
                  <strong>{money(total)}</strong>
                </div>
              )}
              <DiscountRow discount={discount} />
              <div className="total-row">
                <span>Total • pagamento no local</span>
                <strong>{money(total - coupon.discount)}</strong>
              </div>
            </>
          )
        )}
      </div>
      <CouponField coupon={coupon} />
      {useOnline && draft && online && (
        <MinimumNotice options={online} draft={draft} subtotal={total} />
      )}
      {/* Offers need a WhatsApp: at the table the box shows once one is typed. */}
      {(!onTable || (showContact && phone.trim() !== "")) && (
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
        />
        <span>
          Quero receber novidades e ofertas do {state.settings.name} no
          WhatsApp. Posso cancelar quando quiser.{" "}
          <small>Opcional. Isso não interfere no seu pedido.</small>
        </span>
      </label>
      )}
      <p className="privacy-note">
        {showContact &&
          "Seu nome e WhatsApp serão usados para atender este pedido. O número informado não é verificado. "}
        {useOnline &&
          draft?.fulfillment === "entrega" &&
          "O endereço é usado apenas para entregar este pedido. "}
        {useOnline &&
          online?.cardOnline &&
          draft?.payment === "cartao_online" &&
          "No cartão, seu nome, WhatsApp e e-mail vão para o Mercado Pago, que processa o pagamento. "}
        <Link href={mode === "demo" ? "/privacidade" : `/r/${slug}/privacidade`}>Entenda sua privacidade</Link>.
      </p>
      {error && (
        <div role="alert" className="form-error">
          {error}
        </div>
      )}
      <Button
        type="submit"
        className="full-width"
        disabled={busy || onlineGone || coupon.busy}
      >
        {busy
          ? "Salvando pedido…"
          : coupon.busy
            ? "Aplicando cupom…"
          : mode === "demo"
            ? "Enviar pedido de demonstração"
            : "Enviar pedido"}
        <ArrowRight size={17} />
      </Button>
    </form>
  );
}
function Newsletter({ onComplete }: { onComplete: () => void }) {
  const { subscribe, state, mode } = useDemo();
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState("");
  return (
    <form
      className="form-stack"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        try {
          setBusy(true);
          await subscribe(
            String(data.get("name")),
            String(data.get("phone")),
            consent,
          );
          onComplete();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="form-label">
        Seu nome
        <input name="name" required minLength={2} maxLength={80} />
      </label>
      <label className="form-label">
        WhatsApp com DDD
        <input name="phone" type="tel" required pattern="[0-9()+.\s-]{8,24}" />
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
        />
        <span>
          Quero receber novidades e ofertas do {state.settings.name} no
          WhatsApp. Posso cancelar quando quiser.
        </span>
      </label>
      <p className="field-help">
        {mode === "demo"
          ? "Demonstração local: nenhuma mensagem será enviada. Para revogar, use o painel de contatos da demonstração."
          : "Você pode revogar a autorização entrando em contato com o restaurante. O telefone informado não é verificado; preferências existentes são preservadas."}
      </p>
      {error && <p role="alert">{error}</p>}
      <Button type="submit" disabled={!consent || busy}>
        Salvar minha preferência
      </Button>
    </form>
  );
}
