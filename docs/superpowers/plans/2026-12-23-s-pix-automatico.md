# S — Pix automático: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** o Pix pago pelo cardápio confirma o pedido sozinho, na conta do restaurante.

**Architecture:** toda mudança de estado do Pix acontece em funções do banco (migração 030), que travam o pedido; `orders.pix_state` é a única fonte da situação. `src/lib/payments/` fala com o provedor por uma interface; hoje só existe o módulo do Mercado Pago. Aviso, tela do cliente, painel e a rotina de 1 minuto chamam o mesmo motor.

**Tech Stack:** Next.js 16 (App Router), Supabase Postgres, zod, `node --test`, PGlite.

**Spec:** `docs/superpowers/specs/2026-12-23-s-pix-automatico-design.md`

## Global Constraints

- O código vai ao ar antes da migração 030: tabela, coluna ou função ausente nunca derruba uma tela nem um pedido.
- Sem `MERCADOPAGO_CLIENT_ID`, `MERCADOPAGO_CLIENT_SECRET` e `MERCADOPAGO_WEBHOOK_SECRET`, o bloco de conexão não aparece e nada muda.
- Tokens lacrados (`secret-box.ts`), lidos só pelo servidor; nunca em log, resposta ou mensagem de erro.
- O aviso nunca é confiado: valor e situação vêm da consulta ao provedor com o token do restaurante.
- Plano Profissional (`pix_auto`). O Pix com chave fixa continua em todos.
- Nenhum teste chama serviço real.
- Textos em português, para quem não é técnico.

## Review Focus

1. Dois avisos ao mesmo tempo do mesmo pagamento: um só confirma, o pedido entra em "Recebido" uma vez.
2. Pagamento que cai no mesmo segundo do cancelamento ou do vencimento: o dinheiro nunca some da tela.
3. Resposta da criação perdida (tempo esgotado): a nova tentativa não gera um segundo QR.
4. Token recusado no meio do almoço: o cliente vê a chave fixa ou uma mensagem clara, nunca uma tela vazia.
5. Migração não aplicada, chaves ausentes ou plano Essencial: tudo igual a hoje.

## Estados (`orders.pix_state`)

`null` = pedido sem Pix automático.

| Estado | Quer dizer | Sai para |
|---|---|---|
| `criando` | pedido criado, QR ainda não | `pendente`, `manual`, `cancelar`, `cancelado` |
| `pendente` | QR na tela, esperando | `pago`, `divergente`, `cancelar`, `cancelado` |
| `manual` | o provedor falhou; usa a chave fixa e o clique | `pago` |
| `pago` | dinheiro na conta do restaurante | `devolver`, `devolvido` |
| `divergente` | pagou valor diferente | `devolver`, `devolvido` |
| `pago_cancelado` | pagou depois de cancelado | `devolver`, `devolvido`, `resolvido` |
| `cancelar` | falta cancelar a cobrança no provedor | `cancelado`, `pago_cancelado` |
| `cancelado` | cobrança encerrada sem pagamento | `pago`, `pago_cancelado` |
| `devolver` | falta devolver | `devolvido`, `devolucao_recusada` |
| `devolvido` | devolvido | fim |
| `devolucao_recusada` | o provedor recusou devolver | `devolver`, `devolvido`, `resolvido` |
| `resolvido` | a equipe acertou com o cliente por fora | fim |

---

### Task 1: migração 030 e testes de banco

**Files:** Create `supabase/migrations/030_pix_automatico.sql`, `scripts/test-payments-db.mjs`. Modify `scripts/lib/test-db.mjs` (MIGRATIONS), `package.json` (`test:database`).

