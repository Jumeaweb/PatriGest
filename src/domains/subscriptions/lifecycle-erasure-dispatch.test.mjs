import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isLifecycleErasureCron } from "../../lib/supabase/proxy-route-policy.ts";
import { dispatchLifecycleErasure, erasureConfirmationKey, erasureCronAuthorized } from "./lifecycle-erasure-dispatch.ts";

const job = "eaf55c20-5b63-45c9-90e7-9187b7572890";
const token = "976b8b2f-275c-49a6-ab46-7fed3a05bd65";
const key = Buffer.alloc(32, 1);
const customer = { mode: "test", account: "acct_Fixture", customer: "cus_Fixture", acceptedInvoices: [] };

function fixture(responses, storage = {}) {
  const calls = [];
  const admin = {
    rpc: async (name, args) => {
      calls.push({ name, args });
      assert.ok(responses[name]?.length, "Unexpected RPC " + name);
      const next = responses[name].shift();
      return { data: typeof next === "function" ? next(args) : next, error: null };
    },
    storage: { from: () => storage },
    auth: { admin: { deleteUser: async () => { throw new Error("Unexpected Auth deletion"); } } },
  };
  return { admin, calls };
}

test("refuse les requêtes sans secret valide et désactive la route avant la construction du client", () => {
  assert.equal(isLifecycleErasureCron("/api/stripe/erasure", "POST"), true);
  assert.equal(isLifecycleErasureCron("/api/stripe/erasure", "GET"), false);
  assert.equal(isLifecycleErasureCron("/api/stripe/erasure/extension", "POST"), false);
  const secret = "s".repeat(32);
  assert.equal(erasureCronAuthorized(undefined, null), false);
  assert.equal(erasureCronAuthorized("court", "Bearer court"), false);
  assert.equal(erasureCronAuthorized(secret, "Bearer " + "x".repeat(32)), false);
  assert.equal(erasureCronAuthorized(secret, "Bearer " + secret), true);
  assert.deepEqual(erasureConfirmationKey(key.toString("base64url")), key);
  assert.equal(erasureConfirmationKey("sans-cle"), null);
  const route = readFileSync(new URL("../../app/api/stripe/erasure/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /export async function GET/);
  assert.ok(route.indexOf('LIFECYCLE_ERASURE_EXECUTOR_ENABLED !== "true"') < route.indexOf("dispatchLifecycleErasure(createAdminClient()"));
});

test("une file vide ne lance aucun effacement", async () => {
  const { admin, calls } = fixture({ claim_lifecycle_erasure_dispatch: [null] });
  assert.deepEqual(await dispatchLifecycleErasure(admin, { key }), { status: "idle" });
  assert.equal(calls.length, 1);
});

test("Stripe indisponible ou hors périmètre arrête avant scellement et libère la revue", async () => {
  for (const [mode, reason] of [["test", "stripe_unavailable"], ["live", "stripe_scope"]]) {
    const { admin, calls } = fixture({
      claim_lifecycle_erasure_dispatch: [{ job, token }],
      claim_sealed_lifecycle_erasure: [null],
      reserve_lifecycle_erasure_review: [{ lease: token, deadline: "2026-12-01T10:00:00Z",
        dossiers: 0, objects: 0, operationsPending: 0, customers: [{ ...customer, mode }] }],
      finish_lifecycle_erasure_review: [true],
      finish_lifecycle_erasure_dispatch: [true],
    });
    let inspections = 0;
    const result = await dispatchLifecycleErasure(admin, { key, inspect: async () => { inspections++; return "unavailable"; } });
    assert.equal(inspections, mode === "test" ? 1 : 0);
    assert.deepEqual(result, { status: reason });
    assert.equal(calls.at(-1).args.p_outcome, reason);
    assert.equal(calls.at(-2).name, "finish_lifecycle_erasure_review");
  }
});

test("reprend un effacement scellé par lots sans confirmer avant de terminer", async () => {
  const records = ["one", "two", "three", "four"].map(path => [{ bucket: "fixture", path }]);
  const removed = [];
  const { admin, calls } = fixture({
    claim_lifecycle_erasure_dispatch: [{ job, token }, { job, token }, null],
    claim_sealed_lifecycle_erasure: [{ state: "irreversible", token }, { state: "irreversible", token }],
    list_sealed_lifecycle_erasure_objects: [...records, records.at(-1), []],
    lifecycle_erasure_auth_target: [null],
    complete_lifecycle_erasure: [null],
    release_sealed_lifecycle_erasure: [true, true],
    finish_lifecycle_erasure_dispatch: [true, true],
  }, { remove: async paths => { removed.push(...paths); return { data: paths, error: null }; } });
  const worker = { key };
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "incomplete" });
  assert.deepEqual(removed, ["one", "two", "three"]);
  assert.ok(!calls.some(call => call.name === "complete_lifecycle_erasure"));
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "completed" });
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "idle" });
  assert.deepEqual(removed, ["one", "two", "three", "four"]);
  assert.equal(calls.filter(call => call.name === "complete_lifecycle_erasure").length, 1);
});

