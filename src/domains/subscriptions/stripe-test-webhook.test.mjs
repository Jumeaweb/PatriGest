import assert from "node:assert/strict";
import test from "node:test";
import { isStripeWebhookPost } from "../../lib/supabase/proxy-route-policy.ts";
import {
  observeStripeTestEvent, processStripeTestEvent, receiveStripeTestWebhook, stripeApiVersion, testStripeClient,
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
const snapshot = {
  object: "event", id: "evt_fixture", type: "checkout.session.completed", api_version: stripeApiVersion,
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
  for (const input of [
    ingress(snapshot, { signingSecret: "whsec_other" }),
    ingress(snapshot, { tamper: true }),
    ingress({ ...snapshot, livemode: true }),
    ingress({ ...snapshot, account: "acct_foreign" }),
    ingress({ ...snapshot, context: "acct_foreign" }),
    ingress({ ...snapshot, api_version: "2026-01-01" }),
  ]) {
    assert.equal((await input.result).status, 400);
    assert.deepEqual(input.calls, []);
  }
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
