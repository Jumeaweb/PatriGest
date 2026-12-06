import "server-only";

import { z } from "zod";
import { cache } from "react";
import { createAdminClient } from "@/lib/supabase/admin";
import { inspectStripePaymentIncident } from "@/domains/subscriptions/stripe-payment-incidents";
import { testStripeClient } from "@/domains/subscriptions/stripe-test-webhook";
import { stripeModeConfig, stripeOperation } from "@/domains/subscriptions/stripe-mode";
import { requirePlatformAdministrator } from "./administration-service";

const incidentRows = z.array(z.object({
  id: z.uuid(), email: z.string().nullable(), stripe_object_id: z.string(),
  category: z.enum(["refund_partial", "refund_historical", "refund_current", "dispute_open", "dispute_won", "dispute_lost", "fraud"]),
  disposition: z.enum(["maintain", "suspend"]).nullable(), current: z.boolean(),
  mode: z.enum(["test", "live"]), actionable: z.boolean(), occurred_at: z.iso.datetime({ offset: true }),
  amount_cents: z.number().int().nullable(), amount_due_cents: z.number().int(), currency: z.string().regex(/^[a-z]{3}$/),
  stripe_reason: z.string().nullable(), stripe_status: z.string().nullable(), reply_by: z.iso.datetime({ offset: true }).nullable(),
  decision_reason: z.string().nullable(), decided_at: z.iso.datetime({ offset: true }).nullable(),
}));
export type PaymentIncidents = z.infer<typeof incidentRows>;
export const incidentFilters = ["all", "decision", "partial", "total_refund", "open", "won", "lost", "treated"] as const;
export type IncidentFilter = (typeof incidentFilters)[number];
export type IncidentMode = "all" | "test" | "live";
const incidentOverview = z.object({
  items: incidentRows, total: z.number().int().nonnegative(),
  counts: z.record(z.enum(incidentFilters), z.number().int().nonnegative()),
});
export type PaymentIncidentOverview = z.infer<typeof incidentOverview>;

const incidentCounts = z.object({
  total: z.number().int().nonnegative(),
  actionRequired: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
}).refine(counts => counts.total === counts.actionRequired + counts.inProgress + counts.resolved);

const incidentSummary = z.object({ test: incidentCounts, live: incidentCounts });
export type PaymentIncidentSummaryData = z.infer<typeof incidentSummary>;

export const getPaymentIncidentSummary = cache(async () => {
  const { supabase } = await requirePlatformAdministrator();
  const result = await supabase.rpc("get_administrative_payment_incident_summary");
  if (result.error) throw new Error("PAYMENT_INCIDENT_SUMMARY_UNAVAILABLE");
  return incidentSummary.parse(result.data);
});

export const getPaymentIncidents = cache(async (filter: IncidentFilter = "all", mode: IncidentMode = "all", page = 1, review?: string) => {
  const { supabase } = await requirePlatformAdministrator();
  const result = await supabase.rpc("get_administrative_payment_incidents", { p_filter: filter, p_mode: mode, p_page: page, ...(review && { p_review: review }) });
  if (result.error) throw new Error("PAYMENT_INCIDENTS_UNAVAILABLE");
  return incidentOverview.parse(result.data);
});

export async function decidePaymentIncident(id: string, value: "maintain" | "suspend", reason: string) {
  const { userId } = await requirePlatformAdministrator();
  const row = (await getPaymentIncidents("decision", "all", 1, id)).items[0];
  if (!row) return false;
  const config = stripeModeConfig(row.mode, "WEBHOOK");
  if (!config) return false;
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return false;
  const evidence = await inspectStripePaymentIncident(stripe, row.stripe_object_id, undefined, config.mode === "live");
  if (!evidence) return false;
  const response = await stripeOperation(createAdminClient(), config.mode, "decide_test_payment_incident", {
    p_review: id, p_actor: userId, p_disposition: value, p_reason: reason,
    p_account: config.account, p_object: row.stripe_object_id, p_intent: evidence.intent,
    p_kind: evidence.kind, p_status: evidence.status, p_refunded: evidence.refunded, p_captured: evidence.captured,
  });
  return !response.error && response.data === true;
}
