import { after } from "next/server";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { erasureCronAuthorized } from "./lifecycle-erasure-dispatch";
import { retryPendingCadenceCancellation } from "./billing-account-service";
import { enqueueStripeTestEvent, processStripeTestEvent, receiveStripeTestWebhook, resolveStripeEventRecord, testStripeClient } from "./stripe-test-webhook";
import { stripeModeConfig, stripeOperation, stripeWebhookSecret, type StripeMode } from "./stripe-mode";
import { processTestTrialSchedule } from "./trial-schedule";

const cancellationQueue = z.array(z.object({ owner: z.uuid(), attempt: z.uuid() })).max(4);
const cadenceCancellationQueue = z.array(z.object({ owner: z.uuid(), effective: z.iso.datetime({ offset: true }) })).max(4);
const queue = z.object({ ready: z.array(z.string().regex(/^evt_[a-zA-Z0-9]+$/)).max(4), blocked: z.number().int().min(0) });

export async function stripeWebhook(request: Request, mode: StripeMode) {
  const config = stripeModeConfig(mode, "WEBHOOK");
  const signatureSecret = stripeWebhookSecret(mode);
  if (!config || !signatureSecret) return new Response(null, { status: 503 });
  const stripe = testStripeClient(config.key);
  return receiveStripeTestWebhook(request, {
    stripe, account: config.account, signatureSecret, mode,
    resolveDispute: event => resolveStripeEventRecord(event, config.account, stripe, mode),
    enqueue: event => enqueueStripeTestEvent(createAdminClient(), config.account, event, mode),
    schedule: id => after(async () => {
      try {
        const admin = createAdminClient();
        const claimed = await processStripeTestEvent(admin, stripe, config.account, id, mode);
        if (!claimed) console.info("STRIPE_EVENT_CLAIM_DEFERRED", { mode, event: id });
        if (stripeModeConfig(mode, "TRIAL_SCHEDULE")) {
          await processTestTrialSchedule(admin, stripe, config.account, "plan", { event: id }, Date.now, mode);
        }
      } catch {
        console.warn("STRIPE_WEBHOOK_WORK_PENDING", { mode });
      }
    }),
  });
}

export async function recoverStripeWork(request: Request, mode: StripeMode) {
  const secret = mode === "live" ? process.env.STRIPE_LIVE_CRON_SECRET : process.env.CRON_SECRET;
  if (!erasureCronAuthorized(secret, request.headers.get("authorization"))) return new Response(null, { status: 401 });
  const config = stripeModeConfig(mode, "WEBHOOK");
  if (!config) return new Response(null, { status: 503 });
  const admin = createAdminClient();
  const stripe = testStripeClient(config.key);
  try {
    const snapshot = await stripeOperation(admin, mode, "get_test_stripe_event_queue", { p_account: config.account });
    if (snapshot.error) throw new Error("STRIPE_RECOVERY_QUEUE_UNAVAILABLE");
    const { ready, blocked } = queue.parse(snapshot.data);
    if (blocked) console.warn("STRIPE_EVENTS_BLOCKED", { mode, count: blocked });
    const trialScheduling = stripeModeConfig(mode, "TRIAL_SCHEDULE");
    let processed = 0;
    const start = Date.now();
    const cadenceCancellations = await stripeOperation(admin, mode, "get_test_cadence_cancellation_queue", { p_account: config.account });
    if (cadenceCancellations.error) throw new Error("CADENCE_CANCELLATION_QUEUE_UNAVAILABLE");
    for (const target of cadenceCancellationQueue.parse(cadenceCancellations.data)) {
      if (Date.now() - start > 20_000) break;
      try {
        if (!await retryPendingCadenceCancellation(config, target.owner, target.effective)) console.warn("STRIPE_CADENCE_CANCELLATION_PENDING", { mode });
      } catch {
        console.warn("STRIPE_CADENCE_CANCELLATION_PENDING", { mode });
      }
    }
    if (trialScheduling) {
      const cancellations = await stripeOperation(admin, mode, "get_test_trial_cancellation_queue", { p_account: config.account });
      if (cancellations.error) throw new Error("TRIAL_CANCELLATION_QUEUE_UNAVAILABLE");
      for (const target of cancellationQueue.parse(cancellations.data)) {
        if (Date.now() - start > 20_000) break;
        await processTestTrialSchedule(admin, stripe, config.account, "cancel", target, Date.now, mode);
      }
    }
    for (const id of ready) {
      if (Date.now() - start > 20_000) break;
      if (!await processStripeTestEvent(admin, stripe, config.account, id, mode)) {
        console.info("STRIPE_EVENT_CLAIM_DEFERRED", { mode, event: id });
        continue;
      }
      processed++;
      if (trialScheduling) await processTestTrialSchedule(admin, stripe, config.account, "plan", { event: id }, Date.now, mode);
    }
    return Response.json({ processed, blocked }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    console.warn("STRIPE_RECOVERY_FAILED", { mode });
    return new Response(null, { status: 503 });
  }
}
