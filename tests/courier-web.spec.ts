import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";

// /e and /entregador are public and the courier API is fully mocked (shapes mirror courier_me in
// supabase/migrations/023_couriers.sql), so this runs without Supabase.
const RUN_ID = "30000000-0000-4000-8000-000000000001";
const ORDER_ID = "40000000-0000-4000-8000-000000000001";
const TOKEN = "A".repeat(43);

const order = {
  id: ORDER_ID,
  number: 42,
  status: "pronto",
  customer_name: "Maria",
  customer_phone: "15999998888",
  street: "Rua das Flores",
  address_number: "120",
  complement: null,
  reference: "Portão azul",
  zone_name: "Centro",
  payment_method: "dinheiro",
  total_cents: 5400,
  change_for_cents: 10000,
  pix_paid: false,
  delivery_issue: null,
};

type Phase = "none" | "atribuida" | "em_rota";

async function mockApi(page: Page, opts: { tracking?: boolean; name?: string } = {}) {
  const state = { phase: "atribuida" as Phase, locations: 0, finishBodies: [] as unknown[], me401: false };
  await page.route("**/api/courier/pair", async (route) => {
    const body = route.request().postDataJSON();
    expect(body).toEqual({ code: "123456", platform: "web" });
    await route.fulfill({
      json: {
        token: TOKEN,
        restaurant: { id: "10000000-0000-4000-8000-000000000001", name: opts.name ?? "Burger Teste" },
        courier: { name: "Joao" },
      },
    });
  });
  await page.route("**/api/courier/me", async (route) => {
    if (state.me401) return route.fulfill({ status: 401, json: { error: "Este celular foi desconectado." } });
    expect(route.request().headers().authorization).toBe(`Bearer ${TOKEN}`);
    await route.fulfill({
      json: {
        restaurant: { id: "10000000-0000-4000-8000-000000000001", name: opts.name ?? "Burger Teste" },
        courier: { name: "Joao" },
        tracking: opts.tracking ?? true,
        run:
          state.phase === "none"
            ? null
            : { id: RUN_ID, status: state.phase, orders: [{ ...order, status: state.phase === "em_rota" ? "saiu_para_entrega" : "pronto" }] },
      },
    });
  });
  await page.route("**/api/courier/runs/*/start", async (route) => {
    state.phase = "em_rota";
    await route.fulfill({ json: { id: RUN_ID, status: "em_rota" } });
  });
  await page.route("**/api/courier/orders/*/finish", async (route) => {
    state.finishBodies.push(route.request().postDataJSON());
    state.phase = "none";
    await route.fulfill({ json: { id: ORDER_ID, status: "entregue" } });
  });
  await page.route("**/api/courier/locations", async (route) => {
    const body = route.request().postDataJSON();
    expect(body.run_id).toBe(RUN_ID);
    expect(body.points.length).toBeGreaterThan(0);
    expect(body.points.length).toBeLessThanOrEqual(50);
    expect(body.points[0]).toEqual(
      expect.objectContaining({ lat: expect.any(Number), lng: expect.any(Number), recorded_at: expect.any(String) }),
    );
    state.locations += 1;
    await route.fulfill({ json: { accepted: body.points.length } });
  });
  return state;
}

test.use({ viewport: { width: 390, height: 844 }, permissions: ["geolocation"], geolocation: { latitude: -23.5, longitude: -47.45 } });

