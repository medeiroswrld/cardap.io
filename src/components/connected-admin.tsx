"use client";
import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Flame,
  ArrowUpRight,
  RefreshCw,
  Plus,
  ShoppingBag,
  Utensils,
  FolderOpen,
  Settings,
  Users,
  BarChart3,
  QrCode,
  LogOut,
  LayoutDashboard,
  MessageCircle,
  Trophy,
  Ticket,
  Megaphone,
  Compass,
  Wallet,
  CreditCard,
  Truck,
  Lock,
  type LucideIcon,
} from "lucide-react";
import QRCode from "qrcode";
import { browserClient } from "@/lib/supabase/browser";
import { requestJson } from "@/lib/client-api";
import type {
  Workspace,
  ProductRow,
  CategoryRow,
  RealOrder,
} from "@/lib/connected-types";
import type { OrderStatus } from "@/lib/order-flow";
import { money } from "@/lib/utils";
import { Button } from "./ui/button";
import { Modal } from "./ui/dialog";
import { MediaPicker } from "./media-picker";
import { VideoUploader, uploadProductVideo } from "./video-uploader";
import { createVideoCover } from "@/lib/video-cover";
import { optimizePhoto } from "@/lib/photo-optimizer";
import { VideoMetrics } from "./video-metrics";
import { ProductOptionsAdmin } from "./product-options-admin";
import { OrderBoard } from "./order-board";
import { DeliverySettings } from "./delivery-settings";
import { LiveDeliveries } from "./couriers/live-deliveries";
import { CouriersAdmin } from "./couriers/couriers-admin";
import { CourierSettlement } from "./couriers/courier-settlement";
import { MenuThemeSettings } from "./menu-theme-settings";
import { PixSettings } from "./pix-settings";
import { PaymentConnection, pixReturnNotice } from "./payment-connection";
import { BagSuggestionsSettings } from "./bag-suggestions-settings";
import { CustomersPanel } from "./crm/customers-panel";
import { CampaignPanel } from "./crm/campaign-panel";
import { CrmSettings } from "./crm/crm-settings";
import { useOrderAlerts } from "./use-order-alerts";
import { useOrderPrinting } from "./use-order-printing";
import { isGoogleReviewUrl } from "@/lib/feedback";
import { FeedbackAdmin } from "./feedback-admin";
import { ResultsReportPanel } from "./results-report";
import { CouponsAdmin } from "./coupons-admin";
import { WinBackPanel } from "./win-back-panel";
import { OriginsPanel } from "./origins-panel";
import { FinanceCash } from "./finance-cash";
import { FinanceMonthPanel } from "./finance-month";
import { FinanceBills } from "./finance-bills";
import { PaymentFeesSettings } from "./payment-fees-settings";
import { ModeToggle } from "./mode-toggle";
import { MarketplaceSettings } from "./marketplace-settings";
import { PlanLock, PlanLockInline, PAGE_BENEFITS } from "./plan-lock";
import { BillingSettings } from "./billing-settings";
import { BillingGate, OverdueBanner, StaffBillingNotice } from "./billing-gate";
import { allows, pageFeature, stateBlocks } from "@/lib/plans";
import { AdminOverview } from "./admin-overview";
import { hasActiveLink } from "@/lib/order-board";
import {
  pageAllowed,
  sectionOf,
  visibleSections,
  type PageKey,
  type SectionKey,
} from "@/lib/admin-sections";
type Save = (body: unknown) => Promise<void>;
// Pasted into Windows + R: downloads the setup script as text (no browser
// download, so neither the browser nor Windows blocks it) and runs it.
const PRINT_KIT_COMMAND =
  "powershell -NoProfile -ExecutionPolicy Bypass -Command \"[Net.ServicePointManager]::SecurityProtocol='Tls12'; iex ((New-Object Net.WebClient).DownloadString('https://fomeplay.com.br/downloads/impressora.ps1'))\"";
