import assert from "node:assert/strict";
import test from "node:test";
import { inspectStripePaymentIncident } from "./stripe-payment-incidents.ts";
import { resolveStripeEventRecord } from "./stripe-test-webhook.ts";
import { inspectErasureStripeCustomer } from "./lifecycle-erasure-review.ts";

const charge = {
  id: "ch_Fixture", livemode: false, paid: true, captured: true, customer: "cus_Fixture",
  payment_intent: "pi_Fixture", amount_captured: 300, amount_refunded: 50, currency: "eur",
};
const dispute = { id: "du_Fixture", livemode: false, status: "needs_response", charge: charge.id, payment_intent: charge.payment_intent,
  amount: 250, reason: "fraudulent", evidence_details: { due_by: 1800000000 } };
const provider = {
  accounts: { retrieveCurrent: async () => ({ id: "acct_Fixture" }) },
  charges: { retrieve: async () => charge },
  disputes: { retrieve: async () => dispute },
  refunds: { list: async () => ({ has_more: false, data: [
    { charge: charge.id, payment_intent: charge.payment_intent, status: "succeeded", amount: 50, currency: "eur" },
    { charge: charge.id, payment_intent: charge.payment_intent, status: "pending", amount: 250, currency: "eur" },
  ] }) },
};

test("relit le remboursement et cloisonne la preuve au client lié", async () => {
  const result = await inspectStripePaymentIncident(provider, charge.id, "cus_Fixture");
  assert.deepEqual(result, { customer: charge.customer, intent: charge.payment_intent, kind: "refund",
    status: "refund", refunded: 50, captured: 300, amount: 50, reason: null, stripeStatus: "succeeded", replyBy: null });
  assert.equal(await inspectStripePaymentIncident(provider, charge.id, "cus_Autre"), null);
});

test("le litige Stripe sans champ customer est lié via la charge vérifiée", async () => {
  const event = {
    id: "evt_Fixture", livemode: false, type: "charge.dispute.created", api_version: "2026-10-28.endive",
    account: "acct_Fixture", created: 1800000000, data: { object: { id: dispute.id } },
  };
  assert.equal((await resolveStripeEventRecord(event, event.account, provider)).customer, charge.customer);
  await assert.rejects(() => resolveStripeEventRecord({ ...event, livemode: true }, event.account, provider), /CONTEXT_REJECTED/);
  assert.equal(await inspectStripePaymentIncident({
    ...provider, charges: { retrieve: async () => ({ ...charge, payment_intent: "pi_Other" }) },
  }, dispute.id), null);
});

test("la relecture distingue litige ouvert, gagné, perdu et signalement de fraude", async () => {
  for (const [status, reason, expected] of [
    ["needs_response", "general", "open"], ["won", "fraudulent", "won"],
    ["lost", "general", "lost"], ["under_review", "fraudulent", "fraud"],
  ]) {
    const snapshot = await inspectStripePaymentIncident({
      ...provider, disputes: { retrieve: async () => ({ ...dispute, status, reason }) },
    }, dispute.id);
    assert.equal(snapshot.status, expected);
    assert.equal(snapshot.amount, 250);
    assert.equal(snapshot.reason, reason);
    assert.equal(snapshot.stripeStatus, status);
    assert.equal(snapshot.replyBy, new Date(1800000000000).toISOString());
  }
});

test("le précontrôle de suppression bloque Stripe indisponible, paiement non rapproché et abonnement actif", async () => {
  const page = (data = []) => ({ data, has_more: false });
  const subject = { account: "acct_Fixture", mode: "test", customer: "cus_Fixture", acceptedInvoices: ["in_Verified"] };
  const billing = {
    ...provider, subscriptions: { list: async () => page() }, subscriptionSchedules: { list: async () => page() },
    checkout: { sessions: { list: async () => page() } }, invoices: { list: async () => page() }, charges: { list: async () => page() },
  };
  assert.equal(await inspectErasureStripeCustomer(billing, subject), "clear");
  assert.equal(await inspectErasureStripeCustomer(billing, { ...subject, mode: "live" }), "provider_scope");
  assert.equal(await inspectErasureStripeCustomer({
    ...billing, invoices: { list: async () => { throw Error("timeout"); } },
  }, subject), "unavailable");
  assert.equal(await inspectErasureStripeCustomer({
    ...billing, invoices: { list: async () => page([{ livemode: false, customer: subject.customer, status: "paid", amount_paid: 300, id: "in_Unknown" }]) },
  }, subject), "unsettled_payment");
  assert.equal(await inspectErasureStripeCustomer({
    ...billing, subscriptions: { list: async () => page([{ livemode: false, customer: subject.customer, status: "past_due" }]) },
  }, subject), "active_contract");
});
