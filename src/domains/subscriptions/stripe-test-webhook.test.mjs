import assert from "node:assert/strict";
import test from "node:test";
import { isStripeWebhookPost } from "../../lib/supabase/proxy-route-policy.ts";
import {
  observeStripeTestEvent, processStripeTestEvent, receiveStripeTestWebhook, stripeApiVersion, stripeEventRecord,
  stripeLiveEventRecord, stripeTestEvents, testStripeClient,
} from "./stripe-test-webhook.ts";

const stripe = testStripeClient("sk_test_fixture");
const account = "acct_fixture";
const secret = "whsec_fixture";
const attempt = "0b823418-4079-42e5-88a5-f2b2235c96f2";
const lease = "9a992f28-6db7-4115-97ba-03aaeef417f1";
const customer = "cus_fixture";
const sessionId = "cs_test_fixture";
const setupId = "seti_fixture";
const metadata = { patrigest_attempt: attempt };
const session = { id: sessionId, customer, client_reference_id: attempt, metadata, livemode: false, mode: "setup", status: "complete", setup_intent: setupId };
const setup = { id: setupId, customer, metadata, livemode: false, created: 1800000000, status: "succeeded" };
const snapshotVersions = ["2026-10-28.endive", "2026-11-18.endive"];
const snapshot = {
  object: "event", id: "evt_fixture", type: "checkout.session.completed", api_version: "2026-11-18.endive",
  livemode: false, account, created: 1800000000, data: { object: { ...session, confidential: "fixtured-personal-data" } },
};

function ingress(event = snapshot, { tamper = false, signingSecret = secret, storeError = false } = {}) {
  const payload = JSON.stringify(event);
  const header = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
  const request = new Request("https://example.test/api/stripe/webhook", {
    method: "POST", headers: { "stripe-signature": header }, body: tamper ? payload + " " : payload,
  });
  const calls = [];
  const result = receiveStripeTestWebhook(request, {
    stripe, account, signatureSecret: secret,
    enqueue: async (record) => {
      if (storeError) throw new Error("storage failed");
      calls.push(record);
      return true;
    },
    schedule: (id) => calls.push(id),
  });
  return { calls, result };
}

test("vérifie la signature sur le flux brut et acquitte après persistance des seules références", async () => {
  const valid = ingress();
  assert.equal((await valid.result).status, 204);
  assert.deepEqual(valid.calls, [{
    id: snapshot.id, type: snapshot.type, object: sessionId, customer,
    created: "2027-01-15T08:00:00.000Z",
  }, snapshot.id]);
  const failed = ingress(snapshot, { storeError: true });
  assert.equal((await failed.result).status, 503);
  assert.deepEqual(failed.calls, []);
});

test("refuse signature incorrecte, corps altéré, live, contexte et version incompatibles", async () => {
  for (const api_version of snapshotVersions) {
    const invalid = ingress({ ...snapshot, api_version }, { signingSecret: "whsec_other" });
    assert.equal((await invalid.result).status, 400, api_version);
    assert.deepEqual(invalid.calls, [], api_version);
  }
  for (const input of [
    ingress(snapshot, { tamper: true }),
    ingress({ ...snapshot, livemode: true }),
    ingress({ ...snapshot, account: "acct_foreign" }),
    ingress({ ...snapshot, context: "acct_foreign" }),
    ingress({ ...snapshot, api_version: "2026-09-30.endive" }),
    ingress({ ...snapshot, api_version: null }),
    ingress({ ...snapshot, api_version: undefined }),
  ]) {
    assert.equal((await input.result).status, 400);
    assert.deepEqual(input.calls, []);
  }
});

