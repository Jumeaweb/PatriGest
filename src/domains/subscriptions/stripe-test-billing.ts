import { z } from "zod";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

type Admin = SupabaseClient<Database>;
type Provider = Pick<Stripe, "subscriptions" | "subscriptionSchedules" | "checkout" | "invoicePayments" | "paymentIntents" | "charges">;
type Ref = string | { id: string } | null | undefined;
const ref = (object: Ref) => typeof object === "string" ? object : object?.id;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const subscriptionStatus = z.enum(["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"]);
const sourceShape = z.object({
  attempt: z.uuid(), session: z.string().nullable(), schedule: z.string().nullable(), price: z.string(),
  cycle: z.enum(["monthly", "annual"]), cents: z.number().int(), intent: z.enum(["setup_trial", "subscribe_now"]),
  state: z.string(), linked: z.boolean(),
});

export function stripeTestBillingEnabled() {
  return process.env.STRIPE_TEST_BILLING_ENABLED === "true";
}

export function stripeBillingLink(value: string | null | undefined, hosts: string[]) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && !url.port && hosts.includes(url.hostname) ? url.href : null;
}

export function isAllowedTestPortal(settings: Pick<Stripe.BillingPortal.Configuration, "active" | "livemode" | "features">) {
  const features = settings.features;
  return settings.active && settings.livemode === false && !features.subscription_update.enabled
    && features.subscription_cancel.enabled && features.subscription_cancel.mode === "at_period_end"
    && features.invoice_history.enabled && features.payment_method_update.enabled && features.customer_update.enabled
    && features.customer_update.allowed_updates.every(field => ["name", "address", "tax_id"].includes(field));
}

export async function publishObservedSubscription(admin: Admin, account: string, event: string, lease: string,
  subscription: Stripe.Subscription) {
  const status = subscriptionStatus.parse(subscription.status);
  const cancel = subscription.cancel_at ?? (subscription.cancel_at_period_end ? subscription.items.data[0]?.current_period_end : null);
  const reason = subscription.cancellation_details?.reason;
  const result = await admin.rpc("observe_test_stripe_subscription", { p_account: account, p_event: event, p_lease: lease,
    p_status: status, ...(subscription.ended_at ? { p_ended: iso(subscription.ended_at) } : {}),
    ...(cancel ? { p_cancel: iso(cancel) } : {}),
    ...(reason === "cancellation_requested" ? { p_end_reason: "voluntary" }
      : reason === "payment_failed" ? { p_end_reason: "nonpayment" } : {}),
  });
  if (result.error) throw new Error("BILLING_SUBSCRIPTION_WRITE_FAILED");
}