**Produces (só `service_role`, salvo indicado):**
- `start_payment_connect(p_restaurant uuid, p_user uuid, p_provider text, p_state_hash text, p_verifier text, p_expires timestamptz)`
- `take_payment_connect(p_state_hash text, p_user uuid) returns setof payment_connect_states`
- `save_payment_connection(p_restaurant uuid, p_provider text, p_account text, p_live boolean, p_access text, p_access_expires timestamptz, p_refresh text, p_renew_after timestamptz)`; erro `PAYMENT_PENDING`
- `disconnect_payments(p_restaurant uuid)` (dono logado); erro `PAYMENT_PENDING`
- `payment_status(p_restaurant uuid) returns jsonb` (membro logado): `{connected, provider, live, broken, connected_at}`
- `payment_account(p_provider, p_account)`, `claim_payment_account(..., p_lease_seconds)`, `save_payment_tokens(...)`, `release_payment_account(..., p_renew_after)`, `break_payment_account(..., p_refresh) returns boolean`, `payment_accounts_to_renew(p_limit)`
- `claim_order_payments(p_limit, p_lease_seconds, p_min_age_seconds, p_restaurant, p_order)`, `find_order_payment(p_provider, p_external_id, p_order)`
- `record_order_charge(p_order, p_external_id, p_qr) returns text`, `fail_order_payment(p_order, p_error, p_refused) returns integer`, `release_order_payment(p_order)`
- `settle_order_payment(p_order, p_external_id, p_paid_cents) returns text`: `confirmado | pago | divergente | pago_cancelado | repetido`
- `close_order_payment(p_order, p_reason) returns text`, `use_manual_pix(p_order) returns boolean`
- `finish_order_refund(p_order, p_ok boolean, p_error text) returns text`
- `resolve_order_pix(p_restaurant, p_order, p_refund)` (membro logado): devolver ou marcar como resolvido

- [ ] Testes: cada linha da tabela do dinheiro no nível do banco; permissões fechadas; contas irmãs dividem token; CRM e cupom ignoram pedido não pago; restaurante sem conexão igual a hoje.
- [ ] `node scripts/test-payments-db.mjs` e os 12 scripts de `test:database` passam.
- [ ] Commit.

### Task 2: provedor, conexão e motor

**Files:** Create `src/lib/payments/{types,mercadopago,connection,store,engine,http,server}.ts`, `scripts/test-payments.mjs`, `scripts/lib/fake-mercadopago.mjs`, `scripts/lib/pglite-rpc.mjs`. Modify `src/lib/plans.ts`, `src/lib/observability/core.ts`, `src/lib/client-api.ts`, `src/lib/server-security.ts`, `package.json`.

**Produces:**
- `PaymentProvider`: `authorizeUrl`, `exchange`, `refresh`, `create`, `read`, `cancel`, `refund`
- `startPaymentConnect`, `takePaymentConnect`, `finishPaymentConnect`, `withToken(account, deps, work)`, `renewAccounts(deps)`
- `syncOrder(orderId, minAgeSeconds, deps)`, `sweepPayments({restaurantId?, minAgeSeconds, budgetMs}, deps)`, `handleNotice(...)`
- `server.ts`, para as rotas: `syncPayment`, `startCharge`, `sweepOpenPix`
- `handlePaymentWebhook(url, rawBody, headers, deps): HandlerResult`

- [ ] Testes com o Mercado Pago simulado sobre o banco real em memória (PGlite): pago no prazo, aviso repetido, dois avisos juntos, assinatura inválida, valor diferente, vencido, cancelado antes, pago no instante do cancelamento, devolução, devolução recusada, resposta perdida, 401 com renovação, 401 definitivo, 429 e 5xx, chave fixa de reserva.
- [ ] Commit.

### Task 3: rotas

**Files:** Create `src/app/api/restaurants/[id]/payments/route.ts`, `src/app/api/restaurants/[id]/orders/[orderId]/pix/route.ts`, `src/app/api/payments/mercadopago/{callback,webhook}/route.ts`. Modify as rotas `orders`, `orders/[orderId]`, `workspace`, `cron/marketplaces-reconcile`; `scripts/test-observability.mjs` (contagem).

- [ ] Pedido criado já responde com o QR pronto quando o provedor responde a tempo; falha do provedor nunca derruba o pedido.
- [ ] `npm run test:observability` passa.
- [ ] Commit.

### Task 4: telas

**Files:** Create `src/components/payment-connection.tsx`, `src/lib/pix-state.ts`. Modify `pix-settings.tsx`, `pix-payment.tsx`, `connected-tracking.tsx`, `order-board.tsx`, `use-order-alerts.ts`, `connected-admin.tsx`, `fulfillment-fields.tsx`, `order-flow.ts`, `connected-types.ts`, `src/app/r/[slug]/privacidade/page.tsx`.

- [ ] Pedido automático não toca antes de pago; não pago e vencido nunca toca.
- [ ] Conferido no navegador em 320, 390 e 1280 px, claro e escuro.
- [ ] Commit.

### Task 5: verificação, revisão e publicação

- [ ] `test:online`, `test:database`, `test:observability`, `typecheck`, `lint`, `build`.
- [ ] Um revisor novo lê a diferença inteira; corrigir o que for real.
- [ ] `docs/piloto.md` e `.env.example` com os passos do usuário.
- [ ] Publicar em `main`, conferir o deploy.
