import assert from "node:assert/strict";
import test from "node:test";
import { processTestTrialSchedule } from "./trial-schedule.ts";

const now = Date.UTC(2026, 11, 3);
const clock = () => now;
const account = "acct_fixture";
const attempt = "0b823418-4079-42e5-88a5-f2b2235c96f2";
const lease = "9a992f28-6db7-4115-97ba-03aaeef417f1";
const owner = "81a7a5a9-9f4e-45c1-b40a-9c832d110490";
const target = { owner, attempt };
const work = {
  status: "claimed", id: attempt, lease, customer: "cus_fixture", setup: "seti_fixture", session: "cs_test_fixture",
  price: "price_fixture", cycle: "monthly", start: now / 1000 + 86400, schedule: null, firstRequest: null, paymentMethod: null,
  mayCancel: true,
};
const metadata = { patrigest_attempt: attempt };

function fixture(changes = {}) {
  const command = { ...work, ...changes };
  const calls = [];
  const methods = [];
  const schedule = {
    id: "sub_sched_fixture", status: "not_started", subscription: null, customer: work.customer, livemode: false,
    canceled_at: null, metadata, end_behavior: "release",
    default_settings: { collection_method: "charge_automatically", default_payment_method: "pm_fixture" },
    phases: [{
      start_date: command.start, trial_end: null, items: [{ price: command.price, quantity: 1 }],
      collection_method: null, default_payment_method: null,
    }],
  };
  const admin = { async rpc(name, args) {
    calls.push([name, args]);
    return { data: name === "claim_test_trial_schedule" ? command : true };
  } };
  const provider = {
    accounts: { retrieveCurrent: async () => ({ id: account }) },
    checkout: { sessions: { retrieve: async () => ({
      id: work.session, mode: "setup", status: "complete", customer: work.customer, livemode: false,
      client_reference_id: attempt, setup_intent: work.setup, metadata,
    }) } },
    setupIntents: { retrieve: async () => ({
      id: work.setup, status: "succeeded", usage: "off_session", customer: work.customer, livemode: false,
      payment_method: "pm_fixture", metadata,
    }) },
    paymentMethods: { retrieve: async () => ({ id: "pm_fixture", customer: work.customer, type: "card", livemode: false }) },
    prices: { retrieve: async () => ({
      id: work.price, active: true, livemode: false, currency: "eur", billing_scheme: "per_unit",
      unit_amount: command.cycle === "monthly" ? 300 : 3000,
      recurring: { interval: command.cycle === "monthly" ? "month" : "year", interval_count: 1, usage_type: "licensed" },
    }) },
    subscriptions: { list: async () => ({ data: [], has_more: false }) },
    subscriptionSchedules: {
      list: async () => ({ data: [], has_more: false }), retrieve: async () => schedule,
      create: async (params, options) => { methods.push(["create", params, options]); return schedule; },
      cancel: async (id, params, options) => {
        methods.push(["cancel", id, params, options]);
        return { ...schedule, status: "canceled", canceled_at: now / 1000 };
      },
    },
  };
  const run = (action = "plan", id = target, getTime = clock) =>
    processTestTrialSchedule(admin, provider, account, action, id, getTime);
  return { admin, calls, command, methods, provider, run, schedule };
}

for (const [cycle, interval] of [["monthly", "month"], ["annual", "year"]]) {
  test(`planifie Essentiel ${cycle} à l’échéance vérifiée avec une seule phase et renouvellement`, async () => {
    const f = fixture({ cycle });
    assert.equal(await f.run("plan", { event: "evt_setup" }), "scheduled");
    assert.deepEqual(f.calls[0][1], { p_account: account, p_action: "plan", p_event: "evt_setup" });
    assert.deepEqual(f.calls[1], ["authorize_test_trial_schedule_create", {
      p_account: account, p_attempt: attempt, p_lease: lease, p_method: "pm_fixture",
    }]);
    assert.deepEqual(f.methods, [["create", {
      customer: work.customer, start_date: work.start, end_behavior: "release",
      default_settings: { collection_method: "charge_automatically", default_payment_method: "pm_fixture" },
      phases: [{ items: [{ price: work.price, quantity: 1 }], duration: { interval, interval_count: 1 }, proration_behavior: "none" }],
      metadata,
    }, { idempotencyKey: `patrigest-trial-plan-${attempt}`, maxNetworkRetries: 0 }]]);
    assert.equal(f.calls[2][1].p_outcome, "scheduled");
  });
}

test("refuse les tentatives non autorisées, incomplètes ou concurrentes avant les écritures Stripe", async () => {
  for (const [change, expected] of [[{ status: "busy" }, "busy"], [{ status: "consent" }, "consent"],
    [{ status: "done" }, "done"], [{ setup: null }, "verification"]]) {
    const f = fixture(change);
    assert.equal(await f.run(), expected);
    assert.deepEqual(f.methods, []);
  }
  const f = fixture();
  f.admin.rpc = async () => ({ data: null });
  assert.equal(await f.run(), "unavailable");
  assert.deepEqual(f.methods, []);
});

test("refuse un tarif, une devise, un moyen de paiement, un contexte ou un abonnement incompatible", async () => {
  for (const invalidate of [
    f => { f.provider.prices.retrieve = async () => ({ currency: "usd", unit_amount: 999 }); },
    f => { f.provider.paymentMethods.retrieve = async () => ({ id: "pm_fixture", customer: "cus_other", type: "card", livemode: false }); },
    f => { f.provider.accounts.retrieveCurrent = async () => ({ id: "acct_foreign" }); },
    f => { f.provider.subscriptions.list = async () => ({ data: [{ status: "active" }], has_more: false }); },
    f => { f.provider.subscriptionSchedules.list = async () => ({ data: [{ id: "sub_sched_other", status: "not_started" }], has_more: false }); },
  ]) {
    const f = fixture();
    invalidate(f);
    assert.equal(await f.run(), "verification");
    assert.deepEqual(f.methods, []);
    assert.equal(f.calls.length, 2);
  }
});

