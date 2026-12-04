import assert from "node:assert/strict";
import test from "node:test";
import { isAllowedTestPortal, stripeBillingLink, verifyAndProjectPaidInvoice, publishObservedSubscription } from "./stripe-test-billing.ts";
import { isStripeScheduledRecovery, isSuspendedApplicationRoute } from "../../lib/supabase/proxy-route-policy.ts";

const customer = "cus_fixture";
const attempt = "0b823418-4079-42e5-88a5-f2b2235c96f2";
const event = { id: "evt_fixture", customer, lease: "9a992f28-6db7-4115-97ba-03aaeef417f1" };
const account = "acct_fixture";
const start = 1800000000;

function fixture(intent = "subscribe_now") {
  const scheduled = intent === "setup_trial";
  const source = { attempt, session: "cs_test_checkout", schedule: scheduled ? "sub_sched_fixture" : null,
    price: "price_month", cents: 300, cycle: "monthly", state: scheduled ? "scheduled" : "awaiting_payment", intent, linked: false };
  const invoice = { id: "in_fixture", livemode: false, customer, status: "paid", collection_method: "charge_automatically",
    currency: "eur", status_transitions: { paid_at: start + 30 }, amount_remaining: 0, amount_due: 300, amount_paid: 300, total: 300,
    parent: { subscription_details: { subscription: "sub_fixture" } }, billing_reason: "subscription_create",
    lines: { has_more: false, data: [{ id: "il_fixture", quantity: 1, currency: "eur", amount: 300,
      parent: { type: "subscription_item_details", subscription_item_details: { subscription_item: "si_fixture", proration: false } },
      pricing: { price_details: { price: "price_month" } }, period: { start, end: start + 31 * 86400 } }] } };
  const subscription = { id: "sub_fixture", livemode: false, customer, status: "active", start_date: start, ended_at: null,
    metadata: scheduled ? {} : { patrigest_attempt: attempt }, schedule: source.schedule,
    items: { has_more: false, data: [{ id: "si_fixture", quantity: 1, price: { id: source.price, livemode: false, currency: "eur",
      unit_amount: 300, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } } }] } };
  const paymentRow = { status: "paid", livemode: false, invoice: invoice.id, currency: "eur", amount_paid: 300,
    payment: { type: "payment_intent", payment_intent: "pi_fixture" } };
  const payment = { id: "pi_fixture", latest_charge: "ch_fixture", status: "succeeded", amount_received: 300, currency: "eur", customer, livemode: false };
  const charge = { id: "ch_fixture", livemode: false, customer, payment_intent: payment.id, paid: true, captured: true,
    amount_captured: 300, amount_refunded: 0, currency: "eur" };
  const stripe = {
    subscriptions: { retrieve: async () => subscription },
    subscriptionSchedules: { retrieve: async () => ({
      id: source.schedule, subscription: subscription.id, customer, livemode: false, metadata: { patrigest_attempt: attempt },
    }) },
    checkout: { sessions: { retrieve: async () => ({
      id: source.session, livemode: false, mode: "subscription", status: "complete", client_reference_id: attempt,
      metadata: { patrigest_attempt: attempt }, customer, subscription: subscription.id,
    }) } },
    invoicePayments: { list: async () => ({ has_more: false, data: [paymentRow] }) },
    paymentIntents: { retrieve: async () => payment },
    charges: { retrieve: async () => charge },
  };
  const calls = [];
  const admin = { async rpc(name, args) {
    calls.push([name, args]);
    return { data: name === "get_test_billing_contract_source" ? source : "applied" };
  } };
  return { admin, stripe, invoice, subscription, payment, charge, paymentRow, calls,
    run: () => verifyAndProjectPaidInvoice(admin, stripe, account, event, invoice) };
}

for (const intent of ["subscribe_now", "setup_trial"]) {
  test(`relit la preuve du paiement ${intent} et transmet le prix et la période de la ligne`, async () => {
    const f = fixture(intent);
    assert.equal(await f.run(), "APPLIED");
    const [rpc, args] = f.calls[1];
    assert.equal(rpc, "project_test_stripe_invoice");
    assert.equal(args.p_lease, event.lease);
    assert.equal(args.p_proof.attempt, attempt);
    assert.equal(args.p_proof.cents, 300);
    assert.equal(args.p_proof.payment, "pi_fixture");
    assert.equal(args.p_proof.from, new Date(start * 1000).toISOString());
    assert.equal(args.p_proof.until, new Date((start + 31 * 86400) * 1000).toISOString());
  });
}

