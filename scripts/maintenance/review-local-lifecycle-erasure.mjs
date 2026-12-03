import { createClient } from "@supabase/supabase-js";
import { erasureReviewSchema, inspectErasureStripeCustomer } from "../../src/domains/subscriptions/lifecycle-erasure-review.ts";
import { stripeTestWebhookConfig, testStripeClient } from "../../src/domains/subscriptions/stripe-test-webhook.ts";

async function main() {
  const [job] = process.argv.slice(2);
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!["http://127.0.0.1:60321", "http://localhost:60321"].includes(url)
    || !key || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(job ?? "")
    || process.argv.length !== 3) throw new Error("INVALID_LOCAL_TARGET");
  const client = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const reservation = await client.rpc("reserve_lifecycle_erasure_review", { p_job: job });
  if (reservation.error) throw new Error("ERASURE_REVIEW_FAILED");
  if (reservation.data === null) {
    console.log("Aucune candidature admissible à réserver.");
    return;
  }
  const review = erasureReviewSchema.parse(reservation.data);
  try {
    let enumerated = 0;
    let after;
    for (let page = 0; page < 100; page++) {
      const inventory = await client.rpc("list_lifecycle_erasure_storage", {
        p_job: job, p_lease: review.lease, ...(after ? { p_after: after } : {}),
      });
      if (inventory.error || !inventory.data) throw new Error("ERASURE_STORAGE_REVIEW_FAILED");
      enumerated += inventory.data.length;
      if (inventory.data.length < 100) break;
      after = inventory.data.at(-1).object_id;
    }
    if (enumerated !== review.objects) throw new Error("ERASURE_STORAGE_REVIEW_CHANGED");
    const config = stripeTestWebhookConfig();
    const provider = config ? testStripeClient(config.key) : null;
    const findings = [];
    for (const customer of review.customers) {
      findings.push(provider && customer.account === config.account
        ? await inspectErasureStripeCustomer(provider, customer) : "unavailable");
    }
    console.log(JSON.stringify({ dossiers: review.dossiers, objects: review.objects,
      operationsPending: review.operationsPending, stripe: findings, nextState: "attention_required" }));
  } finally {
    const finish = await client.rpc("finish_lifecycle_erasure_review", { p_job: job, p_lease: review.lease });
    if (finish.error || finish.data !== true) throw new Error("ERASURE_REVIEW_LEASE_LOST");
  }
}

main().catch(() => {
  console.error("Précontrôle interrompu. Aucune opération irréversible n’a été effectuée.");
  process.exitCode = 1;
});
