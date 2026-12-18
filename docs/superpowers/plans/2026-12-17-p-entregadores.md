# P — Entregadores · Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Couriers for delivery orders: owner registers motoboys, staff dispatch ready orders in runs, the courier works from an Android app (background location) or a web link, management sees them on a live map with late/no-signal alerts, the customer sees the courier while their order is on the way, and the owner settles each courier's day into the Financeiro.

**Architecture:** Migration 023 adds courier tables, run/settlement state, restaurant rules and a shared transition function (`apply_order_transition`) used by both `advance_order` (staff) and new courier RPCs. Courier endpoints authenticate with a bearer device token (hash stored, no Supabase Auth). Pure rules in `src/lib/courier.ts`. Management gets a new sidebar section "Entregas"; the order board gets "Despachar". The Android app is a separate Expo project in `entregador-app/` that calls the same courier API.

**Tech Stack:** Supabase Postgres (PL/pgSQL), PGlite tests, Next.js 16 route handlers, React 19, Zod 4, Leaflet 1.9 (new dependency), Expo SDK (latest stable) with `expo-location` + `expo-task-manager`, EAS Build.

**Spec:** `docs/superpowers/specs/2026-12-17-p-entregadores-design.md` (binding for copy, limits, privacy and behaviour).

## Global Constraints

- Work in `/Users/joao/Claude/mvp-web-melhorias`, new branch `melhorias/p-entregadores` from `melhorias/piloto`. Never print or commit `.env*`. Do not commit the unrelated `package-lock.json` change already in the tree unless a task's own dependency install changes it. No push. Never touch the hosted Supabase. Dev server on port 3102. Read the relevant guide in `node_modules/next/dist/docs/` before writing Next code (`AGENTS.md`).
- Every new table: `enable row level security`, `revoke all ... from anon, authenticated`, then targeted grants (convention since 019). Every new function: `revoke all ... from public, anon` and explicit grants; courier RPCs are granted to `service_role` only.
- Money in integer cents. Courier fee 0–100000 cents. Name 2–60 chars. `delivery_issue` ≤ 200 chars. Pairing code: 6 digits, valid 10 min, single use, unique among unexpired unused codes; max 10 pairing attempts per IP hash per 10 min.
- Location points: max 50 per call; discard points with `recorded_at` in the future (> now + 1 min) or older than 2 h, or outside a run `em_rota` of that device; push throttle: reject a call < 3 s after the previous accepted call from the same device. Retention 30 days.
- Lateness = `now > created_at + estimate_minutes` (orders.estimate_minutes); never `out_at + zone time`. "Sem sinal" = run `em_rota` and `last_seen_at` older than 3 min. Customer "chega até" = `created_at + estimate_minutes`.
- Settlement day = calendar date of `delivered_at` (or of the cancellation event for failed runs) in `restaurants.timezone`. No overnight cutoff.
- Settlement rules (restaurant columns, owner-edited): `courier_fee_from_cash` default false; `courier_paid_failed_runs` default true. A failed run = order cancelled after `out_at` while in a run. "Voltar para a loja" never counts. Settlement stores the rules used.
- Plans: new feature `courier_tracking` = `profissional` (map, alerts, customer tracking, Acerto, location collection). Essencial keeps couriers, dispatch, app/link without location.
- Privacy: location only between "Saí" and run end, never exposed to the customer outside `saiu_para_entrega` + run `em_rota`, never the trail. Customer sees courier first name only.
- Copy in Brazilian Portuguese, design tokens of spec K (`--brand`, `--surface`, …), controls ≥ 44 px.
- New error codes must be added to the closed list in `src/lib/observability/core.ts` (status mapping) and, where user-facing, to `apiErrorMessages` in `src/lib/client-api.ts`: `COURIER_TOKEN_INVALID` 401, `PAIRING_CODE_INVALID` 400, `RUN_NOT_ACTIVE` 409, `ORDER_NOT_DISPATCHABLE` 409, `COURIER_BUSY` 409, `ALREADY_SETTLED` 409, `LOCATION_THROTTLED` 429, `TRACKING_NOT_IN_PLAN` 403.

## Review Focus

1. **Courier token from another restaurant or revoked** — every courier RPC must reject it; a device paired with restaurant A never sees B's orders. (Task 3 test `courier token isolation`.)
2. **Phone offline for 20 min, then floods queued points** — points older than 2 h dropped, others accepted in batches of 50; `last_*` uses the newest point, not the last in the batch. (Task 3 test `push keeps newest point`.)
3. **Staff use the old manual buttons on an assigned order** — "Saiu" starts the whole run and sets `out_at`; "Entregue" sets `delivered_at` and counts for the courier; the run closes when all its orders end. (Task 1 test `manual transitions keep run consistent`.)
4. **Customer polls after delivery or for someone else's order** — `courier` is null unless the order is theirs, `saiu_para_entrega` and its run is `em_rota`. (Task 6 test `tracking hides courier after delivery`.)
5. **Settlement with cash smaller than fees under `fee_from_cash`** — negative "devolver" shown as "pagar ao motoboy", no finance entry when fees = 0, second settle of the same day rejected. (Task 4 test `settlement four rule combinations`.)

