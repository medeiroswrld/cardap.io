/**
 * What happens to the money of a payment made on the menu: the automatic Pix and the card, which the
 * customer pays on the provider's own page. The situation lives in orders.pix_state and changes only in
 * the functions of migrations 030 and 031, which lock the order; here the provider is asked and its answer
 * applied. The new order, the customer's screen, the board, the one-minute routine and the provider's
 * notices all come through here: whichever is first wins, the others find nothing to do.
 * - Amount and status come from a read made with the restaurant's own authorization, never from a notice.
 * - An unpaid order is only closed once the provider says nobody can pay its charge any more, so money
 *   that lands at the last second is never lost.
 * - When the provider does not create a Pix, the order goes on with the fixed key, if there is one, or goes
 *   back to the card it came from.
 * - A card that does not go through never ends the order before its time: the customer chooses another card
 *   or Pix (restartPayment). An order never has two charges that can be paid.
 */
import { isTestRestaurant, pause, renewAccounts, withToken } from "./connection";
import { PaymentError } from "./types";
import type { Charge, OnlineMethod, OrderPayment, PaymentDeps, PaymentErrorKind, PaymentProvider } from "./types";

// Longer than any single step: up to five provider calls of 6 s and a wait for a renewal.
const LEASE_SECONDS = 45;
// The customer is looking at the screen: after three failures the fixed key takes over (Pix) or the
// customer is asked what to do (card).
const CREATE_ATTEMPTS = 3;
// About an hour of growing waits (claim_order_payments); then the team is asked to settle it.
const REFUND_ATTEMPTS = 8;
// Not a no: another refund of the payment is on its way, or the approval has just come and is still being closed there.
const REFUND_LATER = ["order_refund_already_in_process", "idempotency_key_already_used", "post_processing_operation_pending", "unprocessable_entity"];
const BATCH = 5;
const MAX_ROUNDS = 10;
// How long a customer's tap waits for another server to finish with the order: about 3 s.
const TAKE_ATTEMPTS = 6;
const TAKE_WAIT_MS = 600;

// Shown to the customer and on the board as the reason of the cancelled order.
const PIX_REASONS = {
  unpaid: "Pix não pago em 30 minutos",
  notCreated: "O Pix não pôde ser gerado",
  ended: "O Pix foi encerrado antes do pagamento",
  returned: "O Pix foi devolvido",
};
const CARD_REASONS: typeof PIX_REASONS = {
  unpaid: "Pagamento com cartão não concluído em 30 minutos",
  notCreated: "O pagamento com cartão não pôde ser aberto",
  ended: "O pagamento com cartão foi encerrado antes de ser concluído",
  returned: "O pagamento com cartão foi estornado",
};
const reasonsOf = (p: OrderPayment) => (p.card ? CARD_REASONS : PIX_REASONS);

/** skipped: nothing to do now, or another server is on it. unavailable: the call failed and will be tried again. */
export type SyncResult = "ok" | "unavailable" | "skipped";

type Recorded = OrderPayment & { externalId: string };

const is = (error: unknown, ...kinds: PaymentErrorKind[]): error is PaymentError => error instanceof PaymentError && kinds.includes(error.kind);

async function read(provider: PaymentProvider, token: string, p: Recorded): Promise<Charge> {
  return checked(p, await provider.read(token, p.externalId));
}

// The recorded charge as the provider sees it now. A refused card is final: when nobody can ask any more (the
// authorization is gone, or this server has no keys), its order still goes on to Pix or to its end.
async function current(p: Recorded, deps: PaymentDeps): Promise<Charge> {
  try {
    return await withToken(p, deps, (provider, token) => read(provider, token, p));
  } catch (error) {
    if (p.state !== "recusado" || !(is(error, "auth") || (error as PaymentError).reason === "not_configured")) throw error;
    return { id: p.externalId, reference: p.orderId, status: "encerrada", paidCents: null, qr: null };
  }
}

// An answer about another order is never applied. (The restaurant's own authorization only reaches the
// charges of its account, so whose they are needs no check.)
function checked(p: OrderPayment, charge: Charge): Charge {
  if (charge.reference !== p.orderId || (p.externalId !== null && charge.id !== p.externalId))
    throw new PaymentError("refused", "charge_mismatch");
  return charge;
}

