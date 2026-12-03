import { after } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { processTestTrialSchedule, testTrialScheduleEnabled } from "@/domains/subscriptions/trial-schedule";
import {
  enqueueStripeTestEvent, processStripeTestEvent, receiveStripeTestWebhook, resolveStripeEventRecord, stripeTestWebhookConfig, testStripeClient,
} from "@/domains/subscriptions/stripe-test-webhook";

export const runtime = "nodejs";
export const maxDuration = 45;

export async function POST(request: Request) {
  const config = stripeTestWebhookConfig();
  const signatureSecret = process.env.STRIPE_TEST_WEBHOOK_SECRET;
  if (!config || !signatureSecret || !/^whsec_[A-Za-z0-9_-]+$/.test(signatureSecret)) {
    return new Response(null, { status: 503 });
  }
  const stripe = testStripeClient(config.key);
  return receiveStripeTestWebhook(request, {
    stripe, account: config.account, signatureSecret,
    resolveDispute: event => resolveStripeEventRecord(event, config.account, stripe),
    enqueue: (event) => enqueueStripeTestEvent(createAdminClient(), config.account, event),
    schedule: (id) => after(async () => {
      try {
        const admin = createAdminClient();
        const claimed = await processStripeTestEvent(admin, stripe, config.account, id);
        if (!claimed) console.info("STRIPE_TEST_EVENT_CLAIM_DEFERRED", { event: id });
        if (testTrialScheduleEnabled()) {
          await processTestTrialSchedule(admin, stripe, config.account, "plan", { event: id });
        }
      } catch {
        console.warn("STRIPE_TEST_WEBHOOK_WORK_PENDING");
      }
    }),
  });
}