---

### Task 1: Migration 023 — schema and shared transitions

**Files:** Create `supabase/migrations/023_couriers.sql`, `scripts/test-couriers-db.mjs`. Modify `scripts/lib/test-db.mjs` (append `"022_table_optional_contact.sql"` — missing today — and `"023_couriers.sql"`), `package.json` (`test:database`: append ` && node scripts/test-couriers-db.mjs`).

**Interfaces — Produces:**
- Tables `couriers`, `courier_devices`, `courier_pairing_codes`, `courier_pair_attempts(ip_hash text, window_start timestamptz, hits int, primary key (ip_hash, window_start))`, `delivery_runs`, `courier_locations`, `courier_settlements` with the columns in spec §1.
- `orders`: `run_id uuid`, `courier_fee_cents int`, `out_at timestamptz`, `delivered_at timestamptz`, `delivery_issue text check (length ≤ 200)`; FK `(restaurant_id, run_id) → delivery_runs(restaurant_id, id)`.
- `restaurants`: `courier_fee_from_cash boolean not null default false`, `courier_paid_failed_runs boolean not null default true`, `location_lat double precision`, `location_lng double precision` (both null or both set, lat −90..90, lng −180..180).
- `order_status_events.actor_courier_id uuid null references couriers(id) on delete set null`.
- `finance_entries.category` check gains `'entregadores'`.
- `apply_order_transition(p_restaurant uuid, p_order uuid, p_expected text, p_status text, p_reason text, p_estimate int, p_actor uuid, p_courier uuid) returns jsonb` — internal (no grants to API roles); contains today's transition list from 014 plus `pronto → cancelado` (reason ≥ 3) and `saiu_para_entrega → pronto` (reason ≥ 3, "voltou para a loja"); writes `order_status_events` with `actor_id`/`actor_courier_id`; maintains run fields (below).
- `advance_order(...)` keeps its exact signature and grants; body = `is_member` check then `apply_order_transition(..., auth.uid(), null)`.

Run bookkeeping inside `apply_order_transition`:
- `→ saiu_para_entrega` on an order with `run_id`: if run is `atribuida`, set run `em_rota`, `started_at = now()`, and move every other `pronto` order of that run to `saiu_para_entrega` too (each with its own event); set `out_at = now()` on each.
- `→ entregue`: `delivered_at = now()`.
- `→ pronto` from `saiu_para_entrega`: clear `run_id`, `courier_fee_cents`, `out_at`, `delivery_issue`.
- `→ cancelado` from `pronto` with `run_id`: clear `run_id`, `courier_fee_cents`.
- After any change on a run order: if no order of the run is in (`pronto`,`saiu_para_entrega`), set run `concluida` (or `cancelada` if it never started) with `finished_at = now()` and clear the courier's `last_lat/last_lng/last_accuracy_m/last_seen_at`.

- [ ] **Step 1: Write failing DB tests** in `scripts/test-couriers-db.mjs` (pattern of `scripts/test-finance-db.mjs`: `createTestDatabase()`, set `request.jwt.claim.sub`, seed restaurant/owner/staff/zone/orders):
  - `advance_order keeps 014 behaviour` — every transition allowed in 014 still allowed; `pronto → entregue` on `entrega` still `INVALID_TRANSITION`.
  - `new transitions` — `pronto → cancelado` needs reason ≥ 3; `saiu_para_entrega → pronto` needs reason and clears `run_id`, `courier_fee_cents`, `out_at`.
  - `manual transitions keep run consistent` — run with orders A, B (`pronto`, `atribuida`); staff `advance_order(A, 'pronto', 'saiu_para_entrega')` ⇒ run `em_rota`, A and B `saiu_para_entrega`, both `out_at` set; deliver A, cancel B ⇒ run `concluida`, courier `last_seen_at` null.
  - `status events record actor` — staff change has `actor_id` = user and `actor_courier_id` null.
  - `finance accepts entregadores category`.
  - `anon cannot read couriers, devices, runs, locations, settlements`; staff (non-owner member) can read `couriers` and `delivery_runs` but not `courier_settlements`.