test("récupère un calendrier après perte de réponse sans refaire la création", async () => {
  const f = fixture();
  const firstCreate = f.provider.subscriptionSchedules.create;
  f.provider.subscriptionSchedules.create = async (...args) => { await firstCreate(...args); throw new Error("timeout"); };
  assert.equal(await f.run(), "verification");
  Object.assign(f.command, { firstRequest: new Date(now).toISOString(), paymentMethod: "pm_fixture" });
  f.provider.subscriptionSchedules.list = async () => ({ data: [f.schedule], has_more: false });
  assert.equal(await f.run(), "scheduled");
  assert.equal(f.methods.length, 1);
  assert.equal(f.calls.at(-1)[1].p_schedule, f.schedule.id);
});

test("ne crée rien après J30, dans la fenêtre de sécurité ou après expiration de la clé Stripe", async () => {
  for (const [override, expected] of [[{ start: now / 1000 - 1 }, "elapsed"], [{ start: now / 1000 + 5 }, "elapsed"],
    [{ firstRequest: new Date(now - 24 * 60 * 60_000).toISOString(), paymentMethod: "pm_fixture" }, "verification"]]) {
    const f = fixture(override);
    assert.equal(await f.run(), expected);
    assert.deepEqual(f.methods, []);
  }
});

test("confirme l’annulation avant échéance, reprend la réponse perdue et reporte un calendrier démarré dont le contrat manque", async () => {
  const f = fixture({ schedule: "sub_sched_fixture" });
  assert.equal(await f.run("cancel"), "canceled");
  assert.deepEqual(f.methods, [["cancel", f.schedule.id, { invoice_now: false, prorate: false }, {
    idempotencyKey: `patrigest-trial-cancel-${attempt}`, maxNetworkRetries: 0,
  }]]);
  f.schedule.status = "canceled";
  f.schedule.canceled_at = now / 1000;
  assert.equal(await f.run("cancel", target, () => f.command.start * 1000 + 1), "canceled");
  f.schedule.status = "active";
  assert.equal(await f.run("cancel"), "accepted");
  assert.equal(f.methods.length, 1);
  f.schedule.customer = "cus_foreign";
  assert.equal(await f.run("cancel"), "accepted");
  assert.equal(f.methods.length, 1);
  const late = fixture({ schedule: "sub_sched_fixture", mayCancel: false });
  assert.equal(await late.run("cancel"), "accepted");
  assert.deepEqual(late.methods, []);
});

test("arrête le contrat démarré, rembourse la première charge et reconnaît le rejeu", async () => {
  const f = fixture({ schedule: "sub_sched_fixture", start: now / 1000 - 20 });
  const subscription = "sub_fixture";
  const subscriptionSnapshot = { id: subscription, livemode: false, customer: work.customer,
    status: "active", items: { has_more: false, data: [{ price: { id: work.price } }] } };
  Object.assign(f.schedule, { status: "active", subscription });
  f.provider.subscriptions.retrieve = async () => subscriptionSnapshot;
  f.provider.subscriptionSchedules.cancel = async (id, params, options) => {
    f.methods.push(["cancel", id, params, options]);
    Object.assign(f.schedule, { status: "canceled", subscription: null });
    subscriptionSnapshot.status = "canceled";
    return f.schedule;
  };
  f.provider.invoices = { list: async () => ({ has_more: false, data: [{
    id: "in_fixture", livemode: false, customer: work.customer, currency: "eur", status: "paid",
    billing_reason: "subscription_create", amount_paid: 300, amount_due: 300,
    parent: { subscription_details: { subscription } },
    lines: { has_more: false, data: [{ pricing: { price_details: { price: work.price } } }] },
  }] }) };
  f.provider.invoicePayments = { list: async () => ({ has_more: false, data: [{
    status: "paid", livemode: false, invoice: "in_fixture", currency: "eur", amount_paid: 300,
    payment: { type: "payment_intent", payment_intent: "pi_fixture" },
  }] }) };
  f.provider.paymentIntents = { retrieve: async () => ({ id: "pi_fixture", status: "succeeded", livemode: false,
    customer: work.customer, currency: "eur", amount_received: 300, latest_charge: "ch_fixture" }) };
  let refunded = false;
  const refund = { charge: "ch_fixture", currency: "eur", amount: 300, status: "succeeded" };
  f.provider.charges = { retrieve: async () => ({ id: "ch_fixture", status: "succeeded", livemode: false,
    customer: work.customer, currency: "eur", amount_captured: 300, payment_intent: "pi_fixture",
    disputed: false, amount_refunded: refunded ? 300 : 0 }) };
  f.provider.refunds = {
    list: async () => ({ has_more: false, data: refunded ? [refund] : [] }),
    create: async (params, options) => {
      f.methods.push(["refund", params, options]);
      refunded = true;
      throw new Error("response lost after Stripe accepted");
    },
  };
  assert.equal(await f.run("cancel"), "accepted");
  assert.equal(f.calls.at(-1)[1].p_outcome, "verification");
  f.command.cancelSubscription = subscription;
  assert.equal(await f.run("cancel"), "refunded");
  assert.equal(f.calls.at(-1)[1].p_outcome, "refunded");
  assert.equal(f.methods.length, 2);
  assert.equal(f.methods[1][1].amount, 300);
  assert.match(f.methods[1][2].idempotencyKey, /^patrigest-trial-refund-/);
});
