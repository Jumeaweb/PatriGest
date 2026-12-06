import { z } from "zod";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
// @ts-expect-error Node's strip-types test runner requires the source extension.
import { checkoutCycle, validateCheckoutPrice } from "./checkout.ts";
// @ts-expect-error The Node fixtures import TypeScript source directly.
import { stripeOperation, type StripeMode } from "./stripe-mode.ts";

type Admin = SupabaseClient<Database>;
type Provider = Pick<Stripe, "accounts" | "checkout" | "setupIntents" | "paymentMethods" | "prices" | "subscriptions" | "subscriptionSchedules" | "invoices" | "invoicePayments" | "paymentIntents" | "charges" | "refunds">;
type Action = "plan" | "cancel";
type Outcome = "scheduled" | "canceled" | "refunded" | "elapsed" | "verification" | "started";
const stripeId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[a-zA-Z0-9]+$`));
const scheduleId = stripeId("sub_sched_");
const cutoff = 90_000;

export const trialSchedulePanel = z.object({
  id: z.uuid(), cycle: checkoutCycle, cents: z.number().int(), startsAt: z.iso.datetime({ offset: true }),
  state: z.enum(["session_open", "verifying_setup", "awaiting_payment", "scheduled", "cancel_pending", "canceled",
    "consent", "elapsed", "verification", "started", "refund_confirmed"]),
  canPlan: z.boolean(), canCancel: z.boolean(),
});
export type TrialSchedulePanel = z.infer<typeof trialSchedulePanel>;

const claim = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["done", "busy", "elapsed", "consent", "accepted"]) }),
  z.object({
    status: z.literal("claimed"), id: z.uuid(), lease: z.uuid(), customer: stripeId("cus_"),
    session: z.string().regex(/^cs_(test|live)_[A-Za-z0-9]+$/).nullable(), setup: stripeId("seti_").nullable(), price: stripeId("price_"),
    cycle: checkoutCycle, start: z.number().int().positive(), schedule: scheduleId.nullable(),
    firstRequest: z.iso.datetime({ offset: true }).nullable(), paymentMethod: stripeId("pm_").nullable(), cancelSubscription: stripeId("sub_").nullable().optional(),
    mayCancel: z.boolean(),
  }),
]);
type Work = Extract<z.infer<typeof claim>, { status: "claimed" }> & { mode: StripeMode };
type Resolution = { outcome: Outcome; schedule?: string };

export function testTrialScheduleEnabled() {
  return process.env.STRIPE_TEST_TRIAL_SCHEDULE_ENABLED === "true";
}

function providerId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function scheduleBelongs(schedule: Stripe.SubscriptionSchedule, work: Work) {
  return schedule.livemode === (work.mode === "live") && scheduleId.safeParse(schedule.id).success
    && (!work.schedule || schedule.id === work.schedule)
    && providerId(schedule.customer) === work.customer && schedule.metadata?.patrigest_attempt === work.id
    && schedule.phases[0]?.start_date === work.start;
}

function pendingScheduleMatches(schedule: Stripe.SubscriptionSchedule, work: Work, method: string) {
  const phase = schedule.phases[0];
  return scheduleBelongs(schedule, work) && schedule.status === "not_started" && !schedule.subscription
    && schedule.end_behavior === "release" && schedule.phases.length === 1 && phase.trial_end === null && !phase.trial
    && phase.items.length === 1 && providerId(phase.items[0].price) === work.price && phase.items[0].quantity === 1
    && providerId(phase.default_payment_method ?? schedule.default_settings.default_payment_method) === method
    && (phase.collection_method ?? schedule.default_settings.collection_method) === "charge_automatically";
}

async function findSchedule(stripe: Provider, work: Work) {
  if (work.schedule) {
    const schedule = await stripe.subscriptionSchedules.retrieve(work.schedule);
    if (!scheduleBelongs(schedule, work)) throw new Error("SCHEDULE_MISMATCH");
    return { schedule, incompatible: false };
  }
  const listed = await stripe.subscriptionSchedules.list({ customer: work.customer, limit: 100 });
  const matched = listed.data.filter(row => row.metadata?.patrigest_attempt === work.id);
  if (listed.has_more || matched.length > 1) throw new Error("SCHEDULE_UNCERTAIN");
  const schedule = matched[0] && await stripe.subscriptionSchedules.retrieve(matched[0].id);
  if (schedule && (schedule.id !== matched[0].id || !scheduleBelongs(schedule, work))) throw new Error("SCHEDULE_MISMATCH");
  return { schedule, incompatible: listed.data.some(row =>
    row.id !== schedule?.id && (row.status === "active" || row.status === "not_started")) };
}

async function verifyPaymentMethod(stripe: Provider, work: Work) {
  if (!work.session || !work.setup) throw new Error("SETUP_NOT_READY");
  const [session, setup] = await Promise.all([
    stripe.checkout.sessions.retrieve(work.session), stripe.setupIntents.retrieve(work.setup),
  ]);
  if (session.id !== work.session || session.livemode !== (work.mode === "live") || session.mode !== "setup" || session.status !== "complete"
    || providerId(session.customer) !== work.customer || session.client_reference_id !== work.id
    || session.metadata?.patrigest_attempt !== work.id || providerId(session.setup_intent) !== work.setup
    || setup.id !== work.setup || setup.livemode !== (work.mode === "live") || setup.status !== "succeeded" || setup.usage !== "off_session"
    || providerId(setup.customer) !== work.customer || setup.metadata?.patrigest_attempt !== work.id) {
    throw new Error("SETUP_MISMATCH");
  }
  const method = stripeId("pm_").parse(providerId(setup.payment_method));
  const paymentMethod = await stripe.paymentMethods.retrieve(method);
  if (paymentMethod.id !== method || paymentMethod.type !== "card" || paymentMethod.livemode !== (work.mode === "live")
    || providerId(paymentMethod.customer) !== work.customer || (work.paymentMethod && work.paymentMethod !== method)) {
    throw new Error("PAYMENT_METHOD_MISMATCH");
  }
  return method;
}

async function plan(stripe: Provider, work: Work, authorize: (method: string) => Promise<boolean>, now: () => number): Promise<Resolution> {
  // Reconcile before any retry, including when a prior create timed out.
  const { schedule, incompatible } = await findSchedule(stripe, work);
  if (incompatible) return { outcome: "verification" };
  if (schedule && schedule.status !== "not_started") {
    return { outcome: schedule.status === "active" ? "started" : "verification", schedule: schedule.id };
  }
  if (schedule) return work.paymentMethod && pendingScheduleMatches(schedule, work, work.paymentMethod)
    ? { outcome: "scheduled", schedule: schedule.id } : { outcome: "verification" };
  if (work.start * 1000 - now() <= cutoff) return { outcome: "elapsed" };
  if (work.firstRequest && now() - Date.parse(work.firstRequest) >= 23 * 60 * 60_000) {
    return { outcome: "verification" };
  }
  const [method, subscriptions] = await Promise.all([
    verifyPaymentMethod(stripe, work),
    stripe.subscriptions.list({ customer: work.customer, status: "all", limit: 100 }),
    validateCheckoutPrice(stripe, { stripePrice: work.price, cycle: work.cycle }, work.mode),
  ]);
  if (subscriptions.has_more || subscriptions.data.some(s => s.status !== "canceled" && s.status !== "incomplete_expired")) {
    return { outcome: "verification" };
  }
  if (!await authorize(method)) return { outcome: "verification" };
  if (work.start * 1000 - now() <= cutoff) return { outcome: "elapsed" };
  const created = await stripe.subscriptionSchedules.create({
    customer: work.customer, start_date: work.start, end_behavior: "release",
    default_settings: { collection_method: "charge_automatically", default_payment_method: method },
    phases: [{
      items: [{ price: work.price, quantity: 1 }],
      duration: { interval: work.cycle === "monthly" ? "month" : "year", interval_count: 1 },
      proration_behavior: "none",
    }],
    metadata: { patrigest_attempt: work.id },
  }, { idempotencyKey: `patrigest-trial-plan-${work.id}`, maxNetworkRetries: 0 });
  return pendingScheduleMatches(created, work, method)
    ? { outcome: "scheduled", schedule: created.id } : { outcome: "verification" };
}

async function settleCanceledInvoices(stripe: Provider, work: Work, subscription: string,
  rememberCharge: (charge: string) => Promise<boolean>): Promise<"canceled" | "refunded" | "verification"> {
  const invoiced = await stripe.invoices.list({ customer: work.customer, subscription, limit: 10 });
  if (invoiced.has_more || invoiced.data.length > 1) return "verification";
  const invoice = invoiced.data[0];
  if (!invoice) return "canceled";
  if (invoice.livemode !== (work.mode === "live") || providerId(invoice.customer) !== work.customer
    || providerId(invoice.parent?.subscription_details?.subscription) !== subscription
    || invoice.currency !== "eur" || invoice.billing_reason !== "subscription_create") return "verification";
  if (invoice.status === "void" && invoice.amount_paid === 0) return "canceled";
  if (invoice.status === "draft" && invoice.amount_paid === 0) {
    if (invoice.auto_advance) await stripe.invoices.update(invoice.id, { auto_advance: false });
    return "verification";
  }
  if (invoice.status === "open" && invoice.amount_paid === 0) {
    const voided = await stripe.invoices.voidInvoice(invoice.id);
    return voided.status === "void" && voided.amount_paid === 0 ? "canceled" : "verification";
  }
  if (invoice.status !== "paid") return "verification";
  if (invoice.amount_paid === 0 && invoice.amount_due === 0) return "canceled";
  const expected = work.cycle === "monthly" ? 300 : 3000;
  if (invoice.amount_paid !== expected || invoice.amount_due !== expected
    || invoice.lines.has_more || invoice.lines.data.length !== 1
    || providerId(invoice.lines.data[0]?.pricing?.price_details?.price) !== work.price) return "verification";
  const payments = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 3 });
  const paid = payments.data.filter(payment => payment.status === "paid");
  const payment = paid[0];
  if (payments.has_more || paid.length !== 1 || payment.livemode !== (work.mode === "live") || payment.currency !== "eur"
    || providerId(payment.invoice) !== invoice.id || payment.amount_paid !== expected || payment.payment.type !== "payment_intent") {
    return "verification";
  }
  const intentId = providerId(payment.payment.payment_intent);
  if (!intentId) return "verification";
  const intent = await stripe.paymentIntents.retrieve(intentId);
  const chargeId = providerId(intent.latest_charge);
  if (!chargeId || intent.id !== intentId || intent.livemode !== (work.mode === "live") || providerId(intent.customer) !== work.customer
    || intent.status !== "succeeded" || intent.currency !== "eur" || intent.amount_received !== expected) return "verification";
  const charge = await stripe.charges.retrieve(chargeId);
  if (charge.id !== chargeId || charge.livemode !== (work.mode === "live") || providerId(charge.customer) !== work.customer
    || providerId(charge.payment_intent) !== intent.id || charge.disputed || charge.currency !== "eur"
    || charge.status !== "succeeded" || charge.amount_captured !== expected || !await rememberCharge(charge.id)) return "verification";
  const refunds = await stripe.refunds.list({ charge: charge.id, limit: 10 });
  if (refunds.has_more || refunds.data.some(refund => providerId(refund.charge) !== charge.id || refund.currency !== "eur")) return "verification";
  const succeeded = refunds.data.filter(refund => refund.status === "succeeded").reduce((total, refund) => total + refund.amount, 0);
  if (succeeded === expected && charge.amount_refunded === expected) return "refunded";
  if (refunds.data.length || charge.amount_refunded !== 0) return "verification";
  const refund = await stripe.refunds.create({ charge: charge.id, amount: expected,
    metadata: { patrigest_trial_cancellation: work.id } },
  { idempotencyKey: `patrigest-trial-refund-${work.id}`, maxNetworkRetries: 0 });
  return providerId(refund.charge) === charge.id && refund.currency === "eur"
    && refund.amount === expected && refund.status === "succeeded" ? "refunded" : "verification";
}

async function cancel(stripe: Provider, work: Work, rememberSubscription: (subscription: string) => Promise<boolean>,
  rememberCharge: (charge: string) => Promise<boolean>): Promise<Resolution> {
  const { schedule } = await findSchedule(stripe, work);
  if (!schedule) return { outcome: "verification" };
  const result = (outcome: Outcome): Resolution => ({ outcome, schedule: schedule.id });
  if (!work.mayCancel) return result("verification");

  const linked = providerId(schedule.subscription) ?? providerId(schedule.released_subscription);
  if (work.cancelSubscription && linked && work.cancelSubscription !== linked) return result("verification");
  const subscriptionId = linked ?? work.cancelSubscription;
  if (!subscriptionId && schedule.status === "canceled" && schedule.canceled_at !== null && schedule.canceled_at < work.start) {
    return result("canceled");
  }
  if (!subscriptionId && schedule.status === "not_started") {
    const canceled = await stripe.subscriptionSchedules.cancel(schedule.id, { invoice_now: false, prorate: false },
      { idempotencyKey: `patrigest-trial-cancel-${work.id}`, maxNetworkRetries: 0 });
    return result(canceled.id === schedule.id && scheduleBelongs(canceled, work) && canceled.status === "canceled"
      && canceled.canceled_at !== null && canceled.canceled_at < work.start ? "canceled" : "verification");
  }
  if (!subscriptionId) return result("verification");
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.id !== subscriptionId || subscription.livemode !== (work.mode === "live")
    || providerId(subscription.customer) !== work.customer || subscription.items.has_more
    || subscription.items.data.length !== 1 || subscription.items.data[0]?.price.id !== work.price
    || !await rememberSubscription(subscriptionId)) return result("verification");

  let ended = subscription;
  if (ended.status !== "canceled" && schedule.status === "active") {
    const canceled = await stripe.subscriptionSchedules.cancel(schedule.id, { invoice_now: false, prorate: false },
      { idempotencyKey: `patrigest-trial-late-cancel-${work.id}`, maxNetworkRetries: 0 });
    if (canceled.id !== schedule.id || !scheduleBelongs(canceled, work) || canceled.status !== "canceled") return result("verification");
    ended = await stripe.subscriptions.retrieve(subscriptionId);
  } else if (ended.status !== "canceled" && ["released", "completed"].includes(schedule.status)) {
    ended = await stripe.subscriptions.cancel(subscriptionId, { invoice_now: false, prorate: false });
  }
  if (ended.id !== subscriptionId || ended.status !== "canceled" || ended.livemode !== (work.mode === "live")
    || providerId(ended.customer) !== work.customer) return result("verification");
  return result(await settleCanceledInvoices(stripe, work, subscriptionId, rememberCharge));
}

export async function processTestTrialSchedule(admin: Admin, stripe: Provider, account: string, action: Action,
  target: { owner: string; attempt: string } | { event: string }, now = Date.now, mode: StripeMode = "test") {
  const response = await stripeOperation(admin, mode, "claim_test_trial_schedule", { p_account: account, p_action: action,
    ...("event" in target ? { p_event: target.event } : { p_owner: target.owner, p_attempt: target.attempt }),
  });
  if (response.error) throw new Error("SCHEDULE_CLAIM_FAILED");
  if (response.data === null) return "unavailable";
  const payload = claim.parse(response.data);
  if (payload.status !== "claimed") return payload.status;
  const work = { ...payload, mode };
  if (work.session && !work.session.startsWith(`cs_${mode}_`)) throw new Error("SCHEDULE_SESSION_SCOPE");
  const args = { p_account: account, p_attempt: work.id, p_lease: work.lease };
  let resolution: Resolution;
  try {
    if ((await stripe.accounts.retrieveCurrent()).id !== account) throw new Error("STRIPE_ACCOUNT_MISMATCH");
    resolution = action === "cancel" ? await cancel(stripe, work, async subscription => {
      const registered = await stripeOperation(admin, mode, "remember_test_trial_cancel_subscription", { ...args, p_subscription: subscription });
      return !registered.error && registered.data === true;
    }, async charge => {
      const registered = await stripeOperation(admin, mode, "remember_test_trial_cancel_charge", { ...args, p_charge: charge });
      return !registered.error && registered.data === true;
    }) : await plan(stripe, work, async (method) => {
      const permission = await stripeOperation(admin, mode, "authorize_test_trial_schedule_create", { ...args, p_method: method });
      return !permission.error && permission.data === true;
    }, now);
  } catch {
    resolution = { outcome: "verification" };
  }
  const finish = await stripeOperation(admin, mode, "finish_test_trial_schedule", { ...args, p_outcome: resolution.outcome,
    ...(resolution.schedule ? { p_schedule: resolution.schedule } : {}),
  });
  if (finish.error || finish.data !== true) throw new Error("SCHEDULE_FINISH_FAILED");
  return action === "cancel" && resolution.outcome === "verification" ? "accepted" : resolution.outcome;
}
