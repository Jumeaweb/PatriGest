import Stripe from "stripe";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { stripeApiVersion } from "../../src/domains/subscriptions/stripe-mode.ts";
import { validateCheckoutPrice } from "../../src/domains/subscriptions/checkout.ts";
import { scheduleCadenceChange } from "../../src/domains/subscriptions/cadence-change.ts";
import { cancelScheduledCadence } from "../../src/domains/subscriptions/cadence-cancellation.ts";
import { resumeScheduledRenewal } from "../../src/domains/subscriptions/renewal-resumption.ts";
import { verifyAndProjectPaidInvoice } from "../../src/domains/subscriptions/stripe-test-billing.ts";

const key = process.env.PAT09_STRIPE_TEST_KEY;
const account = process.env.PAT09_STRIPE_TEST_ACCOUNT;
const price = { monthly: process.env.PAT09_STRIPE_TEST_MONTHLY_PRICE, annual: process.env.PAT09_STRIPE_TEST_ANNUAL_PRICE };
const run = process.env.PAT09_RUN;
const start = Number(process.env.PAT09_FROZEN_AT);

function requireCheck(result, code) {
  if (!result) throw new Error(code);
}
const ref = value => typeof value === "string" ? value : value?.id;
const pause = process.env.PAT09_PREFLIGHT === "true";

async function advance(stripe, clockId, at, options) {
  let clock = await stripe.testHelpers.testClocks.retrieve(clockId);
  requireCheck(clock.livemode === false && clock.id === clockId, "UNEXPECTED_TEST_CLOCK");
  if (clock.frozen_time < at && clock.status === "ready") {
    await stripe.testHelpers.testClocks.advance(clockId, { frozen_time: at }, options);
  }
  for (let k = 0; k < 100; k++) {
    clock = await stripe.testHelpers.testClocks.retrieve(clockId);
    requireCheck(clock.livemode === false && clock.status !== "internal_failure", "TEST_CLOCK_FAILED");
    if (clock.status === "ready" && clock.frozen_time >= at) return;
    await sleep(1200);
  }
  throw new Error("TEST_CLOCK_TIMEOUT");
}

async function advanceCadenceClock(stripe, clockId, at, options) {
  let time = (await stripe.testHelpers.testClocks.retrieve(clockId)).frozen_time;
  while (time < at) {
    time = Math.min(at, time + 28 * 86400);
    await advance(stripe, clockId, time, options("advance-" + time));
  }
}