test.describe("link do entregador /e", () => {
  test("pair, start with mocked geolocation, push points, finish", async ({ page, context }) => {
    const state = await mockApi(page);
    await page.goto("/e");
    const code = page.getByLabel("Código de 6 dígitos");
    await expect(code).toHaveAttribute("inputmode", "numeric");
    await expect(code).toHaveAttribute("autocomplete", "one-time-code");
    await code.fill("123456");
    await page.getByRole("button", { name: "Conectar" }).click();

    await expect(page.getByRole("heading", { name: "Burger Teste" })).toBeVisible();
    await expect(page.getByText("#42")).toBeVisible();
    await expect(page.getByRole("link", { name: "Abrir no Maps" })).toHaveAttribute(
      "href",
      "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent("Rua das Flores, 120 - Centro"),
    );
    await expect(page.getByRole("link", { name: "Waze" })).toHaveAttribute(
      "href",
      "https://waze.com/ul?q=" + encodeURIComponent("Rua das Flores, 120 - Centro"),
    );
    await expect(page.getByRole("link", { name: "Ligar" })).toHaveAttribute("href", "tel:+5515999998888");
    await expect(page.getByRole("link", { name: "WhatsApp" })).toHaveAttribute("href", /^https:\/\/wa\.me\/5515999998888/);
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem("fomeplay:courier:v1"))) ?? "[]")).toEqual([
      { restaurantId: "10000000-0000-4000-8000-000000000001", name: "Burger Teste", token: TOKEN },
    ]);

    await page.getByRole("button", { name: "Saí" }).click();
    await expect(page.getByText("Mantenha esta tela aberta para o restaurante acompanhar a entrega.")).toBeVisible();
    await expect.poll(() => state.locations, { timeout: 15000 }).toBeGreaterThanOrEqual(1);

    await page.getByRole("button", { name: "Entreguei" }).click();
    await page.getByRole("button", { name: "Confirmar entrega" }).click();
    await expect(page.getByText("Nenhuma entrega no momento")).toBeVisible();
    expect(state.finishBodies).toEqual([{ result: "entregue" }]);

    // The run is over: no more points even when the phone keeps moving.
    await page.waitForTimeout(500);
    const after = state.locations;
    await context.setGeolocation({ latitude: -23.52, longitude: -47.47 });
    await page.waitForTimeout(4000);
    expect(state.locations).toBe(after);
  });

  test("problem needs a reason and is sent", async ({ page }) => {
    const state = await mockApi(page, { tracking: false });
    await page.goto("/e");
    await page.getByLabel("Código de 6 dígitos").fill("123456");
    await page.getByRole("button", { name: "Conectar" }).click();
    await page.getByRole("button", { name: "Saí" }).click();
    // Essencial: no location, no keep-open notice.
    await expect(page.getByRole("button", { name: "Tive um problema" })).toBeVisible();
    await expect(page.getByText("Mantenha esta tela aberta")).toHaveCount(0);
    await page.getByRole("button", { name: "Tive um problema" }).click();
    await page.getByLabel("O que aconteceu?").fill("Cliente não atende");
    await page.getByRole("button", { name: "Enviar problema" }).click();
    await expect.poll(() => state.finishBodies.length).toBe(1);
    expect(state.finishBodies[0]).toEqual({ result: "problema", reason: "Cliente não atende" });
    expect(state.locations).toBe(0);
  });

  test("revoked token returns to the pair screen with a message", async ({ page }) => {
    const state = await mockApi(page);
    await page.goto("/e");
    await page.getByLabel("Código de 6 dígitos").fill("123456");
    await page.getByRole("button", { name: "Conectar" }).click();
    await expect(page.getByRole("heading", { name: "Burger Teste" })).toBeVisible();
    state.me401 = true;
    await page.reload();
    await expect(page.getByText(/Este celular foi desconectado de Burger Teste/)).toBeVisible();
    await expect(page.getByLabel("Código de 6 dígitos")).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("fomeplay:courier:v1"))).toBe("[]");
  });
});

test("download page explains the app and links to /e", async ({ page }) => {
  await page.goto("/entregador");
  await expect(page.getByRole("heading", { name: "App do entregador" })).toBeVisible();
  await expect(page.getByRole("link", { name: /iPhone/ })).toHaveAttribute("href", "/e");
  await expect(page.getByText("30 dias")).toBeVisible();
  // The APK does not exist yet (Task 12): no dead download link.
  await expect(page.locator('a[href="/downloads/fomeplay-entregador.apk"]')).toHaveCount(0);
});