test("l’analyse d’un Snapshot Live est distincte du chemin Test et exige la version Live épinglée", () => {
  const live = { ...snapshot, livemode: true, data: { object: { ...session, id: "cs_live_fixture", livemode: true } } };
  assert.equal(stripeLiveEventRecord(live, account).object, "cs_live_fixture");
  assert.throws(() => stripeEventRecord(live, account), /CONTEXT_REJECTED/);
  assert.throws(() => stripeLiveEventRecord(snapshot, account), /CONTEXT_REJECTED/);
  assert.throws(() => stripeLiveEventRecord(live, "acct_other"), /CONTEXT_REJECTED/);
  assert.throws(() => stripeLiveEventRecord({ ...live, api_version: snapshotVersions[0] }, account), /SNAPSHOT_VERSION_REJECTED/);
  assert.throws(() => stripeLiveEventRecord({ ...live, data: { object: { ...live.data.object, id: sessionId } } }, account), /OBJECT_REJECTED/);
  assert.throws(() => stripeLiveEventRecord({ ...live, data: { object: { ...live.data.object, livemode: false } } }, account), /OBJECT_REJECTED/);
});

test("l’entrée Live vérifie son propre secret, le mode et le compte avant toute persistance", async () => {
  const liveSecret = "whsec_live_fixture";
  const live = { ...snapshot, livemode: true, data: { object: { ...session, id: "cs_live_fixture", livemode: true } } };
  const stored = [];
  async function deliver(event, signingSecret) {
    const body = JSON.stringify(event);
    const request = new Request("https://example.test/api/stripe/webhook/live", { method: "POST", body,
      headers: { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload: body, secret: signingSecret }) } });
    return receiveStripeTestWebhook(request, { stripe, account, mode: "live", signatureSecret: liveSecret,
      enqueue: async (record) => { stored.push(record); return true; }, schedule: () => {} });
  }
  assert.equal((await deliver(live, secret)).status, 400);
  assert.equal((await deliver(snapshot, liveSecret)).status, 400);
  assert.equal((await deliver({ ...live, account: "acct_foreign" }, liveSecret)).status, 400);
  assert.equal(stored.length, 0);
  assert.equal((await deliver(live, liveSecret)).status, 204);
  assert.equal(stored[0].object, "cs_live_fixture");
});

test("les 29 événements des deux versions transmettent les références des huit familles", async () => {
  const paymentMethod = { id: "pm_fixture", customer, livemode: false, type: "card" };
  const objects = {
    checkout: session,
    setup,
    paymentMethod,
    subscription: { id: "sub_fixture", customer, livemode: false, status: "active" },
    schedule: { id: "sub_sched_fixture", customer, livemode: false, status: "active" },
    invoice: { id: "in_fixture", customer, livemode: false, status: "paid" },
    charge: { id: "ch_fixture", customer, livemode: false },
    dispute: { id: "du_fixture", customer, livemode: false },
  };
  assert.equal(Object.keys(stripeTestEvents).length, 29);
  assert.equal(stripeApiVersion, "2026-11-18.endive");
  for (const api_version of snapshotVersions) {
    for (const [type, family] of Object.entries(stripeTestEvents)) {
      const object = objects[family];
      const data = type === "payment_method.detached"
        ? { object: { ...paymentMethod, customer: null }, previous_attributes: { customer } }
        : { object };
      const delivery = ingress({ ...snapshot, api_version, type, data });
      assert.equal((await delivery.result).status, 204, `${api_version} ${type}`);
      assert.deepEqual(delivery.calls, [{
        id: snapshot.id, type, object: object.id, customer, created: "2027-01-15T08:00:00.000Z",
      }, snapshot.id]);
    }
  }
});

test("la reprise historique applique la même liste fermée à l’événement récupéré", () => {
  for (const api_version of snapshotVersions) {
    const event = { ...snapshot, api_version };
    assert.equal(stripeEventRecord(event, account)?.object, sessionId);
  }
  assert.throws(() => stripeEventRecord({ ...snapshot, api_version: "2026-09-30.endive" }, account),
    /SNAPSHOT_VERSION_REJECTED/);
  assert.throws(() => stripeEventRecord({ ...snapshot, api_version: undefined }, account),
    /SNAPSHOT_VERSION_REJECTED/);
  assert.throws(() => stripeEventRecord({ ...snapshot, livemode: true }, account), /CONTEXT_REJECTED/);
});