async function fixture(stripe, label, from, to, behavior) {
  const options = action => ({ idempotencyKey: ["pat09", run, label, action].join("-") });
  const externalLabel = "PatriGest 09A " + run + " " + label;
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: start, name: externalLabel }, options("clock"));
  const customer = await stripe.customers.create({ test_clock: clock.id, description: externalLabel,
    metadata: { patrigest_09a: run } }, options("customer"));
  requireCheck(!clock.livemode && !customer.livemode && ref(customer.test_clock) === clock.id
    && customer.metadata.patrigest_09a === run, "FIXTURE_OUT_OF_SCOPE");
  console.log(JSON.stringify({ label, fixture: customer.id, clock: clock.id, step: "fixture" }));

  const good = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id }, options("card"));
  requireCheck(!good.livemode && ref(good.customer) === customer.id, "PAYMENT_METHOD_OUT_OF_SCOPE");
  const sub = await stripe.subscriptions.create({ customer: customer.id, items: [{ price: price[from], quantity: 1 }],
    default_payment_method: good.id, payment_behavior: "error_if_incomplete" }, options("subscription"));
  requireCheck(!sub.livemode && ref(sub.customer) === customer.id && sub.status === "active", "INITIAL_SUBSCRIPTION_NOT_ACTIVE");
  const effective = sub.items.data[0]?.current_period_end;
  requireCheck(effective > start, "MISSING_BOUNDARY");
  const readInvoices = () => stripe.invoices.list({ customer: customer.id, subscription: sub.id, limit: 10 });
  const first = await readInvoices();
  requireCheck(!first.has_more && first.data.length === 1 && first.data[0].status === "paid", "INITIAL_PAYMENT_NOT_PAID");
  if (behavior === "decline") {
    const failing = await stripe.paymentMethods.attach("pm_card_chargeCustomerFail", { customer: customer.id }, options("failing-card"));
    requireCheck(!failing.livemode && ref(failing.customer) === customer.id, "PAYMENT_METHOD_OUT_OF_SCOPE");
    await stripe.subscriptions.update(sub.id, { default_payment_method: failing.id, proration_behavior: "none" }, options("set-decline"));
  }
  if (behavior === "resume") {
    await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true, proration_behavior: "none" }, options("cancel-standalone"));
    requireCheck(await resumeScheduledRenewal(stripe.subscriptions,
      { customer: customer.id, cancelAt: effective, cycle: from, cents: from === "annual" ? 3000 : 300 }, () => start),
    "STANDALONE_RENEWAL_NOT_RESUMED");
    requireCheck((await readInvoices()).data.length === 1, "UNEXPECTED_INVOICE");
    console.log(JSON.stringify({ label, result: "PASS", tested: "resume_standalone" }));
    return;
  }
  // Derived from the fixture only. SQL reservation/projection is qualified separately on the local bench.
  const digest = createHash("sha256").update(sub.id + "-" + run).digest("hex");
  const consentId = digest.slice(0, 8) + "-" + digest.slice(8, 12) + "-4" + digest.slice(13, 16)
    + "-8" + digest.slice(17, 20) + "-" + digest.slice(20, 32);
  const consent = { id: consentId, customer: customer.id, subscription: sub.id,
    oldPrice: price[from], newPrice: price[to], cycle: to, cents: to === "annual" ? 3000 : 300, effective,
    schedule: null, originSchedule: null, attempt: null };
  const bind = async schedule => {
    if (consent.schedule && consent.schedule !== schedule) return false;
    consent.schedule = schedule;
    return true;
  };
  requireCheck(await scheduleCadenceChange(stripe, consent, bind), "CADENCE_NOT_SCHEDULED");
  requireCheck(await scheduleCadenceChange(stripe, consent, bind), "CADENCE_REPLAY_FAILED");
  const current = await stripe.subscriptions.retrieve(sub.id);
  requireCheck((await readInvoices()).data.length === 1 && current.items.data[0].price.id === price[from]
    && current.items.data[0].current_period_end === effective, "IMMEDIATE_BILLING_OR_PERIOD_CHANGED");
  if (behavior === "cancel") {
    const cancellation = { ...consent, price: consent.oldPrice, target: consent.newPrice };
    requireCheck(await cancelScheduledCadence(stripe, cancellation), "CADENCE_CANCELLATION_NOT_CONFIRMED");
    requireCheck(await cancelScheduledCadence(stripe, cancellation), "CADENCE_CANCELLATION_REPLAY_FAILED");
    await advance(stripe, clock.id, effective + 7200, options("advance"));
    const ended = await stripe.subscriptions.retrieve(sub.id);
    requireCheck(ended.status === "canceled" && (await readInvoices()).data.length === 1, "CANCELLATION_GENERATED_A_RENEWAL");
    console.log(JSON.stringify({ label, result: "PASS", tested: "no_new_renewal_after_cancellation" }));
    return;
  }
  await advanceCadenceClock(stripe, clock.id, effective + 7200, options);
  let renewal;
  for (let k = 0; k < 40; k++) {
    const invoices = await readInvoices();
    const matches = invoices.data.filter(i => i.billing_reason === "subscription_cycle" || i.billing_reason === "subscription_update");
    requireCheck(!invoices.has_more && matches.length <= 1, "DUPLICATE_RENEWAL");
    if (matches[0]?.status === (behavior === "decline" ? "open" : "paid")) {
      [renewal] = matches;
      break;
    }
    await sleep(1250);
  }
  requireCheck(renewal && !renewal.livemode && renewal.currency === "eur" && renewal.amount_due === consent.cents
    && renewal.lines.data.length === 1 && !renewal.lines.has_more, "RENEWAL_NOT_VERIFIED");
  const line = renewal.lines.data[0];
  requireCheck(line.period.start === effective && ref(line.pricing?.price_details?.price) === price[to]
    && line.parent?.subscription_item_details?.proration === false, "RENEWAL_PERIOD_OR_PRICE_MISMATCH");
  if (behavior === "decline") {
    requireCheck(renewal.attempted && renewal.amount_paid === 0, "EXPECTED_FAILED_PAYMENT");
    renewal = await stripe.invoices.pay(renewal.id, { payment_method: good.id }, options("retry-payment"));
    requireCheck(renewal.status === "paid" && renewal.amount_paid === consent.cents && (await readInvoices()).data.length === 2,
      "PAYMENT_RECOVERY_NOT_VERIFIED");
  } else {
    requireCheck(renewal.amount_paid === consent.cents && (await readInvoices()).data.length === 2, "UNEXPECTED_AMOUNT_OR_DUPLICATE");
  }
  let observedProof;
  const adapter = { async rpc(name, args) {
    if (name === "get_test_billing_contract_source") return { data: {
      linked: true, attempt: consent.id, session: null, schedule: null, price: consent.oldPrice,
      cycle: from, cents: from === "annual" ? 3000 : 300, state: "completed", intent: "subscribe_now",
      transition: { id: consent.id, schedule: consent.schedule, effective, price: consent.newPrice, cycle: to, cents: consent.cents },
    }, error: null };
    requireCheck(name === "project_test_stripe_invoice" && !observedProof, "UNEXPECTED_PROJECTION_CALL");
    observedProof = args.p_proof;
    return { data: "applied", error: null };
  } };
  const verified = await verifyAndProjectPaidInvoice(adapter, stripe, account,
    { id: "evt_fixture", lease: consent.id, customer: customer.id }, renewal);
  requireCheck(verified === "APPLIED" && observedProof?.invoice === renewal.id && observedProof?.transition === consent.id
    && observedProof?.reason === "renewal" && observedProof?.price === consent.newPrice, "PATRIGEST_PROOF_REJECTED");
  console.log(JSON.stringify({ label, result: "PASS", invoice: renewal.id, reason: renewal.billing_reason,
    checkedAt: new Date(effective * 1000).toISOString(), cents: consent.cents }));
}

