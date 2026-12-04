import assert from "node:assert/strict";
import test from "node:test";
import { beginCheckout, checkoutCycle, checkoutOffer, checkoutReturnStatus, hasBlockingTestStripeContract } from "./checkout.ts";

const now = Date.parse("2026-12-01T10:00:00Z");
const id = "40ff84ca-b5dc-4a47-94a9-585859762c76";
const key = "a951a0ce-4b2d-4632-9187-69d2092be2a1";
const customerKey = "da323c5a-58ff-480d-bb7c-c3070bc32a2a";
const sessionId = "cs_test_checkout";

function harness({ setup = false, cycle = "monthly", status, compatible = true, priceOverrides = {}, failRecord = false } = {}) {
  const attempt = {
    id, key, cycle, sessionId: null, intent: setup ? "setup_trial" : "subscribe_now", state: "reserved",
    origin: "https://patrigest.fr", stripeCustomer: "cus_fixture", stripePrice: "price_fixture",
    consentedAt: "2026-12-01T10:00:00Z", expiresAt: "2026-12-01T12:00:00Z",
    scheduledFor: setup ? "2026-12-07T10:00:00Z" : null,
  };
  const session = {
    id: sessionId, livemode: false, customer: attempt.stripeCustomer, client_reference_id: id,
    metadata: { patrigest_attempt: id }, mode: setup ? "setup" : "subscription", status: "open",
    url: "https://checkout.stripe.com/c/pay/cs_test_checkout",
  };
  const calls = { customers: [], sessions: [], records: [] };
  let attached = false;
  const provider = {
    customers: {
      async create(params, options) {
        calls.customers.push({ params, options });
        return { id: attempt.stripeCustomer, livemode: false, metadata: params.metadata };
      },
    },
    prices: { async retrieve(price) {
      return { id: price, active: true, livemode: false, currency: "eur", unit_amount: cycle === "annual" ? 3000 : 300,
        billing_scheme: "per_unit", recurring: { interval: cycle === "annual" ? "year" : "month", interval_count: 1, usage_type: "licensed" },
        ...priceOverrides };
    } },
    subscriptions: { async list() { return { data: [], has_more: false }; } },
    subscriptionSchedules: { async list() { return { data: [], has_more: false }; } },
    checkout: { sessions: {
      async create(params, options) { calls.sessions.push({ params, options }); return session; },
      async retrieve() { return session; },
      async list() { return { data: calls.sessions.length ? [session] : [], has_more: false }; },
    } },
  };
  const store = {
    async reserve(customer) {
      if (status) return { status };
      if (customer === attempt.stripeCustomer) attached = true;
      return attached ? { status: "attempt", attempt, compatible } : { status: "customer", key: customerKey };
    },
    async record(attemptId, id, state) {
      if (failRecord) { failRecord = false; throw new Error("Perte de réponse SQL"); }
      calls.records.push({ attemptId, id, state });
      attempt.sessionId = id;
      attempt.state = state;
    },
  };
  return { attempt, session, calls, provider, run: () => beginCheckout(provider, store, now) };
}

test("une nouvelle consultation sans paramètres de retour détecte le contrat Stripe et interdit une seconde session", async () => {
  const f = harness();
  f.provider.subscriptions.list = async ({ customer }) => {
    assert.equal(customer, f.attempt.stripeCustomer);
    return { data: [{ status: "active" }], has_more: false };
  };
  for (let visit = 0; visit < 2; visit++) {
    const status = await hasBlockingTestStripeContract(f.provider, f.attempt.stripeCustomer) ? "pending" : "ready";
    assert.deepEqual(checkoutOffer.parse({ status }), { status: "pending" });
  }
  await assert.rejects(f.run, { issue: "existing" });
  assert.equal(f.calls.sessions.length, 0);
});

test("souscrit avec le prix serveur mensuel ou annuel, sans période d’essai Stripe", async () => {
  assert.equal(checkoutCycle.safeParse("price_arbitraire").success, false);
  for (const cycle of ["monthly", "annual"]) {
    const h = harness({ cycle });
    await h.run();
    const { params, options } = h.calls.sessions[0];
    assert.equal(params.mode, "subscription");
    assert.deepEqual(params.line_items, [{ price: h.attempt.stripePrice, quantity: 1 }]);
    assert.deepEqual(params.subscription_data, { metadata: { patrigest_attempt: id } });
    assert.equal(options.idempotencyKey, key);
    assert.equal(h.calls.customers[0].options.idempotencyKey, customerKey);
    assert.equal(h.calls.customers[0].params.email, undefined);
  }
});

test("pendant l’essai, prépare la carte sans ligne d’achat ni abonnement", async () => {
  const h = harness({ setup: true });
  await h.run();
  const { params } = h.calls.sessions[0];
  assert.equal(params.mode, "setup");
  assert.equal(params.line_items, undefined);
  assert.equal(params.subscription_data, undefined);
  assert.equal(params.setup_intent_data.metadata.patrigest_attempt, id);
});

test("récupère la session après perte de confirmation et réutilise le client", async () => {
  const h = harness({ failRecord: true });
  await assert.rejects(h.run, /Perte de réponse/);
  assert.equal(await h.run(), h.session.url);
  assert.equal(await h.run(), h.session.url);
  assert.equal(h.calls.customers.length, 1);
  assert.equal(h.calls.sessions.length, 1);
});

test("refuse un compte inéligible, un prix Stripe incorrect et une tentative incompatible", async () => {
  for (const [options, issue] of [
    [{ status: "disabled" }, "disabled"],
    [{ status: "capacity" }, "capacity"],
    [{ priceOverrides: { unit_amount: 999 } }, "configuration"],
    [{ priceOverrides: { livemode: true } }, "configuration"],
    [{ compatible: false }, "different"],
  ]) {
    const h = harness(options);
    await assert.rejects(h.run, { issue });
    assert.equal(h.calls.sessions.length, 0);
  }
});

test("bloque une autre souscription Stripe et confirme l’expiration sans recréer la session", async () => {
  const blocked = harness();
  blocked.provider.subscriptions.list = async () => ({ data: [{ status: "past_due" }], has_more: false });
  await assert.rejects(blocked.run, { issue: "existing" });
  assert.equal(blocked.calls.sessions.length, 0);
  const resumed = harness();
  await resumed.run();
  resumed.session.status = "expired";
  await assert.rejects(resumed.run, { issue: "expired" });
  assert.equal(resumed.calls.records.at(-1).state, "expired");
  assert.equal(resumed.calls.sessions.length, 1);
});

test("vérifie l’appartenance au retour et conserve un état en attente malgré un paiement Stripe", async () => {
  const h = harness();
  await h.run();
  assert.equal(await checkoutReturnStatus(h.provider, h.attempt, true), "abandoned");
  assert.equal(await checkoutReturnStatus(h.provider, h.attempt, false), "open");
  h.session.status = "complete";
  h.session.payment_status = "paid";
  assert.equal(await checkoutReturnStatus(h.provider, h.attempt, false), "pending");
  await assert.rejects(h.run, { issue: "pending" });
  assert.equal(h.calls.records.at(-1).state, "awaiting_payment");
  h.session.customer = "cus_foreign";
  await assert.rejects(checkoutReturnStatus(h.provider, h.attempt, false), { issue: "temporary" });
  const setup = harness({ setup: true });
  await setup.run();
  setup.session.status = "complete";
  assert.equal(await checkoutReturnStatus(setup.provider, setup.attempt, false), "setup_pending");
});