export async function verifyAndProjectPaidInvoice(admin: Admin, stripe: Provider, account: string,
  event: { id: string; lease: string; customer: string }, invoice: Stripe.Invoice) {
  const subscriptionId = ref(invoice.parent?.subscription_details?.subscription);
  const reason = invoice.billing_reason === "subscription_create" ? "initial"
    : invoice.billing_reason === "subscription_cycle" ? "renewal" : null;
  const line = invoice.lines.data[0];
  if (!subscriptionId || !reason || invoice.livemode !== false || ref(invoice.customer) !== event.customer
    || invoice.status !== "paid" || invoice.collection_method !== "charge_automatically" || invoice.currency !== "eur"
    || !invoice.status_transitions.paid_at || invoice.amount_remaining !== 0 || invoice.amount_paid <= 0
    || invoice.amount_paid !== invoice.amount_due || invoice.total !== invoice.amount_due
    || invoice.lines.has_more || invoice.lines.data.length !== 1 || line.quantity !== 1 || line.currency !== "eur"
    || line.amount !== invoice.amount_due || line.parent?.type !== "subscription_item_details"
    || line.parent.subscription_item_details?.proration !== false) return "PAYMENT_NOT_ADMISSIBLE";
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.id !== subscriptionId || subscription.livemode !== false || ref(subscription.customer) !== event.customer
    || subscription.status !== "active" || subscription.ended_at
    || subscription.items.has_more || subscription.items.data.length !== 1) return "CONTRACT_NOT_ADMISSIBLE";
  const item = subscription.items.data[0];
  const scheduleId = ref(subscription.schedule);
  let attempt = z.uuid().safeParse(subscription.metadata?.patrigest_attempt).data;
  if (scheduleId && !attempt) {
    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
    if (schedule.id !== scheduleId || ref(schedule.customer) !== event.customer || schedule.livemode !== false
      || ref(schedule.subscription) !== subscriptionId) return "SCHEDULE_MISMATCH";
    attempt = z.uuid().safeParse(schedule.metadata?.patrigest_attempt).data;
  }
  const contract = await admin.rpc("get_test_billing_contract_source", { p_account: account, p_customer: event.customer,
    p_subscription: subscription.id, ...(attempt ? { p_attempt: attempt } : {}),
  });
  if (contract.error) throw new Error("BILLING_LOOKUP_FAILED");
  if (contract.data === null) return "BILLING_OUT_OF_SCOPE";
  const source = sourceShape.parse(contract.data);
  const price = item.price;
  if (price.id !== source.price || price.id !== ref(line.pricing?.price_details?.price) || price.livemode !== false
    || line.parent.subscription_item_details.subscription_item !== item.id
    || price.currency !== "eur" || price.unit_amount !== source.cents || source.cents !== invoice.amount_due
    || price.recurring?.interval !== (source.cycle === "monthly" ? "month" : "year")
    || price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed" || item.quantity !== 1) {
    return "PRICE_MISMATCH";
  }
  if (!source.linked && source.intent === "setup_trial") {
    if (!source.schedule || source.schedule !== scheduleId || source.state !== "scheduled") return "SCHEDULE_MISMATCH";
  } else if (!source.linked) {
    if (!source.session) throw new Error("CHECKOUT_NOT_LINKED");
    const session = await stripe.checkout.sessions.retrieve(source.session);
    if (session.id !== source.session || session.livemode !== false || session.mode !== "subscription" || session.status !== "complete"
      || session.client_reference_id !== source.attempt || session.metadata?.patrigest_attempt !== source.attempt
      || ref(session.subscription) !== subscription.id || ref(session.customer) !== event.customer) return "SESSION_MISMATCH";
  }
  const paid = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 3 });
  const rows = paid.data.filter(p => p.status === "paid");
  if (!paid.has_more && rows.length === 0) throw new Error("INVOICE_PAYMENT_NOT_VISIBLE");
  const row = rows[0];
  if (paid.has_more || rows.length !== 1 || row.livemode !== false || ref(row.invoice) !== invoice.id
    || row.currency !== "eur" || row.amount_paid !== source.cents || row.payment.type !== "payment_intent") {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  const intentId = ref(row.payment.payment_intent);
  if (!intentId) return "PAYMENT_NOT_ADMISSIBLE";
  const payment = await stripe.paymentIntents.retrieve(intentId);
  const chargeId = ref(payment.latest_charge);
  if (!chargeId || payment.id !== intentId || payment.livemode !== false || ref(payment.customer) !== event.customer
    || payment.status !== "succeeded" || payment.currency !== "eur" || payment.amount_received !== source.cents) {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  const charge = await stripe.charges.retrieve(chargeId);
  if (charge.id !== chargeId || charge.livemode !== false || ref(charge.customer) !== event.customer
    || ref(charge.payment_intent) !== intentId || !charge.paid || !charge.captured
    || charge.currency !== "eur" || charge.amount_captured !== source.cents) {
    return "PAYMENT_NOT_ADMISSIBLE";
  }
  if (charge.disputed) return "PAYMENT_DISPUTED";
  if (charge.refunded || charge.amount_refunded !== 0) return "PAYMENT_NOT_ADMISSIBLE";
  const cancel = subscription.cancel_at ?? (subscription.cancel_at_period_end ? item.current_period_end : null);
  const result = await admin.rpc("project_test_stripe_invoice", { p_account: account, p_event: event.id, p_lease: event.lease,
    p_proof: { attempt: source.attempt, session: source.session, schedule: scheduleId ?? null, price: source.price,
      currency: "eur", cents: source.cents, status: subscription.status, subscription: subscription.id, invoice: invoice.id,
      payment: payment.id, reason, startedAt: iso(subscription.start_date), paidAt: iso(invoice.status_transitions.paid_at),
      from: iso(line.period.start), until: iso(line.period.end), cancelAt: cancel ? iso(cancel) : null },
  });
  if (result.error || result.data === "lease_invalid") throw new Error("BILLING_PROJECTION_FAILED");
  if (result.data === "initial_payment_missing" || result.data === "period_not_contiguous") throw new Error("BILLING_ORDER_PENDING");
  return result.data.toUpperCase();
}
