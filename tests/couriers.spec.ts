import { test, expect } from "./fixtures/authenticated-test";
import type { Page } from "@playwright/test";

// The management area needs a real authenticated session (see fixtures/authenticated-test.ts) and the
// id of a restaurant that session belongs to. The courier endpoints are mocked, so no courier data is
// created. Without these variables the scenarios are skipped, like the other private-admin specs.
const restaurantId = process.env.PLAYWRIGHT_ADMIN_RESTAURANT_ID;

test.describe("entregas na gestão", () => {
  test.use({ demoAdmin: true });
  test.skip(!restaurantId, "Configure PLAYWRIGHT_ADMIN_RESTAURANT_ID com um restaurante da sessão autenticada.");

  async function open(page: Page, tab: string) {
    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Entregas", exact: true }).click();
    await page.getByRole("tab", { name: new RegExp(tab) }).click();
  }

  // The real workspace is read; only the plan is forced.
  async function forcePlan(page: Page, plan: "essencial" | "profissional") {
    await page.route("**/api/restaurants/*/workspace", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, role: "owner", plan } });
    });
  }

  test("owner registers courier and sees pairing code", async ({ page }) => {
    const couriers: Record<string, unknown>[] = [];
    await forcePlan(page, "profissional");
    await page.route("**/api/restaurants/*/couriers", async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON();
        couriers.push({
          id: "20000000-0000-4000-8000-000000000001",
          name: body.name,
          phone: body.phone,
          fee_cents: body.fee_cents,
          active: body.active,
          created_at: new Date().toISOString(),
          last_seen_at: null,
        });
        return route.fulfill({ json: { id: "20000000-0000-4000-8000-000000000001" } });
      }
      return route.fulfill({ json: { couriers, devices: [] } });
    });
    await page.route("**/couriers/*/pairing-code", (route) =>
      route.fulfill({ json: { code: "482915", expires_at: new Date(Date.now() + 10 * 60000).toISOString() } }),
    );

    await open(page, "Entregadores");
    await expect(page.getByText("Nenhum entregador cadastrado")).toBeVisible();
    await page.getByRole("button", { name: "Novo entregador" }).click();
    await page.getByLabel("Nome", { exact: true }).fill("João Motoboy");
    await page.getByLabel("WhatsApp").fill("(15) 99999-9999");
    await page.getByLabel("Valor por entrega (R$)").fill("6,00");
    await page.getByRole("button", { name: "Salvar entregador" }).click();
    await expect(page.getByText("João Motoboy")).toBeVisible();
    expect(couriers[0]).toMatchObject({ fee_cents: 600, phone: "15999999999", active: true });

    await page.getByRole("button", { name: "Gerar código" }).click();
    await expect(page.getByText("482915")).toBeVisible();
    await expect(page.getByRole("img", { name: "QR do código 482915" })).toBeVisible();
    await expect(page.getByText(/Expira em \d+:\d{2}/)).toBeVisible();
  });

  test("acerto shows rule-based text and settles", async ({ page }) => {
    let settled = false;
    let settleBody: unknown = null;
    await forcePlan(page, "profissional");
    await page.route("**/api/restaurants/*/couriers/settlements**", async (route) => {
      if (route.request().method() === "POST") {
        settled = true;
        settleBody = route.request().postDataJSON();
        return route.fulfill({ json: { id: "30000000-0000-4000-8000-000000000001" } });
      }
      return route.fulfill({
        json: [
          {
            courier_id: "20000000-0000-4000-8000-000000000001",
            name: "João Motoboy",
            fee_per_delivery_cents: 600,
            deliveries: 8,
            failed_runs: 0,
            fees_cents: 4800,
            cash_received_cents: 23000,
            cash_to_return_cents: 18200,
            settled,
            settlement_id: settled ? "30000000-0000-4000-8000-000000000001" : null,
          },
        ],
      });
    });

    await open(page, "Acerto");
    await expect(page.getByText(/8 entregas × R\$\s6,00 = R\$\s48,00 · dinheiro recebido R\$\s230,00 · devolver R\$\s182,00/)).toBeVisible();
    await page.getByRole("button", { name: "Acertar João Motoboy" }).click();
    await expect(page.getByText("Acertado", { exact: true })).toBeVisible();
    expect(settleBody).toMatchObject({ courier_id: "20000000-0000-4000-8000-000000000001" });
    await expect(page.getByRole("button", { name: "Desfazer acerto de João Motoboy" })).toBeVisible();
  });

  test("essencial shows lock on ao vivo", async ({ page }) => {
    const live: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/couriers/live")) live.push(request.url());
    });
    await forcePlan(page, "essencial");

    await open(page, "Ao vivo");
    await expect(page.getByText("Disponível no Profissional", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Liberar no Profissional" })).toBeVisible();
    await page.waitForTimeout(500);
    expect(live).toHaveLength(0);
  });

  test("staff on essencial sees notice and makes no live requests", async ({ page }) => {
    test.setTimeout(60000);
    const live: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/couriers/live")) live.push(request.url());
    });
    await page.route("**/api/restaurants/*/workspace", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, role: "operations", plan: undefined } });
    });
    await page.route("**/couriers/live", (route) =>
      route.fulfill({ status: 403, json: { error: "Disponível no plano Profissional." } }),
    );
    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Entregas", exact: true }).click();
    await expect(page.getByText("Peça ao dono do restaurante para ativar")).toBeVisible();
    await expect(page.getByText("Carregando entregas…")).toHaveCount(0);
    const probes = live.length;
    expect(probes).toBeLessThanOrEqual(2); // staff cannot know the plan: a probe (two under StrictMode), then it stops
    await page.waitForTimeout(11000); // longer than the 10 s poll
    expect(live.length).toBe(probes);
  });
  const COURIER_A = "20000000-0000-4000-8000-00000000000a";
  const COURIER_B = "20000000-0000-4000-8000-00000000000b";
  const RUN_B = "40000000-0000-4000-8000-00000000000b";
  const courierRow = (id: string, name: string, phone: string, active = true) => ({
    id,
    name,
    phone,
    fee_cents: 600,
    active,
    created_at: "2026-12-17T10:00:00.000Z",
    last_seen_at: null,
  });
  const boardOrder = (n: number, over: Record<string, unknown> = {}) => ({
    id: `50000000-0000-4000-8000-0000000001${n}`,
    number: n,
    table_id: null,
    customer_name: `Cliente ${n}`,
    customer_phone: "15988887777",
    total_cents: 4500,
    status: "pronto",
    fulfillment: "entrega",
    delivery_fee_cents: 500,
    payment_method: "dinheiro",
    change_for_cents: null,
    origin: null,
    order_addresses: { zone_name: `Bairro ${n}`, street: "Rua A", number: String(n), complement: null, reference: null },
    first_order: false,
    created_at: new Date(Date.now() - 10 * 60000).toISOString(),
    estimate_minutes: 40,
    cancellation_reason: null,
    dining_tables: null,
    order_items: [],
    order_status_events: [],
    run_id: null,
    out_at: null,
    delivery_issue: null,
    run_status: null,
    courier_id: null,
    courier_name: null,
    ...over,
  });

  // The real workspace is read; only the plan and the orders are replaced.
  async function mockBoard(page: Page, orders: () => unknown[]) {
    await page.route("**/api/restaurants/*/workspace", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, role: "owner", plan: "profissional", orders: orders() } });
    });
    await page.route("**/api/restaurants/*/couriers/live", (route) =>
      route.fulfill({ json: { restaurant: { lat: null, lng: null }, couriers: [], trails: [] } }),
    );
  }

  test("dispatch two ready orders to one courier", async ({ page }) => {
    let runBody: { courier_id: string; order_ids: string[] } | null = null;
    const first = boardOrder(101);
    const second = boardOrder(102);
    const rows = () => {
      const assigned = (o: ReturnType<typeof boardOrder>) =>
        runBody?.order_ids.includes(o.id)
          ? { ...o, run_id: "40000000-0000-4000-8000-000000000001", run_status: "atribuida", courier_id: COURIER_A, courier_name: "Rui Silva" }
          : o;
      return [
        assigned(first),
        assigned(second),
        boardOrder(103, { status: "saiu_para_entrega", run_id: RUN_B, run_status: "em_rota", courier_id: COURIER_B, courier_name: "Ana Souza", out_at: new Date().toISOString() }),
      ];
    };
    await mockBoard(page, rows);
    await page.route("**/api/restaurants/*/couriers", (route) =>
      route.fulfill({
        json: {
          couriers: [
            courierRow(COURIER_A, "Rui Silva", "15999990000"),
            courierRow(COURIER_B, "Ana Souza", "15999991111"),
            courierRow("20000000-0000-4000-8000-00000000000c", "Inativo", "15999992222", false),
          ],
          devices: [],
        },
      }),
    );
    await page.route("**/api/restaurants/*/runs", async (route) => {
      runBody = route.request().postDataJSON();
      return route.fulfill({ json: { id: "40000000-0000-4000-8000-000000000001" } });
    });

    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Pedidos", exact: true }).click();
    const card = page.locator("article.order-card", { hasText: "#101" });
    await expect(card.getByRole("button", { name: "Despachar" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Saiu para entrega" })).toBeVisible();
    await card.getByRole("button", { name: "Despachar" }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: /Ana Souza/ })).toBeDisabled();
    await expect(dialog.getByText("em rota")).toBeVisible();
    await expect(dialog.getByText("Inativo")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Confirmar despacho" })).toBeDisabled();
    await dialog.getByRole("radio", { name: /Rui Silva/ }).check();
    await dialog.getByRole("checkbox", { name: /#102/ }).check();
    await dialog.getByRole("button", { name: "Confirmar despacho" }).click();

    expect(runBody).toEqual({ courier_id: COURIER_A, order_ids: [first.id, second.id] });
    const link = dialog.getByRole("link", { name: "Avisar no WhatsApp" });
    await expect(link).toHaveAttribute("href", /^https:\/\/wa\.me\/5515999990000\?text=/);
    await dialog.getByRole("button", { name: "Concluir" }).click();
    await expect(page.locator("article.order-card", { hasText: "#101" }).getByText("🛵 Rui Silva")).toBeVisible();
    await expect(page.locator("article.order-card", { hasText: "#102" }).getByRole("button", { name: "Desfazer" })).toBeVisible();
  });

  test("dispatch shows the server message when the courier became busy", async ({ page }) => {
    await mockBoard(page, () => [boardOrder(101)]);
    await page.route("**/api/restaurants/*/couriers", (route) =>
      route.fulfill({ json: { couriers: [courierRow(COURIER_A, "Rui Silva", "15999990000")], devices: [] } }),
    );
    await page.route("**/api/restaurants/*/runs", (route) =>
      route.fulfill({ status: 409, json: { error: "Este entregador já está em uma saída." } }),
    );
    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Pedidos", exact: true }).click();
    await page.getByRole("button", { name: "Despachar" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Nenhum outro pedido pronto para entrega.")).toBeVisible();
    await dialog.getByRole("radio", { name: /Rui Silva/ }).check();
    await dialog.getByRole("button", { name: "Confirmar despacho" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Este entregador já está em uma saída.");
  });

  test("no active courier means no Despachar", async ({ page }) => {
    await mockBoard(page, () => [boardOrder(101)]);
    await page.route("**/api/restaurants/*/couriers", (route) => route.fulfill({ json: { couriers: [], devices: [] } }));
    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Pedidos", exact: true }).click();
    const card = page.locator("article.order-card", { hasText: "#101" });
    await expect(card.getByRole("button", { name: "Saiu para entrega" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Cancelar pedido" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Despachar" })).toHaveCount(0);
  });

  test("issue offers retry, return, cancel", async ({ page }) => {
    const patches: Record<string, unknown>[] = [];
    let retried = 0;
    const issue = boardOrder(201, {
      status: "saiu_para_entrega",
      run_id: RUN_B,
      run_status: "em_rota",
      courier_id: COURIER_B,
      courier_name: "Ana Souza",
      out_at: new Date().toISOString(),
      delivery_issue: "Cliente ausente",
    });
    await mockBoard(page, () => [issue]);
    await page.route("**/api/restaurants/*/couriers", (route) =>
      route.fulfill({ json: { couriers: [courierRow(COURIER_B, "Ana Souza", "15999991111")], devices: [] } }),
    );
    await page.route(`**/api/restaurants/*/orders/${issue.id}/delivery-issue`, (route) => {
      retried++;
      return route.fulfill({ json: { ok: true } });
    });
    await page.route(`**/api/restaurants/*/orders/${issue.id}`, (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      patches.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: issue.id } });
    });

    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Pedidos", exact: true }).click();
    const card = page.locator("article.order-card", { hasText: "#201" });
    await expect(card.getByText("Cliente ausente")).toBeVisible();
    await expect(card.getByText("🛵 Ana Souza")).toBeVisible();

    await card.getByRole("button", { name: "Tentar de novo" }).click();
    await expect.poll(() => retried).toBe(1);

    await card.getByRole("button", { name: "Voltar para a loja" }).click();
    await expect(card.getByText("Voltar o pedido #201 para a loja? Ele sai da rota do entregador.")).toBeVisible();
    await card.getByRole("button", { name: "Sim, voltar para a loja" }).click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toMatchObject({ status: "pronto", expected_status: "saiu_para_entrega", reason: "Cliente ausente" });

    await card.getByRole("button", { name: "Cancelar", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Motivo do cancelamento").fill("Cliente não atende");
    await dialog.getByRole("button", { name: "Confirmar atualização" }).click();
    await expect.poll(() => patches.length).toBe(2);
    expect(patches[1]).toMatchObject({ status: "cancelado", expected_status: "saiu_para_entrega", reason: "Cliente não atende" });
  });

  test("ready order can be cancelled", async ({ page }) => {
    const patches: Record<string, unknown>[] = [];
    const ready = boardOrder(301);
    await mockBoard(page, () => [ready]);
    await page.route("**/api/restaurants/*/couriers", (route) => route.fulfill({ json: { couriers: [], devices: [] } }));
    await page.route(`**/api/restaurants/*/orders/${ready.id}`, (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      patches.push(route.request().postDataJSON());
      return route.fulfill({ json: { id: ready.id } });
    });
    await page.goto(`/gestao/${restaurantId}`);
    await page.getByRole("button", { name: "Pedidos", exact: true }).click();
    await page.getByRole("button", { name: "Cancelar pedido" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Motivo do cancelamento").fill("Cliente desistiu");
    await dialog.getByRole("button", { name: "Confirmar atualização" }).click();
    await expect.poll(() => patches.length).toBe(1);
    expect(patches[0]).toMatchObject({ status: "cancelado", expected_status: "pronto", reason: "Cliente desistiu" });
  });
});

// The customer tracking page is public, but the server reads the catalog of a real restaurant, so the page
// only renders against a configured Supabase. The order GET is mocked with the real response shape.
const trackingSlug = process.env.PLAYWRIGHT_TRACKING_SLUG;

test.describe("acompanhamento do cliente", () => {
  test.skip(!trackingSlug, "Configure PLAYWRIGHT_TRACKING_SLUG com o slug de um restaurante existente (catálogo lido no servidor).");
  test.use({ viewport: { width: 390, height: 844 } });

  const orderId = "40000000-0000-4000-8000-000000000001";
  const created = new Date(Date.now() - 10 * 60000).toISOString();
  function order(status: string, courier: unknown) {
    return {
      id: orderId,
      number: 77,
      table_id: null,
      status,
      fulfillment: "entrega",
      delivery_fee_cents: 500,
      payment_method: "pix",
      change_for_cents: null,
      coupon_code: null,
      discount_cents: 0,
      total_cents: 4500,
      created_at: created,
      estimate_minutes: 40,
      cancellation_reason: null,
      dining_tables: null,
      order_addresses: { zone_name: "Centro", street: "Rua A", number: "10", complement: "", reference: "" },
      order_items: [],
      order_status_events: [],
      courier,
      google_review_url: "",
      feedback_enabled: true,
    };
  }

  test("customer sees courier while out and not after delivery", async ({ page }) => {
    let phase: "no-position" | "out" | "delivered" = "no-position";
    await page.route(`**/api/restaurants/*/orders/${orderId}`, (route) => {
      const courier = {
        first_name: "João",
        lat: -23.5,
        lng: -47.4,
        last_seen_at: new Date(Date.now() - 10000).toISOString(),
        restaurant: { lat: -23.51, lng: -47.41 },
      };
      if (phase === "no-position") return route.fulfill({ json: order("saiu_para_entrega", null) });
      if (phase === "out") return route.fulfill({ json: order("saiu_para_entrega", courier) });
      return route.fulfill({ json: order("entregue", null) });
    });
    await page.goto(`/r/${trackingSlug}/pedido/${orderId}`);
    await expect(page.getByText(/^Chega até \d{2}:\d{2}$/)).toBeVisible();
    await expect(page.getByText("está a caminho")).toHaveCount(0);

    phase = "out";
    await expect(page.getByText("João está a caminho")).toBeVisible({ timeout: 15000 });
    await expect(page.getByText(/Atualizado há \d+ s · Chega até \d{2}:\d{2}/)).toBeVisible();
    await expect(page.getByRole("img", { name: "João" }).or(page.getByText("Mapa indisponível"))).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    phase = "delivered";
    await expect(page.getByText("João está a caminho")).toHaveCount(0, { timeout: 15000 });
    await expect(page.getByText(/Chega até/)).toHaveCount(0);
  });
});