// Nobody should pay it any more: the time is over, or the order was cancelled or confirmed by hand.
const over = (p: OrderPayment, deps: PaymentDeps) =>
  p.state === "cancelar" || p.orderStatus !== "aguardando_pagamento" || deps.now() >= p.expiresAt;

const open = (charge: Charge) => charge.status === "aberta" || charge.status === "indefinida";

async function apply(p: OrderPayment, charge: Charge, deps: PaymentDeps): Promise<void> {
  const { store } = deps;
  if (charge.status === "paga") {
    if (charge.paidCents === null) throw new PaymentError("temporary", "amount_missing");
    await store.settle(p.orderId, charge.id, charge.paidCents);
  } else if (charge.status === "devolvida") {
    // Returned before we ever saw it paid (the restaurant did it in its own app): the order stops here.
    if (p.state === "criando" || p.state === "pendente" || p.state === "recusado") await store.close(p.orderId, reasonsOf(p).returned);
    await store.settle(p.orderId, charge.id, charge.paidCents || p.amountCents);
    await store.finishRefund(p.orderId, true);
  } else if (charge.status === "encerrada") {
    // Closed in time, a card leaves the order standing: refused, or the page was given up there.
    if (p.card && !over(p, deps)) return store.refuse(p.orderId, charge.id);
    await store.close(p.orderId, deps.now() >= p.expiresAt ? reasonsOf(p).unpaid : reasonsOf(p).ended);
  }
}

// Closes the charge at the provider first. If it was paid, expired or cancelled at that very moment, what
// the provider says now decides.
async function cancelCharge(p: Recorded, charge: Charge, deps: PaymentDeps): Promise<Charge> {
  return withToken(p, deps, async (provider, token) => {
    try {
      await provider.cancel(token, p.externalId, `${p.orderId}-cancelar-${p.keyRound}-${p.attempts}`);
      return { ...charge, status: "encerrada" as const };
    } catch (error) {
      if (!is(error, "conflict", "refused")) throw error;
      const now = await read(provider, token, p);
      if (open(now)) throw new PaymentError("temporary", error.reason);
      return now;
    }
  });
}

async function conclude(p: Recorded, charge: Charge, deps: PaymentDeps): Promise<void> {
  if (!open(charge)) return apply(p, charge, deps);
  if (over(p, deps)) return apply(p, await cancelCharge(p, charge, deps), deps);
}

async function create(p: OrderPayment, deps: PaymentDeps): Promise<void> {
  const charge = checked(
    p,
    await withToken(p, deps, (provider, token, live) =>
      provider.create(token, {
        orderId: p.orderId,
        orderNumber: p.orderNumber,
        amountCents: p.amountCents,
        key: `${p.orderId}-criar-${p.keyRound}`,
        // With its test data the provider pays the Pix by itself: never on a restaurant that sells for real.
        test: !live && isTestRestaurant(p.restaurantId, deps.env),
        card: p.card,
      }),
    ),
  );
  await recorded(p, charge, deps);
}

async function recorded(p: OrderPayment, charge: Charge, deps: PaymentDeps): Promise<void> {
  const state = await deps.store.record(p.orderId, charge.id, charge.qr);
  // A notice may already have settled it, or the team cancelled the order meanwhile.
  if (state === "criando" || state === "pendente" || state === "cancelar") await conclude({ ...p, externalId: charge.id, state }, charge, deps);
}

async function refund(p: Recorded, deps: PaymentDeps): Promise<void> {
  await withToken(p, deps, async (provider, token) => {
    if ((await read(provider, token, p)).status === "devolvida") return;
    try {
      await provider.refund(token, p.externalId, `${p.orderId}-devolver-${p.keyRound}`);
    } catch (error) {
      if (!is(error, "conflict", "refused")) throw error;
      // Returned meanwhile, by hand or by a call whose answer was lost?
      if ((await read(provider, token, p)).status === "devolvida") return;
      throw new PaymentError(REFUND_LATER.includes(error.reason) ? "temporary" : "refused", error.reason);
    }
  });
  await deps.store.finishRefund(p.orderId, true);
}

