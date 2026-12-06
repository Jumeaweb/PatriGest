import { z } from "zod";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

// @ts-expect-error The Node fixtures import TypeScript source directly.
import { stripeOperation, type StripeMode } from "./stripe-mode.ts";

type Admin = SupabaseClient<Database>;
type Provider = Pick<Stripe, "subscriptions" | "subscriptionSchedules" | "checkout" | "invoicePayments" | "paymentIntents" | "charges">;
type Ref = string | { id: string } | null | undefined;
const ref = (object: Ref) => typeof object === "string" ? object : object?.id;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const subscriptionStatus = z.enum(["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"]);
const transitionShape = z.object({ id: z.uuid(), schedule: z.string(), effective: z.number(), price: z.string(),
  cycle: z.enum(["monthly", "annual"]), cents: z.number().int() }).nullish();
const sourceShape = z.object({
  attempt: z.uuid(), session: z.string().nullable(), schedule: z.string().nullable(), price: z.string(),
  cycle: z.enum(["monthly", "annual"]), cents: z.number().int(), intent: z.enum(["setup_trial", "subscribe_now"]),
  state: z.string(), linked: z.boolean(),
  transition: transitionShape, lastTransition: transitionShape,
});

export function stripeTestBillingEnabled() {
  return process.env.STRIPE_TEST_BILLING_ENABLED === "true";
}

export function stripeBillingLink(value: string | null | undefined, hosts: string[]) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port && hosts.includes(url.hostname) ? url.href : null;
}

export function isAllowedTestPortal(settings: Pick<Stripe.BillingPortal.Configuration, "active" | "livemode" | "features">, mode: StripeMode = "test") {
  const features = settings.features;
  return settings.active && settings.livemode === (mode === "live") && !features.subscription_update.enabled
    && features.subscription_cancel.enabled && features.subscription_cancel.mode === "at_period_end"
    && features.invoice_history.enabled && features.payment_method_update.enabled && features.customer_update.enabled
    && features.customer_update.allowed_updates.every(field => ["name", "address", "tax_id"].includes(field));
}

export async function publishObservedSubscription(admin: Admin, account: string, event: string, lease: string,
  subscription: Stripe.Subscription, mode: StripeMode = "test") {
  if (subscription.livemode !== (mode === "live")) throw new Error("BILLING_SUBSCRIPTION_SCOPE");
  const status = subscriptionStatus.parse(subscription.status);
  const cancel = subscription.cancel_at ?? (subscription.cancel_at_period_end ? subscription.items.data[0]?.current_period_end : null);
  const reason = subscription.cancellation_details?.reason;
  const result = await stripeOperation(admin, mode, "observe_test_stripe_subscription", { p_account: account, p_event: event, p_lease: lease,
    p_status: status, ...(subscription.ended_at ? { p_ended: iso(subscription.ended_at) } : {}),
    ...(cancel ? { p_cancel: iso(cancel) } : {}),
    ...(reason === "cancellation_requested" ? { p_end_reason: "voluntary" }
      : reason === "payment_failed" ? { p_end_reason: "nonpayment" } : {}),
  });
  if (result.error) throw new Error("BILLING_SUBSCRIPTION_WRITE_FAILED");
}