const pages = [
  ["resumo", "Visão geral", LayoutDashboard],
  ["pedidos", "Pedidos", ShoppingBag],
  ["produtos", "Produtos", Utensils],
  ["opcionais", "Opcionais", Plus],
  ["categorias", "Categorias", FolderOpen],
  ["metricas", "Métricas", BarChart3],
  ["resultados", "Resultados", Trophy],
  ["avaliacoes", "Avaliações", MessageCircle],
  ["contatos", "Clientes", Users],
  ["cupons", "Cupons", Ticket],
  ["reconquistar", "Reconquistar", Megaphone],
  ["origem", "Origem", Compass],
  ["ao_vivo", "Ao vivo", Truck],
  ["entregadores", "Entregadores", Users],
  ["acerto", "Acerto", Wallet],
  ["caixa", "Caixa do dia", Wallet],
  ["mes", "Resultado do mês", Wallet],
  ["contas", "Contas a pagar", Wallet],
  ["configuracoes", "Configurações", Settings],
  ["plano", "Plano e pagamento", CreditCard],
  ["qr", "QR das mesas", QrCode],
] as const;
const SECTION_ICONS: Record<SectionKey, LucideIcon> = {
  resumo: LayoutDashboard,
  pedidos: ShoppingBag,
  entregas: Truck,
  cardapio: Utensils,
  clientes: Users,
  relatorios: BarChart3,
  financeiro: Wallet,
  configuracoes: Settings,
};
export function ConnectedAdmin({ id }: { id: string }) {
  const router = useRouter();
  const [data, setData] = useState<Workspace | null>(null);
  const search = useSearchParams();
  const documentRejected = search.get("pagamento") === "documento";
  // Back from Mercado Pago (callback route): the answer shows once, over the settings it is about.
  const pixAnswer = search.get("pix");
  const [pixReturn, setPixReturn] = useState(() => pixReturnNotice(pixAnswer, search.get("codigo")));
  const [openPage, setPage] = useState<PageKey>(pixReturn ? "configuracoes" : "resumo");
  useEffect(() => {
    if (pixAnswer) window.history.replaceState(null, "", window.location.pathname);
  }, [pixAnswer]);
  const [lastTab, setLastTab] = useState<Partial<Record<SectionKey, PageKey>>>(
    {},
  );
  const [crmStamp, setCrmStamp] = useState(0);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [printHelp, setPrintHelp] = useState(false);
  const [printCopied, setPrintCopied] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const next = await requestJson<Workspace>(
        `/api/restaurants/${id}/workspace`,
      );
      setData(next);
      setError("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [id]);
  useEffect(() => {
    queueMicrotask(() => void refresh());
    const client = browserClient();
    const channel = client
      .channel(`orders:${id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "orders",
          filter: `restaurant_id=eq.${id}`,
        },
        () => void refresh(),
      )
      .subscribe();
    // Polls in a background tab too: Realtime can stop delivering with no error (the channel
    // still looks joined), and the new-order alert of a background tab depends on this refresh.
    // The browser stretches background timers to about a minute, which bounds the delay.
    const timer = setInterval(() => void refresh(), 15000);
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      void client.removeChannel(channel);
    };
  }, [id, refresh]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  const save: Save = async (body) => {
    setBusy(true);
    try {
      await requestJson(`/api/restaurants/${id}/catalog`, body);
      await refresh();
      setToast("Alteração salva.");
    } finally {
      setBusy(false);
    }
  };
  async function change(
    order: RealOrder,
    status: OrderStatus,
    reason?: string,
    estimate?: number,
  ) {
    setBusy(true);
    try {
      try {
        await requestJson(
          `/api/restaurants/${id}/orders/${order.id}`,
          { status, expected_status: order.status, reason, estimate },
          "PATCH",
        );
      } catch (err) {
        // Someone else may have moved the order: show the current board.
        await refresh();
        throw err;
      }
      await refresh();
      setToast("Pedido atualizado.");
    } finally {
      setBusy(false);
    }
  }
  const alerts = useOrderAlerts(data?.orders);
  const printing = useOrderPrinting(
    data?.orders,
    data?.restaurant.name ?? "",
    data?.restaurant.timezone,
  );
  const owner = data?.role === "owner";
  // Billing not in good standing (pendente, bloqueado, cancelado): the owner only gets Plano e pagamento, staff a notice.
  const billingState = data?.billing_state ?? "ativo";
  const blocked = !!data && stateBlocks(billingState);
  // A linked iFood/99Food store keeps receiving platform orders while billing is blocked, so the
  // order board stays open (with a fixed notice); everything else stays behind the billing gate.
  const linked = hasActiveLink(data?.marketplace_status ?? []);
  const staffBlocked = blocked && !owner && !linked;
  const page: PageKey = blocked
    ? owner
      ? linked && openPage === "pedidos" ? "pedidos" : "plano"
      : linked ? "pedidos" : openPage
    : openPage;
  const boardSection = { key: "pedidos" as const, label: "Pedidos", pages: ["pedidos" as const] };
  const sections = blocked
    ? owner
      ? [
          ...(linked ? [boardSection] : []),
          { key: "configuracoes" as const, label: "Plano e pagamento", pages: ["plano" as const] },
        ]
      : linked ? [boardSection] : []
    : visibleSections(owner);
  const section = sections.find((s) => s.key === sectionOf(page));
  // Pages of the Profissional plan show a lock on Essencial (the server enforces it too).
  const plan = data?.plan ?? "profissional";
  const isLocked = (p: PageKey) => {
    const feature = pageFeature(p);
    return owner && !!feature && !allows(plan, feature);
  };
  const lockedPage = isLocked(page);
  const upgrade = () => go("plano");
  const go = (next: PageKey) => {
    if (!pageAllowed(next, owner)) return;
    setPage(next);
    setLastTab((prev) => ({ ...prev, [sectionOf(next)]: next }));
  };
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!section) return;
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = section.pages.indexOf(page);
    const next =
      section.pages[(index + step + section.pages.length) % section.pages.length];
    go(next);
    const tabs =
      event.currentTarget.parentElement?.querySelectorAll<HTMLElement>(
        "[role=tab]",
      );
    tabs?.[section.pages.indexOf(next)]?.focus();
  };
  return (
    <div className="connected-admin">
      <aside className="connected-sidebar">
        <Link className="brand" href="/gestao">
          <span className="brand-icon">
            <Flame />
          </span>
          <span className="brand-name">
            {data?.restaurant.name || "Seu restaurante"}
            <span className="brand-period">.</span>
          </span>
        </Link>
        <span className="sidebar-label">
          {owner ? "Gestão do restaurante" : "Operação de pedidos"}
        </span>
        <nav aria-label="Gestão">
          {sections.map((s) => {
            const Icon = blocked && s.key === "configuracoes" ? CreditCard : SECTION_ICONS[s.key];
            const active = sectionOf(page) === s.key;
            const sectionLocked = s.pages.length > 0 && s.pages.every(isLocked);
            const remembered = lastTab[s.key];
            return (
              <button
                key={s.key}
                className={active ? "active" : ""}
                aria-current={active ? "page" : undefined}
                onClick={() =>
                  go(
                    remembered && s.pages.includes(remembered)
                      ? remembered
                      : s.pages[0],
                  )
                }
              >
                <Icon size={19} />
                {s.label}
                {sectionLocked && (
                  <Lock size={14} className="nav-lock" role="img" aria-label="Disponível no Profissional" />
                )}
              </button>
            );
          })}
        </nav>
        <div className="connected-sidebar-foot">
          <ModeToggle />
          {data && (
            <Link href={`/r/${data.restaurant.slug}`} target="_blank">
              Ver cardápio <ArrowUpRight size={17} />
            </Link>
          )}
          <button
            onClick={async () => {
              try {
                await requestJson("/api/auth", { action: "logout" });
                router.push("/login");
                router.refresh();
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          >
            <LogOut size={17} /> Sair da conta
          </button>
        </div>
      </aside>
      <main className="connected-main">
        {owner && billingState === "atrasado" && (
          <OverdueBanner
            restaurantId={id}
            since={data?.billing?.overdue_since ?? null}
            onOpenPlan={() => go("plano")}
          />
        )}
        <header className="connected-top">
          <span>
            <span
              className={`open-dot ${data?.restaurant.accepting_orders && !blocked ? "" : "paused"}`}
            />
            {data?.restaurant.accepting_orders && !blocked
              ? "Pedidos habilitados nos horários configurados"
              : "Pedidos pausados"}
          </span>
          <Button
            variant="outline"
            onClick={() => void refresh()}
            aria-label="Atualizar dados"
          >
            <RefreshCw size={16} />
            <span>Atualizar</span>
          </Button>
        </header>
        <div className="connected-content">
          {!staffBlocked && (
          <div className="page-heading">
            <div>
              <span className="eyebrow">
                {data?.restaurant.name || "Seu restaurante"}
              </span>
              <h1>{pages.find((p) => p[0] === page)?.[1]}</h1>
              <p>
                {page === "pedidos"
                  ? "Cada pedido, do recebimento à entrega."
                  : "Tudo pronto para cuidar da sua casa."}
              </p>
            </div>
          </div>
          )}
          {section && section.pages.length > 1 && (
            <div className="section-tabs" role="tablist" aria-label={section.label}>
              {section.pages.map((p) => (
                <button
                  key={p}
                  type="button"
                  role="tab"
                  aria-selected={p === page}
                  tabIndex={p === page ? 0 : -1}
                  className={p === page ? "active" : ""}
                  onClick={() => go(p)}
                  onKeyDown={onTabKey}
                >
                  {pages.find((x) => x[0] === p)?.[1]}
                  {isLocked(p) && (
                    <Lock size={13} className="tab-lock" role="img" aria-label="Disponível no Profissional" />
                  )}
                </button>
              ))}
            </div>
          )}
          {loading && <p role="status">Carregando seus dados…</p>}
          {error && (
            <div role="alert" className="notice">
              {error} Os dados podem estar desatualizados.{" "}
              <button
                className="button button-secondary"
                onClick={() => void refresh()}
              >
                Tentar novamente
              </button>
            </div>
          )}
          {pixReturn && page === "configuracoes" && (
            <div role="status" className={pixReturn.connected ? "notice" : "notice pix-return-failed"}>
              <p>{pixReturn.message}</p>
              <Button variant="ghost" onClick={() => setPixReturn(null)}>
                Entendi
              </Button>
            </div>
          )}
          {blocked && !owner && <StaffBillingNotice state={billingState} />}
          {data && !staffBlocked && (
            <>
              {owner && lockedPage && (
                <PlanLock
                  title={pages.find((p) => p[0] === page)?.[1] ?? ""}
                  benefit={PAGE_BENEFITS[page] ?? ""}
                  onUpgrade={upgrade}
                />
              )}
              {owner && page === "plano" && (
                <>
                  {blocked && <BillingGate state={billingState} restaurantId={id} />}
                  <BillingSettings
                    restaurantId={id}
                    documentRejected={documentRejected}
                    onChanged={() => void refresh()}
                  />
                </>
              )}
              {page === "resumo" && (
                <>
                  <AdminOverview
                    data={data}
                    owner={owner}
                    onOpenOrders={() => go("pedidos")}
                    onOpenBills={() => go("contas")}
                    plan={plan}
                    onUpgrade={upgrade}
                  />
                  {owner &&
                    (!data.products.length ||
                      !data.tables.length ||
                      !data.restaurant.opening_hours.length) && (
                      <div className="notice">
                        Para começar, cadastre produtos e configure as mesas e
                        os horários de atendimento.
                      </div>
                    )}
                </>
              )}
              {page === "pedidos" && (
                <>
                  <div className="connected-toolbar">
                    {!alerts.enabled ? (
                      <Button
                        variant="outline"
                        onClick={() => void alerts.enable()}
                      >
                        Ativar alertas de pedido
                      </Button>
                    ) : (
                      <Button variant="ghost" onClick={alerts.toggleMute}>
                        {alerts.muted
                          ? "Ligar som dos alertas"
                          : "Silenciar alertas"}
                      </Button>
                    )}
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={printing.auto}
                        onChange={printing.toggleAuto}
                      />{" "}
                      Imprimir pedidos novos automaticamente
                    </label>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPrintHelp(true)}
                    >
                      Imprimir sem abrir janela (Windows)
                    </Button>
                    <label className="form-label inline-label">
                      Papel
                      <select
                        value={printing.width}
                        onChange={(e) =>
                          printing.setWidth(e.target.value === "58" ? 58 : 80)
                        }
                      >
                        <option value="80">80 mm</option>
                        <option value="58">58 mm</option>
                      </select>
                    </label>
                  </div>
                  {printing.auto && (
                    <p className="field-help">
                      Ligue só no computador da impressora. Cada pedido sai uma vez
                      quando entra em &quot;Recebido&quot;. Deixe esta tela aberta.
                    </p>
                  )}
                  <OrderBoard
                    orders={data.orders}
                    busy={busy}
                    change={change}
                    restaurantName={data.restaurant.name}
                    onPrint={(order) => void printing.print(order)}
                    restaurantId={id}
                    trackingEnabled={allows(plan, "courier_tracking")}
                    onChanged={refresh}
                    marketplaceLinks={data.marketplace_status}
                    plan={plan}
                    billingState={billingState}
                    autoAccepted={alerts.autoAccepted}
                    onDismissAutoAccepted={alerts.dismissAutoAccepted}
                    timeZone={data.restaurant.timezone}
                    platformAlerts={alerts.platformNotices}
                    onDismissPlatformAlert={alerts.dismissPlatformNotice}
                    pixProblems={data.pix_problems}
                    pixDisconnected={data.payments?.broken}
                    cardDisconnected={data.payments?.broken && data.payments.card}
                  />
                </>
              )}
              {owner && page === "produtos" && (
                <Products data={data} save={save} busy={busy} />
              )}
              {owner && page === "opcionais" && (
                <ProductOptionsAdmin data={data} save={save} busy={busy} canOfferInBag={allows(plan, "upsell")} onUpgrade={upgrade} />
              )}
              {owner && page === "categorias" && (
                <Categories data={data} save={save} busy={busy} />
              )}
              {owner && page === "configuracoes" && (
                <>
                  <SettingsForm data={data} save={save} busy={busy} />
                  <MenuThemeSettings data={data} save={save} busy={busy} fullTheme={allows(plan, "theme_full")} onUpgrade={upgrade} />
                  <DeliverySettings data={data} save={save} busy={busy} onCouriersChanged={() => void refresh()} />
                  {data.payments?.connected || (data.payments?.available && allows(plan, "pix_auto")) ? (
                    <PaymentConnection
                      restaurantId={id}
                      payments={data.payments}
                      inPlan={allows(plan, "pix_auto")}
                      hasKey={!!data.pix}
                      busy={busy}
                      onChanged={async () => {
                        setPixReturn(null);
                        await refresh();
                      }}
                    />
                  ) : (
                    data.payments?.available && (
                      <PlanLockInline
                        title="Pix que se confirma sozinho"
                        benefit="Conecte o Mercado Pago do restaurante: o cliente paga e o pedido vai direto para a cozinha."
                        onUpgrade={upgrade}
                      />
                    )
                  )}
                  <PixSettings data={data} save={save} busy={busy} />
                  {allows(plan, "finance") ? (
                    <PaymentFeesSettings restaurantId={id} save={save} busy={busy} />
                  ) : (
                    <PlanLockInline
                      title="Taxas de cartão e Pix"
                      benefit="Informe as taxas para ver quanto sobra de cada venda no financeiro."
                      onUpgrade={upgrade}
                    />
                  )}
                  {allows(plan, "marketplace_orders") ? (
                    <MarketplaceSettings restaurantId={id} busy={busy} />
                  ) : (
                    <PlanLockInline
                      title="Pedidos do iFood e da 99Food"
                      benefit="Receba os pedidos do iFood e da 99Food no mesmo quadro de pedidos do seu cardápio."
                      onUpgrade={upgrade}
                    />
                  )}
                  {allows(plan, "upsell") ? (
                    <BagSuggestionsSettings key={(data.restaurant.bag_suggestions ?? []).join(",")} data={data} save={save} busy={busy} />
                  ) : (
                    <PlanLockInline
                      title="Sugestões na sacola"
                      benefit="Mostre até 3 produtos na sacola como “Que tal adicionar?” e aumente o ticket médio."
                      onUpgrade={upgrade}
                    />
                  )}
                  {allows(plan, "crm") ? (
                    <CrmSettings data={data} save={save} busy={busy} />
                  ) : (
                    <PlanLockInline
                      title="Segmentos de clientes"
                      benefit="Defina quem é recorrente, VIP ou sumido para chamar cada cliente de volta."
                      onUpgrade={upgrade}
                    />
                  )}
                </>
              )}
              {owner && !lockedPage && page === "contatos" && (
                <>
                  <CustomersPanel restaurantId={id} save={save} onChanged={() => setCrmStamp((n) => n + 1)} />
                  <CampaignPanel restaurantId={id} staleStamp={crmStamp} />
                </>
              )}
              {!lockedPage && page === "ao_vivo" && (
                <LiveDeliveries
                  restaurantId={id}
                  restaurantName={data.restaurant.name}
                  enabled={allows(plan, "courier_tracking")}
                />
              )}
              {owner && page === "entregadores" && <CouriersAdmin restaurantId={id} />}
              {owner && !lockedPage && page === "acerto" && (
                <CourierSettlement restaurantId={id} timezone={data.restaurant.timezone} />
              )}
              {owner && !lockedPage && page === "caixa" && (
                <FinanceCash
                  restaurantId={id}
                  restaurantName={data.restaurant.name}
                  timezone={data.restaurant.timezone}
                  save={save}
                  busy={busy}
                />
              )}
              {owner && !lockedPage && page === "mes" && (
                <FinanceMonthPanel
                  restaurantId={id}
                  timezone={data.restaurant.timezone}
                  save={save}
                  busy={busy}
                />
              )}
              {owner && !lockedPage && page === "contas" && (
                <FinanceBills restaurantId={id} save={save} busy={busy} />
              )}
              {owner && !lockedPage && page === "metricas" && <Metrics data={data} />}
              {owner && !lockedPage && page === "resultados" && (
                <ResultsReportPanel
                  restaurantId={id}
                  restaurantName={data.restaurant.name}
                  timezone={data.restaurant.timezone}
                  logoUrl={data.restaurant.menu_theme?.logo_url}
                />
              )}
              {owner && !lockedPage && page === "avaliacoes" && (
                <FeedbackAdmin
                  feedback={data.feedback || []}
                  enabled={data.restaurant.feedback_enabled}
                  save={save}
                  busy={busy}
                />
              )}
              {owner && !lockedPage && page === "cupons" && (
                <CouponsAdmin
                  restaurantId={id}
                  slug={data.restaurant.slug}
                  timezone={data.restaurant.timezone}
                  coupons={data.coupons ?? []}
                  save={save}
                  busy={busy}
                />
              )}
              {owner && !lockedPage && page === "reconquistar" && (
                <WinBackPanel
                  restaurantId={id}
                  restaurantName={data.restaurant.name}
                  slug={data.restaurant.slug}
                  timezone={data.restaurant.timezone}
                  coupons={data.coupons ?? []}
                />
              )}
              {owner && !lockedPage && page === "origem" && (
                <OriginsPanel
                  restaurantId={id}
                  slug={data.restaurant.slug}
                  timezone={data.restaurant.timezone}
                  origins={data.origins ?? []}
                  save={save}
                  busy={busy}
                />
              )}
              {owner && page === "qr" && <TableQR data={data} />}
            </>
          )}
        </div>
      </main>
      {toast && (
        <div role="status" className="toast">
          {toast}
        </div>
      )}
      <Modal
        open={printHelp}
        onOpenChange={(open) => {
          setPrintHelp(open);
          setPrintCopied(false);
        }}
        title="Impressão automática sem janela"
      >
        <div className="print-kit">
          <p>
            No computador ao lado da impressora, os pedidos saem sozinhos quando
            ficam &quot;Recebido&quot;, sem abrir a janela de impressão.
          </p>
          <ol>
            <li>
              No computador da impressora, aperte as teclas{" "}
              <strong>Windows + R</strong>.
            </li>
            <li>
              Clique em &quot;Copiar comando&quot;, cole na caixa que abriu
              (Ctrl + V) e aperte Enter.
            </li>
            <li>Digite o número da impressora térmica e aperte Enter.</li>
            <li>
              Entre com o e-mail e a senha do restaurante na janela que abrir.
              Pronto: ela abre sozinha quando o computador ligar.
            </li>
          </ol>
          <code className="print-kit-command">{PRINT_KIT_COMMAND}</code>
          <Button
            onClick={() =>
              void navigator.clipboard
                .writeText(PRINT_KIT_COMMAND)
                .then(() => setPrintCopied(true))
                .catch(() => setPrintCopied(false))
            }
          >
            {printCopied ? "Comando copiado" : "Copiar comando"}
          </Button>
          <p className="field-help">
            Deixe a janela do Fome Play aberta (pode minimizar). Prefere um
            arquivo?{" "}
            <a href="/downloads/fomeplay-impressora.zip" download>
              Baixar instalador
            </a>{" "}
            (se o navegador bloquear, clique em &quot;Manter&quot; no
            download).
          </p>
        </div>
      </Modal>
    </div>
  );
}
function Products({
  data,
  save,
  busy,
}: {
  data: Workspace;
  save: Save;
  busy: boolean;
}) {
  const [edit, setEdit] = useState<ProductRow | null>(null);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [checkingMedia, setCheckingMedia] = useState(false);
  const [uploaded, setUploaded] = useState<{
    id: string;
    state: string;
  } | null>(null);
  const [query, setQuery] = useState("");
  // The column came with migration 032: without it the choice would not be saved.
  const canMarkTableOnly = data.products.every((p) => p.table_only !== undefined);
  function create() {
    setFile(null);
    setUploaded(null);
    setError("");
    setEdit({
      id: crypto.randomUUID(),
      restaurant_id: data.restaurant.id,
      category_id: data.categories[0]?.id || "",
      name: "",
      description: "",
      ingredients: "",
      removable_ingredients: [],
      allergens: "",
      price_cents: 0,
      photo_url: null,
      published: false,
      available: true,
      archived: false,
      position: data.products.length,
    });
  }
  return (
    <>
      <div className="connected-toolbar">
        <input
          aria-label="Buscar produtos"
          placeholder="Buscar no seu cardápio"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <Button onClick={create} disabled={!data.categories.length}>
          <Plus size={17} /> Novo produto
        </Button>
      </div>
      {error && !edit && <p role="alert">{error}</p>}
      <div className="connected-products">
        {data.products
          .filter((p) =>
            p.name
              .toLocaleLowerCase("pt-BR")
              .includes(query.toLocaleLowerCase("pt-BR")),
          )
          .map((product) => (
            <article key={product.id} className="admin-panel connected-product">
              <img
                src={product.photo_url || "/images/placeholder.svg"}
                alt={product.name}
              />
              <div>
                <small>
                  {
                    data.categories.find((c) => c.id === product.category_id)
                      ?.name
                  }
                </small>
                <h2>{product.name}</h2>
                <strong>{money(product.price_cents)}</strong>
                <p>
                  {product.published ? "Publicado" : "Rascunho"} ·{" "}
                  {product.available ? "Disponível" : "Indisponível"}
                  {product.table_only && " · Só na mesa"}
                </p>
                <Button
                  variant="outline"
                  onClick={() => {
                    setError("");
                    setFile(null);
                    setUploaded(null);
                    setEdit(product);
                  }}
                >
                  Editar produto
                </Button>
              </div>
            </article>
          ))}
      </div>
      {!data.products.length && (
        <div className="empty-state">
          <Utensils />
          <h2>O primeiro prato é por sua conta.</h2>
          <p>
            Adicione uma foto, os ingredientes e o preço para montar seu
            cardápio.
          </p>
        </div>
      )}
      <Modal
        open={!!edit}
        onOpenChange={(open) => {
          if (!open && !busy && !uploading) setEdit(null);
        }}
        title="Editar produto"
        description="Publique quando o produto estiver pronto para aparecer no cardápio."
      >
        {edit && (
          <form
            className="form-stack"
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy || uploading || checkingMedia) return;
              setUploading(true);
              setError("");
              let productSaved = false;
              try {
                let photo = edit.photo_url;
                const photoFile = file
                  ? file.type.startsWith("video/")
                    ? await createVideoCover(file)
                    : await optimizePhoto(file)
                  : file;
                if (photoFile) {
                  const client = browserClient();
                  const path = `${data.restaurant.id}/${crypto.randomUUID()}.${photoFile.type.split("/")[1]}`;
                  const { error } = await client.storage
                    .from("restaurant-media")
                    .upload(path, photoFile, {
                      contentType: photoFile.type,
                      upsert: false,
                    });
                  if (error)
                    throw new Error(
                      "Não foi possível enviar a foto. Tente novamente.",
                    );
                  photo = client.storage
                    .from("restaurant-media")
                    .getPublicUrl(path).data.publicUrl;
                  setEdit((previous) =>
                    previous ? { ...previous, photo_url: photo } : null,
                  );
                }
                await save({
                  action: "save_product",
                  product: {
                    id: edit.id,
                    category_id: edit.category_id,
                    name: edit.name,
                    description: edit.description,
                    ingredients: edit.ingredients,
                    removable_ingredients: [
                      ...new Set(
                        (edit.removable_ingredients || [])
                          .map((v) => v.trim())
                          .filter(Boolean),
                      ),
                    ],
                    allergens: edit.allergens,
                    price_cents: edit.price_cents,
                    photo_url: photo,
                    published: edit.published,
                    available: edit.available,
                    table_only: canMarkTableOnly ? edit.table_only === true : undefined,
                    position: edit.position,
                  },
                });
                productSaved = true;
                if (file?.type.startsWith("video/")) {
                  const asset = await uploadProductVideo(
                    data.restaurant.id,
                    edit.id,
                    file,
                  );
                  setUploaded(asset);
                  setFile(null);
                } else setEdit(null);
              } catch (err) {
                setError(
                  productSaved
                    ? `O produto foi salvo, mas o vídeo não foi enviado. ${(err as Error).message}`
                    : (err as Error).message,
                );
              } finally {
                setUploading(false);
              }
            }}
          >
            <label className="form-label">
              Nome
              <input
                required
                minLength={2}
                maxLength={100}
                value={edit.name}
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              />
            </label>
            <div className="form-columns">
              <label className="form-label">
                Preço (R$)
                <input
                  type="number"
                  required
                  min="0.01"
                  max="10000"
                  step="0.01"
                  value={edit.price_cents / 100 || ""}
                  onChange={(e) =>
                    setEdit({
                      ...edit,
                      price_cents: Math.round(Number(e.target.value) * 100),
                    })
                  }
                />
              </label>
              <label className="form-label">
                Categoria
                <select
                  required
                  value={edit.category_id}
                  onChange={(e) =>
                    setEdit({ ...edit, category_id: e.target.value })
                  }
                >
                  {data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {(["description", "ingredients", "allergens"] as const).map(
              (field, index) => (
                <label className="form-label" key={field}>
                  {["Descrição", "Ingredientes", "Alérgenos"][index]}
                  <textarea
                    maxLength={[300, 1500, 400][index]}
                    value={edit[field]}
                    onChange={(e) =>
                      setEdit({ ...edit, [field]: e.target.value })
                    }
                  />
                </label>
              ),
            )}
            <label className="form-label">
              Ingredientes que o cliente pode retirar
              <textarea
                maxLength={2430}
                value={(edit.removable_ingredients || []).join("\n")}
                onChange={(e) =>
                  setEdit({
                    ...edit,
                    removable_ingredients: e.target.value.split("\n"),
                  })
                }
                placeholder={"Cebola\nTomate\nMolho"}
              />
              <span className="field-help">
                Um por linha, até 30 ingredientes (80 caracteres cada). Todos
                vêm marcados; retirar não reduz o preço. Cadastre adicionais
                pagos na aba Opcionais.
              </span>
            </label>
            <MediaPicker
              photo={edit.photo_url}
              video={
                data.media.find(
                  (m) => m.product_id === edit.id && m.state === "ready",
                )?.playback_url
              }
              file={file}
              disabled={uploading || busy}
              onSelect={setFile}
              onChecking={setCheckingMedia}
            />
            {(uploaded || data.media.some((m) => m.product_id === edit.id)) && (
              <VideoUploader
                key={uploaded?.id || edit.id}
                restaurantId={data.restaurant.id}
                uploaded={uploaded}
                media={data.media.filter((m) => m.product_id === edit.id)}
              />
            )}
            <label className="form-label">
              Posição no cardápio
              <input
                type="number"
                min={0}
                max={10000}
                value={edit.position}
                onChange={(e) =>
                  setEdit({ ...edit, position: Number(e.target.value) })
                }
              />
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={edit.published}
                onChange={(e) =>
                  setEdit({ ...edit, published: e.target.checked })
                }
              />{" "}
              Publicar no cardápio
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={edit.available}
                onChange={(e) =>
                  setEdit({ ...edit, available: e.target.checked })
                }
              />{" "}
              Disponível para pedidos
            </label>
            {canMarkTableOnly && (
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={edit.table_only === true}
                  onChange={(e) =>
                    setEdit({ ...edit, table_only: e.target.checked })
                  }
                />{" "}
                <span>
                  Só para pedidos na mesa{" "}
                  <small>
                    Aparece para quem abre o cardápio pelo QR code da mesa. Quem pede retirada ou entrega não vê.
                  </small>
                </span>
              </label>
            )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy || uploading || checkingMedia}>
              {uploading
                ? "Salvando e enviando mídia…"
                : busy
                  ? "Salvando…"
                  : "Salvar produto"}
            </Button>
            {data.products.some((p) => p.id === edit.id) && (
              <Button
                variant="ghost"
                disabled={busy || uploading || checkingMedia}
                onClick={async () => {
                  try {
                    await save({ action: "archive_product", id: edit.id });
                    setEdit(null);
                  } catch (err) {
                    setError((err as Error).message);
                  }
                }}
              >
                Arquivar produto
              </Button>
            )}
          </form>
        )}
      </Modal>
    </>
  );
}
function Categories({
  data,
  save,
  busy,
}: {
  data: Workspace;
  save: Save;
  busy: boolean;
}) {
  const [edit, setEdit] = useState<CategoryRow | null>(null);
  const [error, setError] = useState("");
  return (
    <>
      <div className="connected-toolbar">
        <p>Use a posição para definir a ordem no cardápio.</p>
        <Button
          onClick={() => {
            setError("");
            setEdit({
              id: crypto.randomUUID(),
              restaurant_id: data.restaurant.id,
              name: "",
              position: data.categories.length,
              visible: true,
            });
          }}
        >
          <Plus size={17} /> Nova categoria
        </Button>
      </div>
      <div className="admin-panel connected-panel">
        {data.categories.map((category) => (
          <div className="connected-category" key={category.id}>
            <div>
              <strong>{category.name}</strong>
              <small>
                Posição {category.position} ·{" "}
                {category.visible ? "Visível" : "Oculta"} ·{" "}
                {
                  data.products.filter((p) => p.category_id === category.id)
                    .length
                }{" "}
                produtos
              </small>
            </div>
            <Button
              variant="outline"
              onClick={() => {
                setError("");
                setEdit(category);
              }}
            >
              Editar
            </Button>
          </div>
        ))}
      </div>
      <Modal
        open={!!edit}
        onOpenChange={(open) => {
          if (!open && !busy) setEdit(null);
        }}
        title="Categoria"
        description="Categorias ocultas não aparecem no cardápio público."
      >
        {edit && (
          <>
            <form
              className="form-stack"
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await save({
                    action: "save_category",
                    id: edit.id,
                    name: edit.name,
                    visible: edit.visible,
                    position: edit.position,
                  });
                  setEdit(null);
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            >
              <label className="form-label">
                Nome
                <input
                  required
                  minLength={2}
                  maxLength={50}
                  value={edit.name}
                  onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                />
              </label>
              <label className="form-label">
                Posição
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={edit.position}
                  onChange={(e) =>
                    setEdit({ ...edit, position: Number(e.target.value) })
                  }
                />
              </label>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={edit.visible}
                  onChange={(e) =>
                    setEdit({ ...edit, visible: e.target.checked })
                  }
                />{" "}
                Visível no cardápio
              </label>
              <Button type="submit" disabled={busy}>
                Salvar categoria
              </Button>
            </form>
            {data.categories.some((c) => c.id === edit.id) &&
              data.categories.length > 1 && (
                <form
                  className="form-stack connected-danger"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const form = new FormData(e.currentTarget);
                    try {
                      await save({
                        action: "remove_category",
                        id: edit.id,
                        destination: form.get("destination"),
                      });
                      setEdit(null);
                    } catch (err) {
                      setError((err as Error).message);
                    }
                  }}
                >
                  <label className="form-label">
                    Mover produtos antes de excluir
                    <select name="destination" required>
                      {data.categories
                        .filter((c) => c.id !== edit.id)
                        .map((c) => (
                          <option value={c.id} key={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <Button type="submit" variant="outline" disabled={busy}>
                    Mover produtos e excluir categoria
                  </Button>
                </form>
              )}
            {error && (
              <p role="alert" className="form-error">
                {error}
              </p>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
function SettingsForm({
  data,
  save,
  busy,
}: {
  data: Workspace;
  save: Save;
  busy: boolean;
}) {
  const r = data.restaurant;
  const [error, setError] = useState("");
  return (
    <form
      className="admin-panel connected-panel form-stack connected-settings"
      onSubmit={async (e) => {
        e.preventDefault();
        const form = new FormData(e.currentTarget);
        const googleReviewUrl = String(
          form.get("google_review_url") || "",
        ).trim();
        if (!isGoogleReviewUrl(googleReviewUrl)) {
          setError(
            "Cole o link de avaliação do Perfil da Empresa no Google, ou deixe o campo vazio.",
          );
          return;
        }
        const opening_hours = Array.from({ length: 7 }, (_, day) => day)
          .filter((day) => form.has(`day-${day}`))
          .map((day) => ({
            day,
            open: String(form.get(`open-${day}`)),
            close: String(form.get(`close-${day}`)),
          }));
        if (opening_hours.some((h) => h.open >= h.close)) {
          setError(
            "O fechamento deve ser após a abertura. Para atravessar meia-noite, use horários em cada dia.",
          );
          return;
        }
        try {
          await save({
            action: "settings",
            name: form.get("name"),
            subtitle: form.get("subtitle"),
            phone: form.get("phone"),
            address: form.get("address"),
            privacy_email: form.get("privacy_email"),
            google_review_url: googleReviewUrl,
            retention_days: Number(form.get("retention_days")),
            tables: Number(form.get("tables")),
            accepting_orders: form.has("accepting_orders"),
            menu_start_view: form.get("menu_start_view") === "lista" ? "lista" : "reels",
            table_ask_contact: form.has("table_ask_contact"),
            ifood_fee_percent: Number(String(form.get("ifood_fee_percent") || "27").replace(",", ".")),
            pickup_enabled: form.has("pickup_enabled"),
            delivery_enabled: form.has("delivery_enabled"),
            auto_accept_orders: form.has("auto_accept_orders"),
            delivery_min_order_cents: Math.round(
              Number(form.get("delivery_min") || 0) * 100,
            ),
            opening_hours,
          });
          setError("");
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <h2>A identidade da sua casa</h2>
      {(["name", "subtitle", "phone", "address", "privacy_email"] as const).map(
        (field, index) => (
          <label key={field} className="form-label">
            {
              [
                "Nome do restaurante",
                "Subtítulo",
                "Telefone",
                "Endereço",
                "E-mail de privacidade",
              ][index]
            }
            <input
              name={field}
              defaultValue={r[field]}
              required={field === "name" || field === "privacy_email"}
              type={field === "privacy_email" ? "email" : "text"}
              maxLength={
                field === "address"
                  ? 250
                  : field === "phone"
                    ? 20
                    : field === "name"
                      ? 80
                      : 100
              }
            />
          </label>
        ),
      )}
      <label className="form-label">
        Link de avaliação no Google
        <input
          name="google_review_url"
          type="url"
          maxLength={500}
          defaultValue={r.google_review_url || ""}
          placeholder="https://g.page/r/…/review"
          aria-describedby="google-review-help"
        />
        <small id="google-review-help">
          Opcional. No Perfil da Empresa no Google, abra Ler avaliações →
          Receber mais avaliações e copie o link. O convite aparece para todos
          os clientes após a entrega.
        </small>
      </label>
      <div className="form-columns">
        <label className="form-label">
          Número de mesas
          <input
            name="tables"
            type="number"
            required
            min={1}
            max={100}
            defaultValue={Math.max(
              1,
              ...data.tables.filter((t) => t.active).map((t) => t.number),
            )}
          />
        </label>
        <label className="form-label">
          Prazo interno de revisão dos dados (dias)
          <input
            name="retention_days"
            type="number"
            min={1}
            max={730}
            required
            defaultValue={r.retention_days}
          />
          <small>
            Referência para a equipe. A exclusão automática ainda não está
            habilitada.
          </small>
        </label>
      </div>
      <h2>Horários de atendimento</h2>
      <p className="field-help">
        Fuso: {r.timezone}. Dias desmarcados permanecem fechados.
      </p>
      {Array.from({ length: 7 }, (_, day) => {
        const slot = r.opening_hours.find((h) => h.day === day);
        return (
          <div className="connected-hours" key={day}>
            <label className="checkbox-label">
              <input
                name={`day-${day}`}
                type="checkbox"
                defaultChecked={!!slot}
              />
              {
                [
                  "Domingo",
                  "Segunda",
                  "Terça",
                  "Quarta",
                  "Quinta",
                  "Sexta",
                  "Sábado",
                ][day]
              }
            </label>
            <input
              aria-label={`Abertura ${day}`}
              name={`open-${day}`}
              type="time"
              defaultValue={slot?.open || "18:00"}
              required
            />
            <span>às</span>
            <input
              aria-label={`Fechamento ${day}`}
              name={`close-${day}`}
              type="time"
              defaultValue={slot?.close || "23:00"}
              required
            />
          </div>
        );
      })}
      <label className="form-label">
        Como o cardápio abre para o cliente
        <select name="menu_start_view" defaultValue={r.menu_start_view ?? "reels"}>
          <option value="reels">Vídeos (reels): o cliente rola os pratos em vídeo</option>
          <option value="lista">Lista tradicional: mais fácil para quem não usa reels</option>
        </select>
      </label>
      <p className="field-help">
        O cliente sempre pode trocar entre vídeos e lista. Na lista, os pratos com
        vídeo aparecem numa faixa &quot;Veja em vídeo&quot; no topo.
      </p>
      <label className="checkbox-label">
        <input
          name="accepting_orders"
          type="checkbox"
          defaultChecked={r.accepting_orders}
        />{" "}
        Habilitar pedidos nos horários acima
      </label>
      <label className="checkbox-label">
        <input
          name="table_ask_contact"
          type="checkbox"
          defaultChecked={r.table_ask_contact ?? true}
        />{" "}
        Pedir nome e WhatsApp nos pedidos na mesa (o cliente preenche só se quiser)
      </label>
      <label className="checkbox-label">
        <input
          name="pickup_enabled"
          type="checkbox"
          defaultChecked={r.pickup_enabled}
        />{" "}
        Aceitar pedidos para retirada
      </label>
      <label className="checkbox-label">
        <input
          name="delivery_enabled"
          type="checkbox"
          defaultChecked={r.delivery_enabled}
        />{" "}
        Aceitar pedidos para entrega
      </label>
      <label className="checkbox-label">
        <input
          name="auto_accept_orders"
          type="checkbox"
          defaultChecked={r.auto_accept_orders ?? true}
        />{" "}
        Aceitar pedidos de retirada e entrega automaticamente
      </label>
      <p className="field-help">
        Ligado: o pedido entra direto em &quot;Recebido&quot; e a equipe só avança
        preparo, pronto e entrega. Desligado: cada pedido espera alguém aceitar.
      </p>
      <label className="form-label">
        Pedido mínimo para entrega (R$)
        <input
          name="delivery_min"
          type="number"
          min="0"
          step="0.01"
          defaultValue={r.delivery_min_order_cents / 100}
        />
      </label>
      <label className="form-label">
        Taxa que você paga no iFood (%)
        <input
          name="ifood_fee_percent"
          type="number"
          min="0"
          max="60"
          step="0.01"
          defaultValue={Number(r.ifood_fee_percent ?? 27)}
        />
      </label>
      <p className="field-help">
        Usada no relatório de resultados para calcular quanto você deixou de pagar ao iFood
        nos pedidos de retirada e entrega feitos pelo cardápio.
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <Button type="submit" disabled={busy}>
        {busy ? "Salvando…" : "Salvar configurações"}
      </Button>
    </form>
  );
}
function Metrics({ data }: { data: Workspace }) {
  return <VideoMetrics data={data} />;
}
function TableQR({ data }: { data: Workspace }) {
  const [table, setTable] = useState(
    data.tables.find((t) => t.active)?.number || 1,
  );
  const [qr, setQr] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const link = `${window.location.origin}/r/${data.restaurant.slug}?mesa=${table}`;
    let active = true;
    QRCode.toDataURL(link, {
      width: 600,
      margin: 3,
      color: { dark: "#251c1a", light: "#ffffff" },
    })
      .then((value) => {
        if (active) {
          setQr(value);
          setUrl(link);
        }
      })
      .catch(() => setError("Não foi possível gerar o QR."));
    return () => {
      active = false;
    };
  }, [data.restaurant.slug, table]);
  return (
    <section className="admin-panel connected-panel connected-qr">
      <h2>Um cardápio em cada mesa.</h2>
      <p>Imprima o QR e deixe o cliente escolher com calma.</p>
      <label className="form-label">
        Mesa
        <select
          value={table}
          onChange={(e) => setTable(Number(e.target.value))}
        >
          {data.tables
            .filter((t) => t.active)
            .map((t) => (
              <option key={t.id} value={t.number}>
                Mesa {t.number}
              </option>
            ))}
        </select>
      </label>
      {!data.tables.some((t) => t.active) ? (
        <p>Configure suas mesas primeiro.</p>
      ) : (
        <>
          {qr && <img src={qr} alt={`QR do cardápio para a mesa ${table}`} />}
          <code>{url}</code>
          <a
            className="button button-primary"
            href={qr}
            download={`mesa-${table}.png`}
          >
            Baixar QR da mesa {table}
          </a>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