async function step(p: OrderPayment, deps: PaymentDeps): Promise<void> {
  if (p.externalId === null) {
    // The charge does not exist (or we never heard of it, so the customer never saw its QR or its page).
    if (p.state === "criando" && !over(p, deps)) return create(p, deps);
    if (p.state === "recusado") {
      // The page could not be opened: the next step is the customer's, until the time ends.
      if (over(p, deps)) await deps.store.close(p.orderId, reasonsOf(p).unpaid);
      return;
    }
    return deps.store.close(p.orderId, reasonsOf(p).notCreated);
  }
  const charge = { ...p, externalId: p.externalId };
  if (p.state === "devolver") return refund(charge, deps);
  const now = await current(charge, deps);
  if (p.state === "criando" && now.qr) return recorded(p, now, deps);
  return conclude(charge, now, deps);
}

async function failed(p: OrderPayment, error: PaymentError, deps: PaymentDeps): Promise<void> {
  const { store } = deps;
  const lost = error.kind === "auth";
  const refused = error.kind === "refused";
  // A creation the provider answered is asked again as a new request: a second charge would be harmless,
  // since only the recorded one is ever shown. An unanswered one repeats the same request.
  const attempts = await store.fail(p.orderId, error.reason, p.state === "criando" ? error.reason !== "no_answer" : refused);
  // Without the app's keys on this server there is nothing to wait for.
  const unset = error.reason === "not_configured";
  if (p.state === "criando" && (lost || refused || unset || attempts >= CREATE_ATTEMPTS)) {
    if (p.card) await store.refuse(p.orderId, p.externalId);
    else await store.useFixedKey(p.orderId);
  }
  // A cancelled charge nobody can check waits for the owner to connect again: it may still be paid.
  if (p.state === "devolver" && (lost || refused || attempts >= REFUND_ATTEMPTS)) await store.finishRefund(p.orderId, false, error.reason);
}

async function run(p: OrderPayment, deps: PaymentDeps, work = step): Promise<"ok" | "unavailable"> {
  try {
    await work(p, deps);
  } catch (error) {
    await failed(p, error instanceof PaymentError ? error : new PaymentError("temporary", "internal"), deps);
    if (!(error instanceof PaymentError)) throw error;
    return "unavailable";
  }
  // Without a charge, the order keeps why there is none (chargeProblem, setup.ts): a card whose page did not
  // open, while it waits for the customer; any other, when it ends, since it is not taken again.
  const waiting = work === step && p.externalId === null && p.state === "recusado";
  if (p.externalId !== null || !over(p, deps)) await deps.store.release(p.orderId, waiting);
  return "ok";
}

/** Takes one order's payment a step further. `minAgeSeconds`: not if it was checked more recently than that. */
export async function syncOrder(orderId: string, minAgeSeconds: number, deps: PaymentDeps): Promise<SyncResult> {
  const [payment] = await deps.store.claim({ limit: 1, leaseSeconds: LEASE_SECONDS, minAgeSeconds, orderId });
  return payment ? run(payment, deps) : "skipped";
}

/**
 * The customer wants to use another card, or Pix, in an order whose card was refused or not used yet. The
 * charge in place is closed at the provider before the new one is created; if it turns out paid, that
 * payment stands. "ok" means the order now shows the truth, whatever it is.
 */
