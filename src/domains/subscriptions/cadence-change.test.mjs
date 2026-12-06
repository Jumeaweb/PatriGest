import assert from "node:assert/strict";
import test from "node:test";
import { scheduleCadenceChange } from "./cadence-change.ts";
import { cancelScheduledCadence } from "./cadence-cancellation.ts";

function fixture(cycle) {
  const change = { id: "099a0f4e-9af7-4a56-a452-1911c9df0299", customer: "cus_fixture", subscription: "sub_fixture",
    oldPrice: cycle === "annual" ? "price_month" : "price_year", newPrice: cycle === "annual" ? "price_year" : "price_month",
    cycle, cents: cycle === "annual" ? 3000 : 300, effective: 2000, schedule: null, originSchedule: null, attempt: null };
  const phases = [{ start_date: 1000, end_date: 2000, items: [{ price: change.oldPrice, quantity: 1 }],
    add_invoice_items: [], trial_end: null }];
  const subscription = { id: change.subscription, customer: change.customer, livemode: false, status: "active", ended_at: null,
    cancel_at: null, cancel_at_period_end: false, collection_method: "charge_automatically", discounts: [], automatic_tax: { enabled: false },
    items: { has_more: false, data: [{ quantity: 1, discounts: [], current_period_start: 1000, current_period_end: 2000,
      price: { id: change.oldPrice, livemode: false, currency: "eur" } }] }, schedule: null, default_payment_method: "pm_fixture" };
  const base = { id: "sub_sched_fixture", status: "active", end_behavior: "release", livemode: false, subscription: change.subscription,
    customer: change.customer, current_phase: { start_date: 1000 }, metadata: {}, phases };
  const operations = [];
  let providerSchedule = base;
  const stripe = { subscriptions: { retrieve: async () => subscription },
    prices: { retrieve: async () => ({ id: change.newPrice, livemode: false, active: true, currency: "eur", unit_amount: change.cents,
      billing_scheme: "per_unit", recurring: { interval: cycle === "annual" ? "year" : "month", interval_count: 1, usage_type: "licensed" } }) },
    subscriptionSchedules: {
      create: async (params, options) => {
        operations.push(["create", params, options]);
        subscription.schedule = base.id;
        return base;
      },
      retrieve: async () => providerSchedule,
      update: async (id, params, options) => {
        operations.push(["update", id, params, options]);
        providerSchedule = { ...base, end_behavior: params.end_behavior, metadata: { ...providerSchedule.metadata, ...params.metadata },
          phases: params.phases.map((phase, index) => ({ add_invoice_items: [], trial_end: null,
            ...phase, end_date: index === 1 ? change.effective + 10000 : phase.end_date })) };
        subscription.cancel_at = params.end_behavior === "cancel" ? change.effective : null;
        return providerSchedule;
      },
    } };
  const bind = async (id, confirmed) => {
    operations.push(["bind", id, confirmed]);
    change.schedule = id;
    return true;
  };
  return { change, subscription, base, stripe, bind, operations,
    run: () => scheduleCadenceChange(stripe, change, bind, () => 1800) };
}

for (const cycle of ["annual", "monthly"]) {
  test("programme à échéance sans prorata vers " + cycle + " et relit le résultat sans rejouer", async () => {
    const f = fixture(cycle);
    assert.equal(await f.run(), true);
    assert.deepEqual(f.operations.map(([name]) => name), ["create", "bind", "update", "bind"]);
    const [, , update, options] = f.operations[2];
    assert.match(options.idempotencyKey, /^patrigest-cadence-update-/);
    assert.equal(update.proration_behavior, "none");
    assert.equal(update.end_behavior, "release");
    assert.equal(update.phases[0].end_date, f.change.effective);
    assert.equal(update.phases[0].items[0].price, f.change.oldPrice);
    assert.equal(update.phases[1].start_date, f.change.effective);
    assert.equal(update.phases[1].items[0].price, f.change.newPrice);
    assert.equal(update.phases[1].proration_behavior, "none");
    assert.equal(update.phases[1].billing_cycle_anchor, "phase_start");
    assert.deepEqual(update.phases[1].duration, { interval: cycle === "annual" ? "year" : "month", interval_count: 1 });
    assert.equal(await f.run(), true);
    assert.deepEqual(f.operations.slice(4), [["bind", f.base.id, true]]);
  });
}

test("refuse la résiliation prévue, le mode Live et tout calendrier tiers", async () => {
  for (const apply of [
    f => { f.subscription.cancel_at_period_end = true; },
    f => { f.subscription.livemode = true; },
    f => { f.subscription.schedule = "sub_sched_foreign"; },
  ]) {
    const f = fixture("annual");
    apply(f);
    assert.equal(await f.run(), false);
    assert.equal(f.operations.some(([name]) => name === "bind" || name === "update"), false);
  }
});

test("une liaison SQL refusée empêche toute modification de phase Stripe", async () => {
  const f = fixture("annual");
  assert.equal(await scheduleCadenceChange(f.stripe, f.change, async () => false, () => 1800), false);
  assert.deepEqual(f.operations.map(([name]) => name), ["create"]);
});

test("ajoute la phase au calendrier d’essai connu, sans déplacer sa phase payée", async () => {
  const f = fixture("annual");
  f.change.originSchedule = f.base.id;
  f.subscription.schedule = f.base.id;
  f.change.attempt = "22f85993-674b-4ead-a1fd-27ca5b925ca0";
  f.base.metadata.patrigest_attempt = f.change.attempt;
  assert.equal(await f.run(), true);
  assert.deepEqual(f.operations.map(([name]) => name), ["bind", "update", "bind"]);
});

test("la résiliation retire la phase future et une reprise rétablit uniquement l’ancien tarif", async () => {
  const f = fixture("annual");
  assert.equal(await f.run(), true);
  const consent = { ...f.change, price: f.change.oldPrice, target: f.change.newPrice };
  assert.equal(await cancelScheduledCadence(f.stripe, consent, false, () => 1800), true);
  assert.equal(await cancelScheduledCadence(f.stripe, consent, false, () => 1800), true);
  assert.equal(await cancelScheduledCadence(f.stripe, consent, false, () => 1800, "resume"), true);
  assert.equal(await cancelScheduledCadence(f.stripe, consent, false, () => 1800, "resume"), true);
  const updates = f.operations.filter(([action]) => action === "update");
  assert.equal(updates.length, 3);
  for (const [, , update] of updates.slice(1)) {
    assert.equal(update.phases.length, 1);
    assert.equal(update.phases[0].end_date, f.change.effective);
    assert.equal(update.phases[0].items[0].price, f.change.oldPrice);
    assert.equal(update.proration_behavior, "none");
  }
  assert.equal(updates[1][2].end_behavior, "cancel");
  assert.equal(updates[2][2].end_behavior, "release");
});

test("la résiliation refuse un calendrier tiers ou une échéance déjà atteinte", async () => {
  const f = fixture("annual");
  assert.equal(await f.run(), true);
  const consent = { ...f.change, price: f.change.oldPrice, target: f.change.newPrice };
  assert.equal(await cancelScheduledCadence(f.stripe, { ...consent, id: "foreign" }, false, () => 1800), false);
  assert.equal(await cancelScheduledCadence(f.stripe, consent, false, () => f.change.effective), false);
  assert.equal(f.operations.filter(([action]) => action === "update").length, 1);
});