- [ ] **Step 2:** `node scripts/test-couriers-db.mjs` → FAIL (migration missing).
- [ ] **Step 3:** Write `023_couriers.sql` per the interfaces above. RLS read policies: `couriers`, `delivery_runs`, `courier_locations` → `is_member(restaurant_id)`; `courier_devices` (column grant excluding `token_hash`), `courier_settlements` → `is_member(restaurant_id, true)`; `courier_pairing_codes`, `courier_pair_attempts` → no policy (service role only). Unique partial index `delivery_runs_one_open on (restaurant_id, courier_id) where status in ('atribuida','em_rota')`. Index `courier_locations(run_id, recorded_at)`.
- [ ] **Step 4:** `node scripts/test-couriers-db.mjs` and `npm run test:database` → PASS (all earlier DB suites still green).
- [ ] **Step 5:** Commit `feat(db): couriers, runs and shared order transitions (023)`.

### Task 2: Owner and staff RPCs

**Files:** Modify `supabase/migrations/023_couriers.sql`, `scripts/test-couriers-db.mjs`.

**Interfaces — Produces** (all `security definer`, granted to `authenticated`, raise `FORBIDDEN` / `INVALID_INPUT` / codes from Global Constraints):
- `save_courier(p_restaurant uuid, p_id uuid, p_name text, p_phone text, p_fee integer, p_active boolean) returns uuid` — owner.
- `remove_courier(p_restaurant uuid, p_id uuid) returns void` — owner; `COURIER_BUSY` if an open run exists; otherwise sets `name = 'Entregador removido'`, `phone = null`, `active = false`, clears `last_*`, revokes all devices.
- `create_pairing_code(p_restaurant uuid, p_courier uuid) returns jsonb {code text, expires_at timestamptz}` — owner; 6 random digits, retry until unique among unexpired unused codes.
- `revoke_courier_device(p_restaurant uuid, p_device uuid) returns void` — owner; sets `revoked_at`.
- `assign_run(p_restaurant uuid, p_courier uuid, p_orders uuid[]) returns uuid` — member; courier active and same restaurant; every order `fulfillment='entrega'`, `status='pronto'`, `run_id is null` else `ORDER_NOT_DISPATCHABLE`; courier without open run else `COURIER_BUSY`; copies `couriers.fee_cents` into each `courier_fee_cents`.
- `unassign_run(p_restaurant uuid, p_run uuid) returns void` — member; only `atribuida`; clears orders, run `cancelada`.
- `retry_delivery_issue(p_restaurant uuid, p_order uuid) returns void` — member; clears `delivery_issue` ("Tentar de novo"). ("Voltar para a loja" and "Cancelar" use `advance_order`.)
- `save_courier_rules(p_restaurant uuid, p_fee_from_cash boolean, p_paid_failed boolean) returns void` — owner.
- `save_restaurant_location(p_restaurant uuid, p_lat double precision, p_lng double precision) returns void` — owner; null/null clears.

