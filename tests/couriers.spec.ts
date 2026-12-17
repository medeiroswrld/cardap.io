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
});
