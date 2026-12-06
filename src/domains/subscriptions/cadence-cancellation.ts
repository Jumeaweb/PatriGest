import type Stripe from "stripe";

type Provider = Pick<Stripe, "subscriptions" | "subscriptionSchedules" | "testHelpers">;
export type CadenceCancellation = {
  id: string;
  schedule: string;
  customer: string;
  subscription: string;
  price: string;
  target: string;
  attempt: string | null;
  effective: number;
};

const ref = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;

export async function cancelScheduledCadence(stripe: Provider, consent: CadenceCancellation, live = false,
  wallTime = () => Date.now() / 1000, operation: "cancel" | "resume" = "cancel") {
  const sub = await stripe.subscriptions.retrieve(consent.subscription);
  const item = sub.items.data[0];
  if (sub.livemode !== live || sub.id !== consent.subscription || ref(sub.customer) !== consent.customer
    || ref(sub.schedule) !== consent.schedule || sub.status !== "active" || sub.ended_at !== null
    || sub.pending_update || sub.pause_collection || sub.collection_method !== "charge_automatically"
    || sub.items.has_more || sub.items.data.length !== 1 || item.quantity !== 1
    || item.price.livemode !== live || item.price.id !== consent.price || item.current_period_end !== consent.effective
    || (sub.cancel_at !== null && sub.cancel_at !== consent.effective)) return false;

  let now = wallTime();
  const clockId = ref(sub.test_clock);
  if (clockId) {
    if (live) return false;
    const clock = await stripe.testHelpers.testClocks.retrieve(clockId);
    if (clock.id !== clockId || clock.livemode !== false || clock.status !== "ready") return false;
    now = clock.frozen_time;
  }
  if (now >= consent.effective) return false;

  const schedules = stripe.subscriptionSchedules;
  const schedule = await schedules.retrieve(consent.schedule);
  const active = schedule.phases.find(phase => phase.start_date === schedule.current_phase?.start_date);
  if (!active || schedule.id !== consent.schedule || schedule.livemode !== live || schedule.status !== "active"
    || ref(schedule.subscription) !== sub.id || ref(schedule.customer) !== consent.customer
    || active.start_date > now || active.end_date < consent.effective
    || active.items.length !== 1 || ref(active.items[0]?.price) !== consent.price || active.items[0].quantity !== 1) return false;

  const future = schedule.phases.filter(phase => phase.start_date > active.start_date);
  const metadata = schedule.metadata ?? {};
  const resuming = operation === "resume";
  const endBehavior = resuming ? "release" : "cancel";
  const marker = resuming ? "patrigest_renewal_resumed" : "patrigest_cadence_cancel";
  if (schedule.end_behavior === endBehavior && metadata[marker] === consent.id
    && active.end_date === consent.effective && future.length === 0) return true;
  if (schedule.end_behavior !== (resuming ? "cancel" : "release")
    || active.discounts?.length || active.add_invoice_items.length || active.default_tax_rates?.length
    || active.automatic_tax?.enabled || active.application_fee_percent || active.billing_thresholds || active.transfer_data
    || active.on_behalf_of || active.trial || (active.trial_end && active.trial_end > now)
    || active.items[0].discounts?.length || active.items[0].tax_rates?.length || active.items[0].billing_thresholds) return false;
  if (resuming) {
    if (metadata.patrigest_cadence_cancel !== consent.id || active.end_date !== consent.effective || future.length) return false;
  } else if (metadata.patrigest_cadence === consent.id) {
    if (future.length !== 1 || future[0].start_date !== consent.effective || future[0].items.length !== 1
      || ref(future[0].items[0]?.price) !== consent.target) return false;
  } else if (future.length || (Object.keys(metadata).length > 0
    && !(Object.keys(metadata).length === 1 && consent.attempt && metadata.patrigest_attempt === consent.attempt))) return false;

  const paymentMethod = ref(active.default_payment_method) ?? ref(sub.default_payment_method);
  const result = await schedules.update(consent.schedule, {
    end_behavior: endBehavior,
    proration_behavior: "none",
    metadata: { patrigest_cadence: "", [marker]: consent.id },
    phases: [{
      start_date: active.start_date,
      end_date: consent.effective,
      items: [{ price: consent.price, quantity: 1 }],
      collection_method: "charge_automatically",
      proration_behavior: "none",
      ...(paymentMethod ? { default_payment_method: paymentMethod } : {}),
      ...(active.description ? { description: active.description } : {}),
    }],
  }, { idempotencyKey: "patrigest-cadence-" + operation + "-" + consent.id });
  if (result.id !== schedule.id || result.livemode !== live || result.status !== "active" || result.end_behavior !== endBehavior
    || ref(result.subscription) !== sub.id || ref(result.customer) !== consent.customer
    || result.metadata?.[marker] !== consent.id) return false;
  const remaining = result.phases.filter(phase => phase.start_date >= active.start_date);
  return remaining.length === 1 && remaining[0].start_date === active.start_date && remaining[0].end_date === consent.effective
    && remaining[0].items.length === 1 && ref(remaining[0].items[0]?.price) === consent.price
    && remaining[0].items[0]?.quantity === 1 && remaining[0].proration_behavior === "none";
}