- [ ] **Step 1: Failing tests:** `save and remove courier` (removal anonymises, keeps orders' history); `pairing code is 6 digits, unique, expires in 10 min`; `assign_run rejects mesa, not-pronto, already assigned, inactive courier, courier with open run`; `assign_run copies fee and later fee change does not alter it`; `unassign only before start`; `staff can assign but cannot save_courier`; `rules and location saved by owner only`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the functions.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(db): courier management and dispatch functions`.

### Task 3: Courier RPCs (device token)

**Files:** Modify `supabase/migrations/023_couriers.sql`, `scripts/test-couriers-db.mjs`.

**Interfaces — Produces** (granted to `service_role` only; `p_token_hash` = SHA-256 hex of the bearer token; unknown/revoked/other-restaurant device ⇒ `COURIER_TOKEN_INVALID`; each successful call updates `courier_devices.last_used_at`):
- `courier_pair(p_code text, p_token_hash text, p_ip_hash text, p_platform text) returns jsonb {device_id, restaurant: {id, name, logo_url}, courier: {id, name}}` — counts the attempt in `courier_pair_attempts` first (10 per 10 min ⇒ `RATE_LIMITED`); invalid/expired/used ⇒ `PAIRING_CODE_INVALID`; marks the code used; inserts the device.
- `courier_me(p_token_hash text) returns jsonb {restaurant: {id,name}, courier: {name}, tracking boolean, run: null | {id, status, orders: [{id, number, status, customer_name, customer_phone, street, address_number, complement, reference, zone_name, payment_method, total_cents, change_for_cents, pix_paid boolean, delivery_issue}]}}` — `tracking = restaurant_plan(id) = 'profissional'`; `pix_paid` true when the order has an `aguardando_pagamento` event (paid in advance).
- `courier_start_run(p_token_hash text, p_run uuid) returns jsonb` — run of this courier and `atribuida` else `RUN_NOT_ACTIVE`; calls `apply_order_transition(..., 'pronto', 'saiu_para_entrega', null, null, null, courier_id)` on the first order (bookkeeping moves the rest).
- `courier_finish_order(p_token_hash text, p_order uuid, p_result text, p_reason text) returns jsonb` — order in this courier's `em_rota` run and `saiu_para_entrega`; `p_result = 'entregue'` ⇒ transition with `actor_courier_id`; `'problema'` ⇒ `delivery_issue = trim(p_reason)` (3–200) without status change.
- `courier_push_locations(p_token_hash text, p_run uuid, p_points jsonb) returns jsonb {accepted int}` — `TRACKING_NOT_IN_PLAN` unless plan profissional; throttle (`LOCATION_THROTTLED`) and filters from Global Constraints; inserts accepted points; sets `couriers.last_*` from the point with max `recorded_at` if newer than current `last_seen_at`.

- Billing block: `courier_start_run`, `courier_finish_order` and `courier_push_locations` apply the same blocked-restaurant check that `place_guest_order` uses since 021 (reuse its helper/condition and its error code).

- [ ] **Step 1: Failing tests:** `blocked restaurant rejects courier actions`; `pair consumes code once`; `pair rate limit after 10 attempts per ip`; `courier token isolation` (device of A ⇒ `COURIER_TOKEN_INVALID` on B's run/order; revoked device rejected); `courier_me shows only own open run and tracking flag by plan`; `start moves all run orders out and records actor_courier_id`; `finish entregue closes run when last order ends`; `problema keeps status and stores reason`; `push keeps newest point` (batch out of order); `push drops old, future and off-run points`; `push throttled under 3 s`; `push rejected on essencial`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(db): courier device functions`.

### Task 4: Live view, settlement and purge (DB)

**Files:** Modify `supabase/migrations/023_couriers.sql`, `scripts/test-couriers-db.mjs`.

**Interfaces — Produces:**
- `couriers_live(p_restaurant uuid) returns jsonb {restaurant: {lat,lng}, couriers: [{id,name,last_lat,last_lng,last_seen_at,run: null|{id,status,started_at,orders:[{id,number,status,zone_name,created_at,estimate_minutes,out_at,delivery_issue}]}}], trails: [{run_id, points: [[lat,lng],…]}]}` — member + plan `profissional` (`PLAN_REQUIRED`); trails = points of open runs from the last 24 h, max 500 per run (evenly sampled).
- `courier_day_summary(p_restaurant uuid, p_day date) returns jsonb [{courier_id, name, fee_per_delivery_cents, deliveries, failed_runs, fees_cents, cash_received_cents, cash_to_return_cents, settled boolean, settlement_id}]` — owner + profissional. `cash_received_cents` = sum of `total_cents` of delivered orders with `payment_method='dinheiro'`. `fees_cents` = sum `courier_fee_cents` of delivered orders + (if `courier_paid_failed_runs`) of failed runs. `cash_to_return_cents` = `cash_received_cents − (courier_fee_from_cash ? fees_cents : 0)` (may be negative). Settled days return the stored values.
- `settle_courier_day(p_restaurant uuid, p_courier uuid, p_day date) returns uuid` — owner + profissional; `ALREADY_SETTLED` if a row exists; inserts `courier_settlements` with the rules used; if `fees_cents > 0` inserts a paid expense (`category 'entregadores'`, description `'Entregador ' || name || ' ' || to_char(day,'DD/MM')` truncated to 80, `entry_date = paid_at = p_day`) and stores its id.
- `undo_courier_settlement(p_restaurant uuid, p_settlement uuid) returns void` — owner; deletes the settlement and its finance entry.
- `purge_courier_locations() returns integer` — service_role; deletes points with `received_at < now() - interval '30 days'`; returns count.

- [ ] **Step 1: Failing tests:** `settlement four rule combinations` (seed: delivered dinheiro R$ 50,00 and R$ 40,00, delivered cartão, one failed run; fee R$ 6,00 ⇒ fees 1800 without failed / 2400 with failed; return 9000 (no fee from cash), 7200 (fee from cash, no failed), 6600 (fee from cash, with failed), 9000 (no fee from cash, with failed)); `negative return when fees exceed cash`; `no finance entry when fees are 0`; `second settle ALREADY_SETTLED, undo removes entry`; `day uses delivered_at local date` (delivered 23:50 local ⇒ that day); `live hides other restaurants and requires profissional`; `purge deletes only older than 30 days`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS; `npm run test:database` → PASS.
- [ ] **Step 5:** Commit `feat(db): live courier view, settlements and location purge`.

### Task 5: Pure rules, plan feature and sidebar section

**Files:** Create `src/lib/courier.ts`, `scripts/test-courier.mjs`. Modify `src/lib/order-flow.ts`, `src/lib/plans.ts`, `src/lib/admin-sections.ts`, `scripts/test-admin-sections.mjs`, `scripts/test-plans.mjs`, `package.json` (`test:online`: append `scripts/test-courier.mjs`).

**Interfaces — Produces** (`src/lib/courier.ts`):
- `type LiveOrder = { id: string; number: number; status: OrderStatus; created_at: string; estimate_minutes: number | null; out_at: string | null; delivery_issue: string | null; zone_name: string | null }`; `type LiveCourier` matching `couriers_live` items.
- `expectedBy(order: Pick<LiveOrder,"created_at"|"estimate_minutes">): Date | null`
- `isLate(order: LiveOrder, now: Date): boolean` — only when `status === "saiu_para_entrega"`.
- `isNoSignal(lastSeenAt: string | null, runStatus: string, now: Date): boolean` — 3 min rule.
- `alertsFor(courier: LiveCourier, now: Date): Array<{ kind: "atrasado" | "sem_sinal" | "problema"; courierId: string; orderId?: string }>`
- `settlementText(s: { deliveries: number; fees_cents: number; cash_received_cents: number; cash_to_return_cents: number; fee_per_delivery_cents: number }): string` — e.g. `"8 entregas × R$ 6,00 = R$ 48,00 · dinheiro recebido R$ 230,00 · devolver R$ 182,00"`; negative return ⇒ last part `"pagar ao motoboy R$ X"`.
- `dispatchWhatsAppLink(phone: string, courierName: string, orders: { number: number; zone_name: string | null }[]): string` — `https://wa.me/55…?text=` "Olá {primeiro nome}, nova saída: #104 Centro, #107 Vila Nova. Abra o app Fome Play Entregador." (phone normalised with the helper the checkout uses).
- `normalizePoints(points: unknown): { lat: number; lng: number; accuracy_m: number | null; recorded_at: string }[]` — Zod shape, ≤ 50, drops out-of-range coordinates; time filtering stays in SQL.
- `courierForCustomer(input: { status: OrderStatus; runStatus: string | null; plan: Plan; courier: { name: string; last_lat: number | null; last_lng: number | null; last_seen_at: string | null } | null }): { first_name: string; lat: number; lng: number; last_seen_at: string } | null`
- `order-flow.ts`: `canCancel` adds `"pronto"`; new `canReturnToStore(status: OrderStatus): boolean` (= `saiu_para_entrega`).
- `plans.ts`: `Feature` adds `"courier_tracking"` → `profissional`; `PAGE_FEATURE` maps `ao_vivo` and `acerto` to it.
- `admin-sections.ts`: `PageKey` adds `"ao_vivo" | "entregadores" | "acerto"`; `SectionKey` adds `"entregas"`; section `{ key: "entregas", label: "Entregas", pages: ["ao_vivo","entregadores","acerto"] }` inserted after `pedidos`; `STAFF_PAGES` adds `"ao_vivo"`.

- [ ] **Step 1: Failing tests** (`scripts/test-courier.mjs` via `loader()` like `test-finance.mjs`): `expectedBy uses created_at + estimate`; `late only when out and past expected`; `no signal after 3 min only em_rota`; `settlement text positive and negative`; `whatsapp link encodes numbers and zones`; `normalizePoints caps 50 and drops invalid`; `tracking hides courier after delivery` (`courierForCustomer` null for `entregue`, other statuses, run not `em_rota`, essencial, missing position; first name only). Update `test-admin-sections.mjs`: every page in exactly one section, staff sees `resumo`, `pedidos`, `entregas` (only `ao_vivo`). Update `test-plans.mjs`: `allows("essencial","courier_tracking") === false`, `allows("agencia","courier_tracking") === true`.
- [ ] **Step 2:** `npm run test:online` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npm run test:online && npm run typecheck` → PASS.
- [ ] **Step 5:** Commit `feat(entregas): courier rules, plan feature and sidebar section`.

### Task 6: API — courier, management, customer tracking, cron

**Files:**
- Create `src/lib/courier-auth.ts`; routes `src/app/api/courier/pair/route.ts`, `src/app/api/courier/me/route.ts`, `src/app/api/courier/runs/[runId]/start/route.ts`, `src/app/api/courier/orders/[orderId]/finish/route.ts`, `src/app/api/courier/locations/route.ts`; `src/app/api/restaurants/[id]/couriers/route.ts` (GET list, POST save), `.../couriers/[courierId]/route.ts` (DELETE remove), `.../couriers/[courierId]/pairing-code/route.ts` (POST), `.../couriers/[courierId]/devices/[deviceId]/route.ts` (DELETE), `.../couriers/live/route.ts` (GET), `.../couriers/settlements/route.ts` (GET `?day=`, POST settle, DELETE undo `?id=`), `.../runs/route.ts` (POST assign, DELETE unassign `?id=`), `.../orders/[orderId]/delivery-issue/route.ts` (POST retry), `.../courier-settings/route.ts` (POST rules + location); `src/app/api/cron/purge-courier-locations/route.ts`; `vercel.json` (`{"crons":[{"path":"/api/cron/purge-courier-locations","schedule":"0 6 * * *"}]}`).
- Modify `src/app/api/restaurants/[id]/orders/[orderId]/route.ts` (customer GET adds `courier` via `courierForCustomer`), `src/lib/rate-limit-identity.ts` only if needed to hash without a restaurant, `src/lib/observability/core.ts`, `src/lib/client-api.ts`, the logging allowlist checked by `scripts/test-observability.mjs` (pattern of commit `3593c1e`), `.env.example` (`CRON_SECRET`, `NEXT_PUBLIC_MAP_TILES_URL`, `NEXT_PUBLIC_MAP_TILES_ATTRIBUTION`).

**Interfaces — Produces:**
- `courierTokenHash(request: Request): string` in `courier-auth.ts` — reads `Authorization: Bearer <43-char base64url>`; missing/malformed ⇒ `COURIER_TOKEN_INVALID`; returns `hash(token)`.
- `POST /api/courier/pair` body `{ code: string (6 digits), platform: "android" | "web" }` → `{ token, restaurant, courier }`; token = 32 random bytes base64url; `p_ip_hash = rateLimitHash(RATE_LIMIT_HASH_KEY, "courier", "pair", address)`.
- `GET /api/courier/me` → `courier_me` JSON. `POST /api/courier/runs/[runId]/start` → `{ ok: true }`. `POST /api/courier/orders/[orderId]/finish` body `{ result: "entregue" | "problema", reason?: string }`. `POST /api/courier/locations` body `{ run_id: uuid, points: [...] }` → `{ accepted }`.
- Courier routes skip `checkOrigin` (native app) but send `noStore` and run in `withRequestLogging`. Management routes keep `checkOrigin` on mutations, `requireMember(id, owner?)` per the RPC's role, and `requirePlan(id, "courier_tracking")` on live and settlements.
- Customer GET adds `courier` (shape of `courierForCustomer`).
- Cron route: `Authorization: Bearer ${CRON_SECRET}` else 401; calls `purge_courier_locations` with the service client.

- [ ] **Step 1: Failing tests:** observability allowlist test lists every new route; `bearer parsing rejects missing/short tokens` (add to `scripts/test-courier.mjs`, loading `courier-auth.ts`'s pure parser `parseBearer(header: string | null): string | null` — export it for the test).
- [ ] **Step 2:** `npm run test:observability && npm run test:online` → FAIL.
- [ ] **Step 3:** Implement routes (Zod on every input; RPC errors through `apiError`).
- [ ] **Step 4:** Tests, `npm run lint && npm run typecheck` → PASS.
- [ ] **Step 5:** Commit `feat(api): courier, dispatch, live, settlement and purge endpoints`.

### Task 7: Map component and CSP

**Files:** `npm i leaflet` and `npm i -D @types/leaflet`. Create `src/components/map/live-map.tsx`. Modify `src/lib/security-headers.ts` (add the tile host of `NEXT_PUBLIC_MAP_TILES_URL` to `img-src`; Leaflet CSS imported from the package, no CDN), the test that covers `security-headers.ts` (`scripts/test-foundation.mjs`).

**Interfaces — Produces:**
- `<LiveMap markers={{ id: string; lat: number; lng: number; label: string; kind: "restaurant" | "courier" | "courier-stale" }[]} trails?={[number, number][][]} height={number} fitKey={string} />` — client-only (`next/dynamic` with `ssr: false`, exported as `LiveMap`); fits bounds only when `fitKey` changes; attribution from `NEXT_PUBLIC_MAP_TILES_ATTRIBUTION`; renders a plain "Mapa indisponível" box when the tile URL env is missing.
- Markers are divIcons styled with tokens (restaurant, courier, grey when stale), each with an accessible label.

- [ ] **Step 1: Failing test:** CSP test asserts the tile host appears in `img-src` when the env is set and nothing is added when unset.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Test + `npm run build -- --webpack` → PASS.
- [ ] **Step 5:** Commit `feat(map): live map component and tile CSP`.

### Task 8: Management UI — Entregas section and settings

**Files:** Create `src/components/couriers/couriers-admin.tsx` (Entregadores tab), `src/components/couriers/live-deliveries.tsx` (Ao vivo), `src/components/couriers/courier-settlement.tsx` (Acerto), `src/components/couriers/courier-settings.tsx` (rules + map pin), `src/components/couriers/use-courier-alerts.ts`, `tests/couriers.spec.ts`. Modify `src/components/connected-admin.tsx` (render `ao_vivo`, `entregadores`, `acerto`), `src/components/delivery-settings.tsx` (mount `CourierSettings` below the zones).

**Interfaces:**
- Consumes: Task 5 rules, Task 6 endpoints, Task 7 `LiveMap`.
- Produces `useCourierAlerts(restaurantId: string, enabled: boolean): { live: CouriersLive | null; alerts: Alert[] }` — polls `/couriers/live` every 10 s while the tab is visible; plays the existing new-order alert sound once per new alert key (`kind:courierId:orderId`); reused by Task 9. Disabled (no requests) on Essencial.

Behaviour (spec §5): Ao vivo = map + list (courier, "em rota N min", orders with ✓ / ⚠ atraso / sem sinal / problema). Entregadores = list, form (nome, WhatsApp, valor por entrega, ativo), "Gerar código" shows the 6 digits large + QR (reuse the QR library used for table QR codes) + expiry countdown, devices with "Desconectar", "Remover entregador" with confirmation. Acerto = day picker (default today), one card per courier with `settlementText`, "Acertar" / "Desfazer acerto". Essencial: Ao vivo and Acerto show the existing "Disponível no Profissional" lock card. Settings: the two switches with the exact labels of the spec ("O motoboy desconta a taxa do dinheiro que recebeu", "Pagar a taxa quando o pedido sai e é cancelado") and the pin map ("Marque o restaurante no mapa").

- [ ] **Step 1:** Playwright `tests/couriers.spec.ts` (mocked API with `page.route`, like `online-checkout.spec.ts`): `owner registers courier and sees pairing code`; `acerto shows rule-based text and settles`; `essencial shows lock on ao vivo` → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Scenarios pass; `npm run lint && npm run typecheck` → PASS. Screenshots 1440×1000 and 390×844 in `.impeccable/review/entregas-*.png`.
- [ ] **Step 4:** Commit `feat(gestao): Entregas section — live map, couriers and settlement`.

### Task 9: Order board — dispatch, courier on card, alerts, issues

**Files:** Create `src/components/couriers/dispatch-dialog.tsx`. Modify `src/components/order-board.tsx`, `src/lib/order-board.ts` (board order type gains `run_id`, `courier_name`, `delivery_issue`, `out_at`), the workspace read that feeds the board (select the new columns and the courier name), `tests/couriers.spec.ts`.

Behaviour: `entrega` orders in `pronto` show **Despachar** as the primary action when at least one active courier exists ("Saiu para entrega" stays as secondary). Dialog: choose an active courier (those with an open run disabled, "em rota"), checkbox list of other `pronto` delivery orders without a run, confirm ⇒ `POST /runs`; success offers "Avisar no WhatsApp" (`dispatchWhatsAppLink`). Assigned card shows "🛵 {nome}" and "Desfazer" while `atribuida`. Alerts from `useCourierAlerts` as badges. With `delivery_issue`: reason + **Tentar de novo** (`delivery-issue` POST), **Voltar para a loja** (`advance_order` → `pronto`, reason = issue), **Cancelar** (existing cancel flow). `pronto` cards get **Cancelar** (new transition).

- [ ] **Step 1:** Playwright `dispatch two ready orders to one courier` and `issue offers retry, return, cancel` (mocked routes) → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** PASS + lint/typecheck.
- [ ] **Step 4:** Commit `feat(pedidos): dispatch to couriers and delivery issue handling`.

### Task 10: Customer tracking map

**Files:** Modify `src/components/connected-tracking.tsx`, `tests/couriers.spec.ts`.

Behaviour (spec §6): when `order.courier` is present, a 200 px `LiveMap` with restaurant and courier (first name), "Atualizado há N s" and "Chega até HH:MM" from `expectedBy`; when `status === "saiu_para_entrega"` and `courier` is null, only "Chega até HH:MM". No pan animation under reduced motion. Other statuses unchanged.

- [ ] **Step 1:** Playwright `customer sees courier while out and not after delivery` (mocked GET sequence) → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** PASS.
- [ ] **Step 4:** Commit `feat(acompanhamento): courier on the map while out for delivery`.

### Task 11: Web courier link `/e` and download page `/entregador`

**Files:** Create `src/app/e/page.tsx`, `src/components/couriers/courier-web-app.tsx`, `src/app/entregador/page.tsx`, `tests/courier-web.spec.ts`. Modify `src/proxy.ts` only if `/e` and `/entregador` are caught by management auth (they are public).

Behaviour: `/e` — pair screen (6-digit input); paired restaurants in `localStorage` key `fomeplay:courier:v1` as `{ restaurantId, name, token }[]`; "Minhas entregas" polls `/api/courier/me` every 20 s; **Saí** — if `tracking`, request geolocation and `watchPosition`, send every 15 s or 50 m in batches; Wake Lock when available; fixed notice "Mantenha esta tela aberta para o restaurante acompanhar a entrega."; per order **Abrir no Maps** (`https://www.google.com/maps/search/?api=1&query=<endereço>`), **Waze** (`https://waze.com/ul?q=<endereço>`), **Ligar**, **WhatsApp**, **Entreguei**, **Tive um problema**; tracking stops when the run ends. `/entregador` — explains the app, APK link (`/downloads/fomeplay-entregador.apk`, shown only when the file exists — Task 12), install steps, link to `/e` for iPhone, privacy summary (o quê, quando, quem vê, 30 dias).

- [ ] **Step 1:** Playwright `pair, start with mocked geolocation, push points, finish` (`context.setGeolocation` + route mocks; assert ≥ 1 `POST /api/courier/locations` and none after the run ends) → FAIL.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** PASS + lint/typecheck/build.
- [ ] **Step 4:** Commit `feat(entregador): web courier link and download page`.

### Task 12: Android app `entregador-app/`

**Files:** Create Expo project `entregador-app/` (`npx create-expo-app@latest entregador-app --template blank-typescript`), `entregador-app/app.json` (name "Fome Play Entregador", Android package `br.com.fomeplay.entregador`, permissions `ACCESS_FINE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_LOCATION`, `POST_NOTIFICATIONS`; `expo-location` plugin with `isAndroidBackgroundLocationEnabled: true` and Portuguese permission texts), `entregador-app/eas.json` (profiles `preview` → APK, `production` → AAB), `entregador-app/src/api.ts`, `entregador-app/src/storage.ts` (tokens in `expo-secure-store`), `entregador-app/src/tracking.ts`, `entregador-app/src/queue.ts`, `entregador-app/src/screens/*.tsx`, `entregador-app/README.md`. Modify root `tsconfig.json` and `eslint.config.mjs` to exclude `entregador-app/**`.

**Interfaces:**
- Consumes Task 6 courier endpoints; base URL from `app.json` `extra.apiUrl` (default `https://cardap-io-lilac.vercel.app`, overridable per build profile).
- `startTracking(runId: string): Promise<void>` — `Location.startLocationUpdatesAsync("fomeplay-location", { accuracy: Balanced, timeInterval: 15000, distanceInterval: 50, pausesUpdatesAutomatically: false, foregroundService: { notificationTitle: "Fome Play: entrega em andamento", notificationBody: "Sua localização é enviada ao restaurante até terminar as entregas." } })`.
- `queue.ts`: `enqueue(points)`, `flush(send: (batch) => Promise<"ok" | "stop" | "retry">): Promise<void>` — batches of 50; `stop` (HTTP 409 `RUN_NOT_ACTIVE` or 403 `TRACKING_NOT_IN_PLAN`) clears the queue and stops updates; `retry` keeps the queue.
- Task `fomeplay-location` defined at module top level in `tracking.ts`: enqueue, then flush.
- `stopTracking(): Promise<void>` — when `courier_me.run` is null or `concluida`.
- When `tracking` is false, "Saí" starts the run without asking for location.

Screens (spec §3): Parear (digits + QR scan with `expo-camera`), Minhas entregas, explanation screen before the "o tempo todo" permission, Entreguei / Tive um problema.

- [ ] **Step 1:** Write Jest tests (`jest-expo`) for `queue.ts`: `flush sends batches of 50`, `keeps queue on retry`, `clears on stop` → FAIL.
- [ ] **Step 2:** Implement `queue.ts`, tracking and screens.
- [ ] **Step 3:** `npx jest`, `npx tsc --noEmit`, `npx expo-doctor` → PASS.
- [ ] **Step 4:** Build `eas build -p android --profile preview` — needs the user's Expo account: ask the user before running; if not available, leave the exact command in `entregador-app/README.md`.
- [ ] **Step 5:** Manual test (spec "Testes"): real Android, 15-min route with screen off and Waze open; record device model, Android version and a screenshot of the trail in `docs/piloto.md`. Only after it passes copy the APK to `public/downloads/fomeplay-entregador.apk`.
- [ ] **Step 6:** Commit `feat(entregador-app): Android courier app with background location`.

### Task 13: Docs, privacy texts and full gate

**Files:** Modify `src/app/r/[slug]/privacidade/page.tsx` (courier location paragraph: o quê, quando, quem vê, 30 dias), `docs/CONTEXTO-PARA-CLAUDE-CODE.md` (complement P: files, migration order), `docs/piloto.md` (publication order from the spec: apply 023 first; set `CRON_SECRET`, `NEXT_PUBLIC_MAP_TILES_URL`, `NEXT_PUBLIC_MAP_TILES_ATTRIBUTION`; Play Store background-location declaration), `PRODUCT.md` (Entregadores in scope; iPhone app, geocoding and routing as next steps).

- [ ] **Step 1:** Write the texts.
- [ ] **Step 2:** Full gate: `npm run lint && npm run typecheck && npm run test:online && npm run test:database && npm run test:observability && npm run build -- --webpack && npx playwright test tests/couriers.spec.ts tests/courier-web.spec.ts` → all PASS.
- [ ] **Step 3:** Commit `docs: Entregadores — privacy, context and pilot steps`.
