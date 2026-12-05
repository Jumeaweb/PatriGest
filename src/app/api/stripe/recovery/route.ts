import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { processStripeTestEvent, stripeTestWebhookConfig, testStripeClient } from "@/domains/subscriptions/stripe-test-webhook";
import { processTestTrialSchedule, testTrialScheduleEnabled } from "@/domains/subscriptions/trial-schedule";

export const runtime = "nodejs";
export const maxDuration = 60;

const cancellationQueue = z.array(z.object({ owner: z.uuid(), attempt: z.uuid() })).max(4);
const queue = z.object({ ready: z.array(z.string().regex(/^evt_[a-zA-Z0-9]+$/)).max(4), blocked: z.number().int().min(0) });

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authorized = request.headers.get("authorization");
  if (!secret || secret.length < 32 || !authorized) return new Response(null, { status: 401 });
  const expected = Buffer.from(`Bearer ${secret}`);
  const provided = Buffer.from(authorized);
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    return new Response(null, { status: 401 });
  }
  const config = stripeTestWebhookConfig();
  if (!config) return new Response(null, { status: 503 });
  const admin = createAdminClient();
  const stripe = testStripeClient(config.key);
  try {
    const snapshot = await admin.rpc("get_test_stripe_event_queue", { p_account: config.account });
    if (snapshot.error) throw new Error("STRIPE_RECOVERY_QUEUE_UNAVAILABLE");
    const { ready, blocked } = queue.parse(snapshot.data);
    if (blocked) console.warn("STRIPE_TEST_EVENTS_BLOCKED", { count: blocked });
    let processed = 0;
    const start = Date.now();
    if (testTrialScheduleEnabled()) {
      const cancellations = await admin.rpc("get_test_trial_cancellation_queue", { p_account: config.account });
      if (cancellations.error) throw new Error("TRIAL_CANCELLATION_QUEUE_UNAVAILABLE");
      for (const target of cancellationQueue.parse(cancellations.data)) {
        if (Date.now() - start > 20_000) break;
        await processTestTrialSchedule(admin, stripe, config.account, "cancel", target);
      }
    }
    for (const id of ready) {
      if (Date.now() - start > 20_000) break;
      if (!await processStripeTestEvent(admin, stripe, config.account, id)) {
        console.info("STRIPE_TEST_EVENT_CLAIM_DEFERRED", { event: id });
        continue;
      }
      processed++;
      if (testTrialScheduleEnabled()) await processTestTrialSchedule(admin, stripe, config.account, "plan", { event: id });
    }
    return Response.json({ processed, blocked }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    console.warn("STRIPE_TEST_RECOVERY_FAILED");
    return new Response(null, { status: 503 });
  }
}