export async function restartPayment(orderId: string, method: OnlineMethod, deps: PaymentDeps): Promise<SyncResult> {
  let payment: OrderPayment | undefined;
  for (let attempt = 1; ; attempt++) {
    [payment] = await deps.store.claim({ limit: 1, leaseSeconds: LEASE_SECONDS, minAgeSeconds: 0, orderId });
    if (payment || attempt === TAKE_ATTEMPTS) break;
    await pause(TAKE_WAIT_MS, deps);
  }
  if (!payment) return "skipped";
  let restarted = false;
  const result = await run(payment, deps, async (p) => {
    if (!p.card || over(p, deps) || (p.state !== "pendente" && p.state !== "recusado")) return step(p, deps);
    if (p.externalId !== null) {
      const inPlace = { ...p, externalId: p.externalId };
      let charge = await current(inPlace, deps);
      if (open(charge)) {
        // The page that is open takes any card. (Refused with an open one: another server opened it while the
        // first was giving up, and the customer never saw its address.)
        if (method === "cartao_online" && p.state === "pendente") return;
        charge = await cancelCharge(inPlace, charge, deps);
      }
      if (charge.status !== "encerrada") return apply(p, charge, deps);
    }
    restarted = await deps.store.restart(p.orderId, p.externalId, method);
  });
  if (!restarted) return result;
  const created = await syncOrder(orderId, 0, deps);
  // Another server got to the new charge first.
  return created === "skipped" ? "ok" : created;
}

/**
 * Every open payment (of one restaurant, or of all) not checked in the last `minAgeSeconds`: the safety net
 * for lost notices and for calls that failed. Without a restaurant it also renews authorizations.
 */
export async function sweepPayments(
  input: { restaurantId?: string; minAgeSeconds: number; budgetMs: number },
  deps: PaymentDeps,
): Promise<{ checked: number; failed: number }> {
  const deadline = deps.now() + input.budgetMs;
  const total = { checked: 0, failed: 0 };
  const errors: unknown[] = [];
  for (let round = 0; round < MAX_ROUNDS && deps.now() < deadline; round++) {
    const batch = await deps.store.claim({
      limit: BATCH,
      leaseSeconds: LEASE_SECONDS,
      minAgeSeconds: Math.max(input.minAgeSeconds, 10),
      restaurantId: input.restaurantId,
    });
    if (batch.length === 0) break;
    const results = await Promise.allSettled(batch.map((p) => run(p, deps)));
    total.checked += results.length;
    for (const result of results) {
      if (result.status === "fulfilled" && result.value === "ok") continue;
      total.failed++;
      if (result.status === "rejected") errors.push(result.reason);
    }
  }
  if (!input.restaurantId && deps.now() < deadline) await renewAccounts(deps);
  // One order's own fault never stops the others; it is still reported.
  if (errors.length > 0) throw errors[0];
  return total;
}

/**
 * The provider says something changed in a charge. `orderHint` (from the unsigned part of the notice)
 * only helps to find a charge we have not recorded yet; the read confirms whose it is.
 */
export async function handleNotice(externalId: string, orderHint: string | undefined, deps: PaymentDeps): Promise<void> {
  const p = await deps.store.find("mercadopago", externalId, orderHint);
  if (p?.past) return returnLeftBehind(p, externalId, deps);
  if (!p || p.state === "devolvido") return;
  const charge = await withToken(p, deps, (provider, token) => read(provider, token, { ...p, externalId: p.externalId ?? externalId }));
  if (p.externalId === null) {
    // A charge we have not recorded only counts when money came in, or when it is the Pix the customer is
    // waiting for. Any other is dead, or was left without an answer before the customer changed the way to
    // pay; and the address of the card's page is only in the answer of the creation, still on its way to
    // the server that asked: recorded without it, the customer would have nothing to open.
    const moved = charge.status === "paga" || charge.status === "devolvida";
    if (!moved && (p.card || charge.qr === null || charge.status === "encerrada")) return;
    await deps.store.record(p.orderId, charge.id, charge.qr);
  }
  if (!open(charge)) await apply(p, charge, deps);
}

// The customer left this charge for another card or for Pix, and it was closed before the new one existed.
// If the provider ever says it was paid after all, the whole amount goes back: the order has its own charge.
// Nothing here keeps the tries: the provider repeats its notice, and each hour's is a new request.
async function returnLeftBehind(p: OrderPayment, externalId: string, deps: PaymentDeps): Promise<void> {
  await withToken(p, deps, async (provider, token) => {
    const charge = await read(provider, token, { ...p, externalId });
    if (charge.status !== "paga") return;
    await provider.refund(token, externalId, `${p.orderId}-devolver-${externalId}-${Math.floor(deps.now() / 3_600_000)}`);
  });
}
