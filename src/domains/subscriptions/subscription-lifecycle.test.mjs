import assert from "node:assert/strict";
import test from "node:test";
import { isSubscriptionLifecycleCron } from "../../lib/supabase/proxy-route-policy.ts";
import { lifecycleNotificationJobs, lifecycleNotificationMessage } from "./subscription-lifecycle-emails.ts";
import { subscriptionLifecycleSchema } from "./subscription-lifecycle.ts";

test("seule la route exacte GET du job échappe à la session utilisateur", () => {
  assert.equal(isSubscriptionLifecycleCron("/api/stripe/lifecycle", "GET"), true);
  assert.equal(isSubscriptionLifecycleCron("/api/stripe/lifecycle", "POST"), false);
  assert.equal(isSubscriptionLifecycleCron("/api/stripe/lifecycle/factures", "GET"), false);
});

test("la reprise d’un e-mail garde la clé et le contenu du premier envoi", () => {
  const [job] = lifecycleNotificationJobs.parse([{
    id: "f0670000-0000-4000-8000-000000000001",
    lease: "f0670000-0000-4000-8000-000000000002",
    key: "f0670000-0000-4000-8000-000000000003",
    email: "lifecycle@fixture.example",
    code: "renewal_13",
    deadline: "2027-03-29T13:30:00+00:00",
    dossier: "information ignorée",
  }]);
  const first = lifecycleNotificationMessage(job);
  const retry = lifecycleNotificationMessage({ ...job, lease: "f0670000-0000-4000-8000-000000000004" });
  assert.deepEqual(retry, first);
  assert.match(first.text, /support@jumeaweb\.fr/);
  assert.match(first.text, /29 mars 2027.+15:30/);
  assert.doesNotMatch(first.html, /information ignorée|lifecycle@fixture\.example/);
});

test("la projection utilisateur accepte uniquement les états connus et le nombre de partages suspendus", () => {
  assert.deepEqual(subscriptionLifecycleSchema.parse({ suspendedSharedDossiers: 1, dossier: "information ignorée" }),
    { suspendedSharedDossiers: 1 });
  assert.equal(subscriptionLifecycleSchema.safeParse({ suspendedSharedDossiers: -1 }).success, false);
  assert.equal(subscriptionLifecycleSchema.safeParse({ state: "unknown" }).success, false);
});