test("l’exception d’authentification vise uniquement la route exacte en POST", () => {
  assert.equal(isStripeWebhookPost("/api/stripe/webhook", "POST"), true);
  for (const [pathname, method] of [["/api/stripe/webhook", "GET"], ["/api/stripe/webhook/extra", "POST"], ["/api/stripe", "POST"]]) {
    assert.equal(isStripeWebhookPost(pathname, method), false);
  }
});

const work = { id: snapshot.id, type: snapshot.type, object: sessionId, customer, lease };

function provider() {
  return {
    checkout: { sessions: { retrieve: async () => session, list: async () => ({ data: [session], has_more: false }) } },
    setupIntents: { retrieve: async () => setup },
    accounts: { retrieveCurrent: async () => ({ id: account }) },
    invoices: { retrieve: async () => ({ id: "in_fixture", customer, livemode: false }) },
  };
}

test("une notification antérieure relit le Checkout et le SetupIntent courants", async () => {
  const actual = provider();
  const observed = await observeStripeTestEvent(actual, work);
  assert.deepEqual(observed, { outcome: "processed", code: "CHECKOUT_OBSERVED",
    sync: { attempt, session: sessionId, mode: "setup", status: "complete", setup: { id: setupId, status: "succeeded" } },
  });
  assert.deepEqual(await observeStripeTestEvent(actual, { ...work, type: "setup_intent.created", object: setupId }), observed);
});

test("rejette un rattachement Stripe contradictoire et observe les factures sans projection", async () => {
  const actual = provider();
  actual.setupIntents.retrieve = async () => ({ ...setup, customer: "cus_other" });
  assert.equal((await observeStripeTestEvent(actual, work)).code, "SETUP_MISMATCH");
  assert.deepEqual(await observeStripeTestEvent(actual, { ...work, type: "invoice.paid", object: "in_fixture" }),
    { outcome: "processed", code: "OBSERVED_ONLY" });
});

test("le worker observe les objets commerciaux sans transmettre de mutation commerciale", async () => {
  const actual = provider();
  const currentObject = async (id) => ({ id, customer, livemode: false });
  actual.paymentMethods = { retrieve: currentObject };
  actual.subscriptions = { retrieve: currentObject };
  actual.subscriptionSchedules = { retrieve: currentObject };
  actual.invoices = { retrieve: currentObject };
  for (const [type, object] of [
    ["payment_method.attached", "pm_fixture"],
    ["customer.subscription.created", "sub_fixture"],
    ["subscription_schedule.created", "sub_sched_fixture"],
    ["invoice.paid", "in_fixture"],
  ]) {
    const calls = [];
    const admin = { async rpc(name, args) {
      calls.push([name, args]);
      return name === "claim_test_stripe_event" ? { data: { ...work, type, object } } : { data: true };
    } };
    assert.equal(await processStripeTestEvent(admin, actual, account, work.id), true);
    assert.deepEqual(calls, [
      ["claim_test_stripe_event", { p_account: account, p_event: work.id }],
      ["finish_test_stripe_event", {
        p_account: account, p_event: work.id, p_lease: lease, p_outcome: "processed", p_code: "OBSERVED_ONLY",
      }],
    ]);
  }
});

test("une erreur de lecture est durablement réessayable et le rejeu transmet uniquement les états vérifiés", async () => {
  const actual = provider();
  let canRead = false;
  actual.checkout.sessions.retrieve = async () => { if (!canRead) throw new Error("timeout"); return session; };
  const results = [];
  const admin = { async rpc(name, args) {
    if (name === "claim_test_stripe_event") return { data: work };
    assert.equal(name, "finish_test_stripe_event");
    results.push(args);
    return { data: true };
  } };
  await processStripeTestEvent(admin, actual, account, work.id);
  assert.equal(results[0].p_outcome, "retry");
  assert.equal(results[0].p_attempt, undefined);
  canRead = true;
  await processStripeTestEvent(admin, actual, account, work.id);
  assert.equal(results[1].p_outcome, "processed");
  assert.equal(results[1].p_setup_status, "succeeded");
  assert.equal(results[1].p_session_status, "complete");
});