export async function verifyAndProjectPaidInvoice(admin: Admin, stripe: Provider, account: string,
  event: { id: string; lease: string; customer: string }, invoice: Stripe.Invoice, mode: StripeMode = "test") {
  const subscriptionId = ref(invoice.parent?.subscription_details?.subscription);
  const providerChangedCadence = invoice.billing_reason === "subscription_update";
  const reason = invoice.billing_reason === "subscription_create" ? "initial"
    : invoice.billing_reason === "subscription_cycle" || providerChangedCadence ? "renewal" : null;
  const line = invoice.lines.data[0];
  if (!subscriptionId || !reason || invoice.livemode !== (mode === "live") || ref(invoice.customer) !== event.customer
    || invoice.status !== "paid" || invoice.collection_method !== "charge_automatically" || invoice.currency !== "eur"
    || !invoice.status_transitions.paid_at || invoice.amount_remaining !== 0 || invoice.amount_paid <= 0
    || invoice.amount_paid !== invoice.amount_due || invoice.total !== invoice.amount_due
    || invoice.lines.has_more || invoice.lines.data.length !== 1 || line.quantity !== 1 || line.currency !== "eur"
    || line.amount !== invoice.amount_due || line.parent?.type !== "subscription_item_details"
    || line.parent.subscription_item_details?.proration !== false) return "PAYMENT_NOT_ADMISSIBLE";
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.id !== subscriptionId || subscription.livemode !== (mode === "live") || ref(subscription.customer) !== event.customer
    || subscription.ended_at
    || subscription.items.has_more || subscription.items.data.length !== 1) return "CONTRACT_NOT_ADMISSIBLE";
  if (subscription.status === "past_due") throw new Error("BILLING_ORDER_PENDING");
  if (subscription.status !== "active") return "CONTRACT_NOT_ADMISSIBLE";
  const item = subscription.items.data[0];
  const scheduleId = ref(subscription.schedule);
  let attempt = z.uuid().safeParse(subscription.metadata?.patrigest_attempt).data;
  if (scheduleId && !attempt) {
    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
    if (schedule.id !== scheduleId || ref(schedule.customer) !== event.customer || schedule.livemode !== (mode === "live")
      || ref(schedule.subscription) !== subscriptionId) return "SCHEDULE_MISMATCH";
    attempt = z.uuid().safeParse(schedule.metadata?.patrigest_attempt).data;
  }
  const contract = await stripeOperation(admin, mode, "get_test_billing_contract_source", { p_account: account, p_customer: event.customer,
    p_subscription: subscription.id, ...(attempt ? { p_attempt: attempt } : {}),
  });
  if (contract.error) throw new Error("BILLING_LOOKUP_FAILED");
  if (contract.data === null) return "BILLING_OUT_OF_SCOPE";
  const source = sourceShape.parse(contract.data);
  const price = item.price;
  const invoicePrice = ref(line.pricing?.price_details?.price);
  const transition = source.linked && reason === "renewal"
    ? [source.transition, source.lastTransition].find(candidate => candidate?.effective === line.period.start && candidate.price === invoicePrice)
    : undefined;
  const paymentTerms = transition ?? source;
  if (providerChangedCadence && !transition) return "PAYMENT_NOT_ADMISSIBLE";
  if (transition) {
    if (price.id === source.price && item.current_period_end === transition.effective) throw new Error("BILLING_ORDER_PENDING");
    if (scheduleId !== transition.schedule || item.current_period_start !== line.period.start
      || item.current_period_end !== line.period.end) return "SCHEDULE_MISMATCH";
    const schedule = await stripe.subscriptionSchedules.retrieve(transition.schedule);
    const phase = schedule.phases.find(value => value.start_date === line.period.start && value.end_date === line.period.end);
    if (schedule.id !== scheduleId || ref(schedule.customer) !== event.customer || schedule.livemode !== (mode === "live")
      || ref(schedule.subscription) !== subscriptionId || schedule.metadata?.patrigest_cadence !== transition.id
      || !phase || phase.proration_behavior !== "none" || phase.items.length !== 1
      || ref(phase.items[0]?.price) !== price.id || phase.items[0]?.quantity !== 1) {
      return "SCHEDULE_MISMATCH";
    }
  }
  if (price.id !== paymentTerms.price || price.id !== invoicePrice || price.livemode !== (mode === "live")
    || line.parent.subscription_item_details.subscription_item !== item.id
    || price.currency !== "eur" || price.unit_amount !== paymentTerms.cents || paymentTerms.cents !== invoice.amount_due
    || price.recurring?.interval !== (paymentTerms.cycle === "monthly" ? "month" : "year")
    || price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed" || item.quantity !== 1) {
    return "PRICE_MISMATCH";
  }
  if (!source.linked && source.intent === "setup_trial") {
    if (!source.schedule || source.schedule !== scheduleId || source.state !== "scheduled") return "SCHEDULE_MISMATCH";
  } else if (!source.linked) {
    if (!source.session) throw new Error("CHECKOUT_NOT_LINKED");
    const session = await stripe.checkout.sessions.retrieve(source.session);
    if (session.id !== source.session || session.livemode !== (mode === "live") || session.mode !== "subscription" || session.status !== "complete"
      || session.client_reference_id !== source.attempt || session.metadata?.patrigest_attempt !== source.attempt
      || ref(session.subscription) !== subscription.id || ref(session.customer) !== event.customer) return "SESSION_MISMATCH";
  }
  const paid = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 3 });
  const rows = paid.data.filter(p => p.status === "paid");
  if (!paid.has_more && rows.length === 0) throw new Error("INVOICE_PAYMENT_NOT_VISIBLE");
  const row = rows[0];
  if (paid.has_more || rows.length !== 1 || row.livemode !== (mode === "live") || ref(row.invoice) !== invoice.id
    || row.currency !== "eur" || row.amount_paid !== paymentTerms.cents || row.payment.type !== "payment_intent") {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  const intentId = ref(row.payment.payment_intent);
  if (!intentId) return "PAYMENT_NOT_ADMISSIBLE";
  const payment = await stripe.paymentIntents.retrieve(intentId);
  const chargeId = ref(payment.latest_charge);
  if (!chargeId || payment.id !== intentId || payment.livemode !== (mode === "live") || ref(payment.customer) !== event.customer
    || payment.status !== "succeeded" || payment.currency !== "eur" || payment.amount_received !== paymentTerms.cents) {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  const charge = await stripe.charges.retrieve(chargeId);
  if (charge.id !== chargeId || charge.livemode !== (mode === "live") || ref(charge.customer) !== event.customer
    || ref(charge.payment_intent) !== intentId || !charge.paid || !charge.captured
    || charge.currency !== "eur" || charge.amount_captured !== paymentTerms.cents) {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  if (charge.disputed) return "PAYMENT_DISPUTED";
  if (charge.refunded || charge.amount_refunded !== 0) return "PAYMENT_NOT_ADMISSIBLE";
  const cancel = subscription.cancel_at ?? (subscription.cancel_at_period_end ? item.current_period_end : null);
  const result = await stripeOperation(admin, mode, "project_test_stripe_invoice", { p_account: account, p_event: event.id, p_lease: event.lease,
    p_proof: { attempt: source.attempt, session: source.session, schedule: scheduleId ?? null, price: paymentTerms.price,
      ...(transition ? { transition: transition.id } : {}),
      providerReason: invoice.billing_reason,
      currency: "eur", cents: paymentTerms.cents, status: subscription.status, subscription: subscription.id, invoice: invoice.id,
      payment: payment.id, reason, startedAt: iso(subscription.start_date), paidAt: iso(invoice.status_transitions.paid_at),
      from: iso(line.period.start), until: iso(line.period.end), cancelAt: cancel ? iso(cancel) : null },
  });
  if (result.error || result.data === "lease_invalid") throw new Error("BILLING_PROJECTION_FAILED");
  if (result.data === "initial_payment_missing" || result.data === "period_not_contiguous") throw new Error("BILLING_ORDER_PENDING");
  return result.data?.toUpperCase() ?? "BILLING_OUT_OF_SCOPE";
}
