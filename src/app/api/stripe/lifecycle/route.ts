import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendEmailWithResend } from "@/lib/email/resend-transport";
import { lifecycleNotificationJobs, lifecycleNotificationMessage } from "@/domains/subscriptions/subscription-lifecycle-emails";
import { paymentIncidentNotificationJobs, paymentIncidentNotificationMessage, paymentIncidentNotificationRecipient } from "@/domains/subscriptions/payment-incident-emails";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) return new Response(null, { status: 401 });
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return new Response(null, { status: 401 });
  }

  try {
    const admin = createAdminClient();
    const expiry = await admin.rpc("clear_expired_lifecycle_confirmation");
    if (expiry.error) console.warn("LIFECYCLE_CONFIRMATION_EXPIRY_FAILED");
    const claims = await admin.rpc("claim_subscription_lifecycle_notifications");
    if (claims.error) throw new Error("LIFECYCLE_CLAIM_FAILED");
    const jobs = lifecycleNotificationJobs.parse(claims.data).map(job => ({ id: job.id, lease: job.lease, message: lifecycleNotificationMessage(job) }));
    try {
      const recipient = paymentIncidentNotificationRecipient(process.env);
      if (recipient) {
        const incidents = await admin.rpc("claim_payment_incident_notifications", { p_recipient: recipient });
        if (incidents.error) throw new Error("PAYMENT_INCIDENT_NOTIFICATION_CLAIM_FAILED");
        jobs.push(...paymentIncidentNotificationJobs.parse(incidents.data).map(job => ({ id: job.id, lease: job.lease, message: paymentIncidentNotificationMessage(job) })));
      }
    } catch {
      console.warn("PAYMENT_INCIDENT_NOTIFICATION_CLAIM_FAILED");
    }
    const outcomes = await Promise.all(jobs.map(async job => {
      let sent = false;
      try {
        const delivery = await sendEmailWithResend(job.message);
        sent = Boolean(delivery.providerMessageId);
      } catch {
        // The leased job can retry with the same provider key.
      }
      const finish = await admin.rpc("finish_subscription_lifecycle_notification", {
        p_id: job.id, p_lease: job.lease, p_sent: sent,
      });
      return !finish.error && finish.data === true ? (sent ? "sent" : "retry") : "unconfirmed";
    }));
    const count = (outcome: string) => outcomes.filter(value => value === outcome).length;
    if (count("retry") || count("unconfirmed")) console.warn("SUBSCRIPTION_LIFECYCLE_NOTIFICATION_INCOMPLETE");
    return Response.json({ sent: count("sent"), retry: count("retry"), unconfirmed: count("unconfirmed") }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch {
    console.warn("SUBSCRIPTION_LIFECYCLE_JOB_FAILED");
    return new Response(null, { status: 503 });
  }
}