try {
  assert.match(key ?? "", /^(sk|rk)_test_[A-Za-z0-9]+$/);
  assert.match(account ?? "", /^acct_[A-Za-z0-9]+$/);
  assert.match(price.monthly ?? "", /^price_[A-Za-z0-9]+$/);
  assert.match(price.annual ?? "", /^price_[A-Za-z0-9]+$/);
  assert.notEqual(price.annual, price.monthly);
  if (!pause) {
    assert.match(run ?? "", /^[0-9a-f]{12}$/);
    assert.ok(Number.isInteger(start) && Math.abs(start - Math.floor(Date.now() / 1000)) < 22 * 3600);
  }
  const stripe = new Stripe(key, { apiVersion: stripeApiVersion, timeout: 5000, maxNetworkRetries: 1 });
  requireCheck((await stripe.accounts.retrieveCurrent()).id === account, "STRIPE_TEST_ACCOUNT_MISMATCH");
  for (const cycle of ["monthly", "annual"]) await validateCheckoutPrice(stripe, { stripePrice: price[cycle], cycle });
  if (pause) {
    console.log(JSON.stringify({ result: "PASS", checked: "test_account_and_prices" }));
  } else {
    const scenarios = [["mensuel-annuel", "monthly", "annual"], ["annuel-mensuel", "annual", "monthly"],
      ["echec-et-reprise", "monthly", "annual", "decline"], ["resiliation", "monthly", "annual", "cancel"],
      ["reprise-renouvellement", "monthly", "annual", "resume"]];
    const selected = process.argv[2] ? scenarios.filter(([label]) => label === process.argv[2]) : scenarios;
    requireCheck(selected.length > 0, "UNKNOWN_SCENARIO");
    for (const values of selected) {
      try {
        await fixture(stripe, ...values);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        console.error(JSON.stringify({ label: values[0], result: "FAIL", code: /^[A-Z0-9_]+$/.test(code) ? code : "STRIPE_REQUEST_FAILED" }));
        process.exitCode = 1;
      }
    }
  }
} catch (error) {
  const code = error instanceof Error ? error.message : "";
  console.error(/^[A-Z0-9_]+$/.test(code) ? code : "STRIPE_TEST_CONFIGURATION_OR_API_FAILED");
  process.exitCode = 1;
}
