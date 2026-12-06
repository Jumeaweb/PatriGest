import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { COMMERCIAL_PRICING_PLANS, PRICING_PLANS } from "../../lib/pricing.ts";
import { resumeScheduledRenewal } from "./renewal-resumption.ts";
import { inspectLiveReadiness, parseLiveReadinessInput } from "../../../scripts/maintenance/check-stripe-live-readiness.mjs";

const source = path => readFileSync(new URL(path, import.meta.url), "utf8");

test("seul Essentiel est proposé, les deux autres offres restent au référentiel", () => {
  assert.deepEqual(COMMERCIAL_PRICING_PLANS.map(row => [row.id, row.monthlyPrice, row.annualPrice]), [["essential", 3, 30]]);
  assert.ok(PRICING_PLANS.some(row => row.name === "Confort"));
  assert.ok(PRICING_PLANS.some(row => row.name === "Premium"));
  const form = source("../account/components/account-checkout-form.tsx");
  assert.doesNotMatch(form, /offer\.cycles\[0\]/);
  assert.match(form, /disabled=\{pending \|\| !cycle\}/);
});

test("l’entrée publique donne accès à la résiliation du compte authentifié", () => {
  assert.match(source("../../components/marketing/public-footer.tsx"), /href="\/resilier-mon-abonnement">Résilier mon abonnement/);
  assert.match(source("../../app/resilier-mon-abonnement/page.tsx"), /href="\/parametres\/compte\?vue=resiliation"/);
});

const consent = { customer: "cus_fixture", cancelAt: 2000, cycle: "monthly", cents: 300 };
const contract = {
  id: "sub_fixture", customer: consent.customer, livemode: false, status: "active",
  ended_at: null, schedule: null, pending_update: null, cancel_at: 2000, cancel_at_period_end: true,
  collection_method: "charge_automatically",
  items: { has_more: false, data: [{ quantity: 1, current_period_end: 2000,
    price: { id: "price_monthly", livemode: false, unit_amount: 300, currency: "eur", recurring: { interval: "month", interval_count: 1 } },
  }] },
};

test("annuler la résiliation ne change ni le prix ni la période et ne crée aucune facture", async () => {
  const calls = [];
  const resumed = { ...contract, cancel_at_period_end: false, cancel_at: null };
  const subscriptions = {
    list: async query => {
      assert.deepEqual(query, { customer: consent.customer, status: "active", limit: 2 });
      return { has_more: false, data: [calls.length ? resumed : contract] };
    },
    update: async (...args) => { calls.push(args); return resumed; },
  };
  assert.equal(await resumeScheduledRenewal(subscriptions, consent, () => 1800), true);
  assert.equal(await resumeScheduledRenewal(subscriptions, consent, () => 1801), true);
  assert.deepEqual(calls, [["sub_fixture", { cancel_at_period_end: false, proration_behavior: "none" }]]);
});

test("la reprise refuse une échéance passée, un compte tiers, un contrat Live ou une planification concurrente", async () => {
  const rows = [
    { ...contract, customer: "cus_other" }, { ...contract, livemode: true },
    { ...contract, schedule: "sub_sched_other" }, { ...contract, cancel_at: 1999 },
    { ...contract, status: "past_due" },
  ];
  for (const data of [[], [contract, contract], ...rows.map(row => [row])]) {
    const subscriptions = { list: async () => ({ has_more: false, data }), update: async () => assert.fail("écriture hors périmètre") };
    assert.equal(await resumeScheduledRenewal(subscriptions, consent, () => 1800), false);
  }
  assert.equal(await resumeScheduledRenewal({
    list: async () => ({ has_more: false, data: [contract] }), update: async () => assert.fail("écriture après échéance"),
  }, consent, () => 2000), false);
});

const liveEnv = {
  STRIPE_LIVE_SECRET_KEY: "sk_live_fixture", STRIPE_LIVE_ACCOUNT_ID: "acct_fixture", STRIPE_LIVE_ESSENTIAL_PRODUCT_ID: "prod_fixture",
  STRIPE_LIVE_ESSENTIAL_MONTHLY_PRICE_ID: "price_monthly", STRIPE_LIVE_ESSENTIAL_ANNUAL_PRICE_ID: "price_annual",
  STRIPE_LIVE_PORTAL_CONFIGURATION_ID: "bpc_fixture",
};
const config = parseLiveReadinessInput(liveEnv);
const provider = ({ live = true, annual = 3000, updates = false } = {}) => ({
  accounts: { retrieveCurrent: async () => ({ id: config.account }) },
  products: { retrieve: async id => ({ id, active: true, livemode: live }) },
  prices: { retrieve: async id => ({ id, livemode: live, active: true, product: config.product, currency: "eur", type: "recurring",
    billing_scheme: "per_unit", unit_amount: id === config.monthly ? 300 : annual,
    recurring: { interval: id === config.monthly ? "month" : "year", interval_count: 1, usage_type: "licensed" } }) },
  billingPortal: { configurations: { retrieve: async id => ({
    id, livemode: live, active: true, login_page: { enabled: false }, features: {
      subscription_update: { enabled: updates }, subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
      invoice_history: { enabled: true }, payment_method_update: { enabled: true }, customer_update: { allowed_updates: ["name"] },
    },
  }) } },
});

test("le précontrôle Live refuse une clé Test, des objets Test et une modification immédiate via portail", async () => {
  assert.throws(() => parseLiveReadinessInput({ ...liveEnv, STRIPE_LIVE_SECRET_KEY: "sk_test_fixture" }), /LIVE_CONFIGURATION_INVALID/);
  assert.throws(() => parseLiveReadinessInput({ ...liveEnv, STRIPE_LIVE_ESSENTIAL_ANNUAL_PRICE_ID: config.monthly }), /LIVE_CONFIGURATION_INVALID/);
  await assert.rejects(inspectLiveReadiness(provider({ live: false }), config), /LIVE_PRODUCT_MISMATCH/);
  await assert.rejects(inspectLiveReadiness(provider({ annual: 2999 }), config), /LIVE_PRICE_MISMATCH/);
  await assert.rejects(inspectLiveReadiness(provider({ updates: true }), config), /LIVE_PORTAL_MISMATCH/);
  assert.deepEqual(await inspectLiveReadiness(provider(), config),
    { account: "confirmed", prices: "confirmed", portal: "confirmed", endpoint: "not_supplied" });
});
