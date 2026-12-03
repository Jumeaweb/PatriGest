import { z } from "zod";
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
// @ts-expect-error Node's strip-types test runner requires the source extension.
import { checkoutCycle, validateCheckoutPrice } from "./checkout.ts";

type Admin = SupabaseClient<Database>;
type Provider = Pick<Stripe, "accounts" | "checkout" | "setupIntents" | "paymentMethods" | "prices" | "subscriptions" | "subscriptionSchedules">;
type Action = "plan" | "cancel";
type Outcome = "scheduled" | "canceled" | "elapsed" | "verification" | "started";
const stripeId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[a-zA-Z0-9]+$`));
const scheduleId = stripeId("sub_sched_");
const cutoff = 90_000;

export const trialSchedulePanel = z.object({
  id: z.uuid(), cycle: checkoutCycle, cents: z.number().int(), startsAt: z.iso.datetime({ offset: true }),
  state: z.enum(["session_open", "verifying_setup", "awaiting_payment", "scheduled", "cancel_pending", "canceled",
    "consent", "elapsed", "verification", "started"]),
  canPlan: z.boolean(), canCancel: z.boolean(),
});
export type TrialSchedulePanel = z.infer<typeof trialSchedulePanel>;

const claim = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["done", "busy", "elapsed", "consent"]) }),
  z.object({
    status: z.literal("claimed"), id: z.uuid(), lease: z.uuid(), customer: stripeId("cus_"),
    session: stripeId("cs_test_").nullable(), setup: stripeId("seti_").nullable(), price: stripeId("price_"),
    cycle: checkoutCycle, start: z.number().int().positive(), schedule: scheduleId.nullable(),
    firstRequest: z.iso.datetime({ offset: true }).nullable(), paymentMethod: stripeId("pm_").nullable(),
    mayCancel: z.boolean(),
  }),
]);
type Work = Extract<z.infer<typeof claim>, { status: "claimed" }>;
type Resolution = { outcome: Outcome; schedule?: string };

export function testTrialScheduleEnabled() {
  return process.env.STRIPE_TEST_TRIAL_SCHEDULE_ENABLED === "true";
}

function providerId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function scheduleBelongs(schedule: Stripe.SubscriptionSchedule, work: Work) {
  return schedule.livemode === false && scheduleId.safeParse(schedule.id).success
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
  if (session.id !== work.session || session.livemode !== false || session.mode !== "setup" || session.status !== "complete"
    || providerId(session.customer) !== work.customer || session.client_reference_id !== work.id
    || session.metadata?.patrigest_attempt !== work.id || providerId(session.setup_intent) !== work.setup
    || setup.id !== work.setup || setup.livemode !== false || setup.status !== "succeeded" || setup.usage !== "off_session"
    || providerId(setup.customer) !== work.customer || setup.metadata?.patrigest_attempt !== work.id) {
    throw new Error("SETUP_MISMATCH");
  }
  const method = stripeId("pm_").parse(providerId(setup.payment_method));
  const paymentMethod = await stripe.paymentMethods.retrieve(method);
  if (paymentMethod.id !== method || paymentMethod.type !== "card" || paymentMethod.livemode !== false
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
    validateCheckoutPrice(stripe, { stripePrice: work.price, cycle: work.cycle }),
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

async function cancel(stripe: Provider, work: Work, now: () => number): Promise<Resolution> {
  const { schedule } = await findSchedule(stripe, work);
  if (!schedule) return { outcome: "verification" };
  const wasCanceledBeforeStart = (value: Stripe.SubscriptionSchedule) =>
    value.status === "canceled" && value.canceled_at !== null && value.canceled_at < work.start;
  if (wasCanceledBeforeStart(schedule)) return { outcome: "canceled", schedule: schedule.id };
  if (schedule.status !== "not_started" || schedule.subscription || !work.mayCancel || work.start * 1000 - now() <= cutoff) {
    return { outcome: schedule.status === "active" ? "started" : "verification", schedule: schedule.id };
  }
  const canceled = await stripe.subscriptionSchedules.cancel(schedule.id, { invoice_now: false, prorate: false },
    { idempotencyKey: `patrigest-trial-cancel-${work.id}`, maxNetworkRetries: 0 });
  return canceled.id === schedule.id && scheduleBelongs(canceled, work) && wasCanceledBeforeStart(canceled)
    ? { outcome: "canceled", schedule: schedule.id } : { outcome: "verification", schedule: schedule.id };
}

export async function processTestTrialSchedule(admin: Admin, stripe: Provider, account: string, action: Action,
  target: { owner: string; attempt: string } | { event: string }, now = Date.now) {
  const response = await admin.rpc("claim_test_trial_schedule", { p_account: account, p_action: action,
    ...("event" in target ? { p_event: target.event } : { p_owner: target.owner, p_attempt: target.attempt }),
  });
  if (response.error) throw new Error("SCHEDULE_CLAIM_FAILED");
  if (response.data === null) return "unavailable";
  const work = claim.parse(response.data);
  if (work.status !== "claimed") return work.status;
  const args = { p_account: account, p_attempt: work.id, p_lease: work.lease };
  let resolution: Resolution;
  try {
    if ((await stripe.accounts.retrieveCurrent()).id !== account) throw new Error("STRIPE_ACCOUNT_MISMATCH");
    resolution = action === "cancel" ? await cancel(stripe, work, now) : await plan(stripe, work, async (method) => {
      const permission = await admin.rpc("authorize_test_trial_schedule_create", { ...args, p_method: method });
      return !permission.error && permission.data === true;
    }, now);
  } catch {
    resolution = { outcome: "verification" };
  }
  const finish = await admin.rpc("finish_test_trial_schedule", { ...args, p_outcome: resolution.outcome,
    ...(resolution.schedule ? { p_schedule: resolution.schedule } : {}),
  });
  if (finish.error || finish.data !== true) throw new Error("SCHEDULE_FINISH_FAILED");
  return resolution.outcome;
}
