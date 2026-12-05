import { createAdminClient } from "@/lib/supabase/admin";
import { ResendDeliveryError, sendEmailWithResend } from "@/lib/email/resend-transport";
import { dispatchLifecycleErasure, erasureConfirmationKey, erasureCronAuthorized } from "@/domains/subscriptions/lifecycle-erasure-dispatch";
import { inspectErasureStripeCustomer } from "@/domains/subscriptions/lifecycle-erasure-review";
import { stripeTestWebhookConfig, testStripeClient } from "@/domains/subscriptions/stripe-test-webhook";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: Request) {
  if (!erasureCronAuthorized(process.env.CRON_SECRET, request.headers.get("authorization"))) {
    return new Response(null, { status: 401 });
  }
  const headers = { "Cache-Control": "no-store" };
  if (process.env.LIFECYCLE_ERASURE_EXECUTOR_ENABLED !== "true") {
    return Response.json({ status: "disabled" }, { headers });
  }

  const key = erasureConfirmationKey(process.env.LIFECYCLE_ERASURE_CONFIRMATION_KEY);
  const config = stripeTestWebhookConfig();
  if (!key || !config || !process.env.RESEND_API_KEY) {
    console.warn("ERASURE_DISPATCH_CONFIGURATION_REQUIRED");
    return Response.json({ status: "unavailable" }, { status: 503, headers });
  }

  try {
    const stripe = testStripeClient(config.key);
    const result = await dispatchLifecycleErasure(createAdminClient(), {
      key,
      inspect: subject => subject.account === config.account
        ? inspectErasureStripeCustomer(stripe, subject) : Promise.resolve("provider_scope"),
      send: async email => {
        try {
          return (await sendEmailWithResend(email)).providerMessageId;
        } catch (error) {
          return error instanceof ResendDeliveryError && error.definitivelyRejected ? { rejected: true } : null;
        }
      },
    });
    const error = result.status === "worker_error" || result.status === "confirmation_unconfirmed";
    if (error) console.warn("ERASURE_DISPATCH_INCOMPLETE", { status: result.status });
    return Response.json(result, { status: error ? 503 : 200, headers });
  } catch {
    console.warn("ERASURE_DISPATCH_FAILED");
    return Response.json({ status: "unavailable" }, { status: 503, headers });
  }
}
