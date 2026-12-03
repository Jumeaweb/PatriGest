import "server-only";

import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { inspectStripePaymentIncident } from "@/domains/subscriptions/stripe-payment-incidents";
import { stripeTestWebhookConfig, testStripeClient } from "@/domains/subscriptions/stripe-test-webhook";
import { requirePlatformAdministrator } from "./administration-service";

const incidentRows = z.array(z.object({
  id: z.uuid(), email: z.string().nullable(), stripe_object_id: z.string(),
  category: z.enum(["refund_partial", "refund_historical", "refund_current", "dispute_open", "dispute_won", "dispute_lost", "fraud"]),
  disposition: z.enum(["maintain", "suspend"]).nullable(), current: z.boolean(),
}));
export type PaymentIncidents = z.infer<typeof incidentRows>;

export async function listPaymentIncidents() {
  const { supabase } = await requirePlatformAdministrator();
  const result = await supabase.rpc("list_test_payment_incidents");
  if (result.error) throw new Error("PAYMENT_INCIDENTS_UNAVAILABLE");
  return incidentRows.parse(result.data);
}

export async function decidePaymentIncident(id: string, value: "maintain" | "suspend", reason: string) {
  const { userId } = await requirePlatformAdministrator();
  const row = (await listPaymentIncidents()).find(incident => incident.id === id && incident.current && !incident.disposition);
  const config = stripeTestWebhookConfig();
  if (!row || !config) return false;
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return false;
  const evidence = await inspectStripePaymentIncident(stripe, row.stripe_object_id);
  if (!evidence) return false;
  const response = await createAdminClient().rpc("decide_test_payment_incident", {
    p_review: id, p_actor: userId, p_disposition: value, p_reason: reason,
    p_account: config.account, p_object: row.stripe_object_id, p_intent: evidence.intent,
    p_kind: evidence.kind, p_status: evidence.status, p_refunded: evidence.refunded, p_captured: evidence.captured,
  });
  return !response.error && response.data === true;
}
