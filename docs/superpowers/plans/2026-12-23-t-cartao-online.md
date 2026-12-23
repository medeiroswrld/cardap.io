# T — Cartão pelo cardápio: plano de implementação

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** o cliente paga com cartão de crédito na página do Mercado Pago e o pedido se confirma sozinho.

**Architecture:** o cartão usa o motor do Pix automático (`src/lib/payments/`, `orders.pix_state`, migração 030). A migração 031 acrescenta a forma `cartao_online`, o estado `recusado` e a troca de cobrança no mesmo pedido. O adaptador do Mercado Pago cria a cobrança com `processing_mode: "manual"` e devolve o endereço da página no lugar do código Pix.

**Tech Stack:** Next.js 16 (App Router), Supabase Postgres, zod, `node --test`, PGlite.

**Spec:** `docs/superpowers/specs/2026-12-23-t-cartao-online-design.md`

## Global Constraints

- O código vai ao ar antes da 031: função ou coluna ausente nunca derruba uma tela nem um pedido, e o cartão simplesmente não aparece.
- Um pedido nunca tem duas cobranças que podem ser pagas: a anterior é encerrada no provedor antes da nova.
- Situação e valor vêm da consulta ao provedor, nunca do aviso nem dos parâmetros com que o cliente volta.
- Número do cartão, validade e código nunca passam pelo Fome Play. O e-mail do pagador só o servidor lê.
- O endereço de pagamento só é aceito se for `https` num domínio do Mercado Pago.
- Textos em português, para quem não é técnico; o que fala de Pix num pedido de Pix não muda.
- Nenhum teste chama serviço real.

## Review Focus

1. Aviso da cobrança antiga chegando enquanto a nova é criada: não pode virar a cobrança do pedido nem cancelá-lo.
2. Cliente paga no segundo em que toca em "Pagar com Pix": o pedido é confirmado e nenhum Pix é gerado.
3. Volta do Mercado Pago em outro navegador: mensagem clara, sem "sessão expirou" seco para quem acabou de pagar.
4. Dono desliga o cartão com o cardápio do cliente aberto: o pedido é recusado com um texto que diz o que fazer.
5. 031 não aplicada, conta desconectada ou plano Essencial: cardápio, quadro e caixa iguais a hoje.

## Tarefas

### 1. Banco (`supabase/migrations/031_cartao_online.sql`)

Testes em `scripts/test-payments-db.mjs` e `scripts/test-finance-db.mjs`; `scripts/lib/test-db.mjs` ganha a 031.

Funções novas: `set_online_card(p_restaurant uuid, p_enabled boolean)` (só o dono), `restaurant_card_enabled(p_restaurant uuid) → boolean` (pública), `refuse_order_payment(p_order uuid, p_external_id text) → text`, `restart_order_payment(p_order uuid, p_external_id text, p_method text) → void`.

Recriadas: `payments_open`, `payment_status` (+`card`), `order_pix_on_close`, `claim_order_payments` e `find_order_payment` (+`card jsonb`; `find` também +`past boolean`), `settle_order_payment`, `close_order_payment`, `place_guest_order`, `save_payment_fees` (+`p_online_card`), `get_payment_fees`, `finance_sales`.

- [ ] Testes: pedido com cartão só com a chave ligada, conta de pé e Profissional; e-mail obrigatório e apagado no fim; `recusado` → pago, cancelado, prazo; troca de cobrança só de `pendente`/`recusado` e só da cobrança informada; cobrança antiga reconhecida; taxa própria no caixa; tudo fechado para quem não é o servidor; 031 roda duas vezes.
- [ ] Migração até os testes passarem. Commit.

### 2. Motor e adaptador (`src/lib/payments/`)

- `types.ts`: `ChargeStatus` ganha `"recusada"`; `OrderPayment.card: CardOrder | null`, `OrderPayment.past: boolean`; `NewCharge.card?`; `PaymentStore.refuse`, `PaymentStore.restart`.
- `engine.ts`: `restartPayment(orderId, method: "pix" | "cartao_online", deps) → Promise<SyncResult>`; motivos por forma de pagamento.
- `mercadopago.ts`: corpo da cobrança hospedada, `checkout_url` validado, `created` = aberta, `failed` = recusada.
- `server.ts`: `restartCharge(orderId, method)`.

Testes em `scripts/test-payments.mjs`; `scripts/lib/fake-mercadopago.mjs` aprende a cobrança hospedada (`payCard`, `refuse`, `review`).

- [ ] Testes de cada linha da tabela "Regras do dinheiro" da spec e dos itens 1 e 2 do Review Focus.
- [ ] Implementação até passarem. Commit.

### 3. Regras de tela sem React (`src/lib/`)

`order-flow.ts` (`PaymentMethod` + `cartao_online`, rótulos), `pix-state.ts` (textos por forma), `courier.ts`, `finance.ts`, `order-payload.ts` (`payer_email`), `fulfillment-draft.ts` (`email`, `cardOnline`), `client-api.ts` (`INVALID_PAYMENT`), `connected-types.ts`, `catalog.ts` (`cardOnline`).

- [ ] Testes em `test-online.mjs`, `test-pix.mjs`, `test-courier.mjs`, `test-order-ticket.mjs`, `test-finance.mjs`. Implementação. Commit.

### 4. Rotas e telas

- `PATCH /api/restaurants/[id]/payments` `{ card: boolean }`; `POST /api/restaurants/[id]/orders/[orderId]/payment` `{ method }` (sessão do cliente) → `{ card_url }`; `GET .../orders/[orderId]` com `card_url` e `card_opened`; taxa nova em `catalog`; `workspace` com a forma em `pix_problems`.
- `fulfillment-fields.tsx`, `menu-app.tsx`, `connected-menu-provider.tsx`, `card-payment.tsx` (nova), `connected-tracking.tsx`, `order-board.tsx`, `payment-connection.tsx`, `payment-fees-settings.tsx`, `finance-cash.tsx`, `finance-month.tsx`, página de privacidade.
- [ ] `typecheck`, `lint`, build e o caminho inteiro no app local com o Mercado Pago simulado (aprovar, recusar, trocar para Pix, voltar em outro navegador, cancelar e devolver). Commit.

### 5. Revisão, documentos e publicação

- [ ] Revisão independente dos caminhos do dinheiro; correções; todas as suítes.
- [ ] `docs/piloto.md` com a 031 e o teste do cartão; publicar em `main`.