test("n’écrit aucun droit sur une facture ouverte, un paiement hors Stripe ou une charge non admissible", async () => {
  for (const change of [
    f => { f.invoice.status = "open"; },
    f => { f.invoice.amount_paid = 0; },
    f => { f.paymentRow.payment.type = "payment_record"; },
    f => { f.payment.status = "requires_payment_method"; },
    f => { f.charge.amount_refunded = 1; },
    f => { f.charge.customer = "cus_wrong"; },
    f => { f.charge.livemode = true; },
  ]) {
    const f = fixture();
    change(f);
    assert.equal(await f.run(), "PAYMENT_NOT_ADMISSIBLE");
    assert.equal(f.calls.some(([rpc]) => rpc === "project_test_stripe_invoice"), false);
  }
});

test("un statut commercial Stripe actif ne suffit pas et une ancienne facture ne rouvre aucun contrat annulé", async () => {
  const f = fixture();
  await publishObservedSubscription(f.admin, account, event.id, event.lease, f.subscription);
  assert.deepEqual(f.calls.map(([rpc]) => rpc), ["observe_test_stripe_subscription"]);
  f.subscription.status = "canceled";
  assert.equal(await f.run(), "CONTRACT_NOT_ADMISSIBLE");
  assert.equal(f.calls.length, 1);
});

test("identifie un litige sur le premier paiement sans créer de période payée", async () => {
  const f = fixture();
  f.charge.disputed = true;
  assert.equal(await f.run(), "PAYMENT_DISPUTED");
  assert.deepEqual(f.calls.map(([rpc]) => rpc), ["get_test_billing_contract_source"]);
});

test("isole un client étranger et laisse une facture désordonnée en reprise", async () => {
  const f = fixture();
  f.subscription.customer = "cus_wrong";
  assert.equal(await f.run(), "CONTRACT_NOT_ADMISSIBLE");
  assert.equal(f.calls.length, 0);
  f.subscription.customer = customer;
  f.admin.rpc = async name => ({ data: name === "get_test_billing_contract_source"
    ? { attempt, price: "price_month", cents: 300, cycle: "monthly", state: "completed", intent: "subscribe_now", session: "cs_test_checkout",
      schedule: null, linked: true }
    : "period_not_contiguous" });
  await assert.rejects(f.run, /BILLING_ORDER_PENDING/);
});

test("l’exception du scheduler est exacte et les factures restent accessibles en suspension", () => {
  assert.equal(isStripeScheduledRecovery("/api/stripe/recovery", "GET"), true);
  assert.equal(isStripeScheduledRecovery("/api/stripe/recovery", "POST"), false);
  assert.equal(isStripeScheduledRecovery("/api/stripe/recovery/extension", "GET"), false);
  assert.equal(isSuspendedApplicationRoute("/parametres/compte", "factures", null, true), false);
  assert.equal(isSuspendedApplicationRoute("/dossiers", null, null, true), true);
});

test("le portail Test impose la résiliation à terme et les liens Stripe restent sur leurs hôtes autorisés", () => {
  const portal = {
    active: true, livemode: false, features: {
      subscription_update: { enabled: false }, subscription_cancel: { enabled: true, mode: "at_period_end" },
      invoice_history: { enabled: true }, payment_method_update: { enabled: true },
      customer_update: { enabled: true, allowed_updates: ["name", "address", "tax_id"] },
    },
  };
  assert.equal(isAllowedTestPortal(portal), true);
  assert.equal(isAllowedTestPortal({ ...portal, livemode: true }), false);
  portal.features.subscription_cancel.mode = "immediately";
  assert.equal(isAllowedTestPortal(portal), false);
  assert.ok(stripeBillingLink("https://billing.stripe.com/p/session", ["billing.stripe.com"]));
  assert.ok(stripeBillingLink("https://pay.stripe.com/receipts/example", ["pay.stripe.com"]));
  assert.equal(stripeBillingLink("https://billing.stripe.com.invalid/redirect", ["billing.stripe.com"]), null);
  assert.equal(stripeBillingLink("http://billing.stripe.com/p/session", ["billing.stripe.com"]), null);
});