test("trace l’échec Storage, libère le travail et refuse un acquittement perdu", async () => {
  const { admin, calls } = fixture({
    claim_lifecycle_erasure_dispatch: [{ job, token }],
    claim_sealed_lifecycle_erasure: [{ state: "irreversible", token }],
    list_sealed_lifecycle_erasure_objects: [[{ bucket: "fixture", path: "one" }]],
    release_sealed_lifecycle_erasure: [true],
    finish_lifecycle_erasure_dispatch: [false],
  }, { remove: async () => ({ error: { code: "STORAGE_ERROR" } }) });
  await assert.rejects(() => dispatchLifecycleErasure(admin, { key }), /ERASURE_DISPATCH_FINISH_FAILED/);
  assert.equal(calls.at(-1).args.p_outcome, "worker_error");
  assert.equal(calls.at(-2).args.p_confirmation_sent, false);
});

test("scelle une seule fois et reprend la confirmation avec la même clé d’idempotence", async () => {
  let envelope;
  const deliveries = [];
  const { admin, calls } = fixture({
    claim_lifecycle_erasure_dispatch: [{ job, token }, { job, token }, null],
    claim_sealed_lifecycle_erasure: [null, { state: "irreversible", token }, { state: "completed", token }],
    reserve_lifecycle_erasure_review: [{ lease: token, deadline: "2026-12-01T10:00:00Z",
      dossiers: 0, objects: 0, operationsPending: 0, customers: [customer] }],
    lifecycle_erasure_recipient: ["notice@fixture.example"],
    seal_lifecycle_erasure: [args => { envelope = args.p_confirmation_ciphertext; return true; }],
    list_sealed_lifecycle_erasure_objects: [[]],
    lifecycle_erasure_auth_target: [null],
    complete_lifecycle_erasure: [() => envelope, () => envelope],
    mark_lifecycle_erasure_delivery: [true, true],
    release_sealed_lifecycle_erasure: [true, true],
    finish_lifecycle_erasure_dispatch: [true, true],
  });
  const worker = { key, inspect: async () => "clear", send: async email => {
    deliveries.push(email);
    return deliveries.length === 1 ? null : "fixture-delivery";
  } };
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "confirmation_unconfirmed" });
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "completed" });
  assert.deepEqual(await dispatchLifecycleErasure(admin, worker), { status: "idle" });
  assert.equal(calls.filter(call => call.name === "seal_lifecycle_erasure").length, 1);
  assert.notEqual(envelope, "notice@fixture.example");
  assert.deepEqual(deliveries.map(email => email.to), ["notice@fixture.example", "notice@fixture.example"]);
  assert.equal(deliveries[0].idempotencyKey, deliveries[1].idempotencyKey);
  assert.deepEqual(calls.filter(call => call.name === "release_sealed_lifecycle_erasure")
    .map(call => call.args.p_confirmation_sent), [false, true]);
});
