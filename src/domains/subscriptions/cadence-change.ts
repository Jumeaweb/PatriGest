import type Stripe from "stripe";

type Provider = Pick<Stripe, "subscriptions" | "subscriptionSchedules" | "prices" | "testHelpers">;
export type CadenceChange = {
  id: string;
  customer: string;
  subscription: string;
  oldPrice: string;
  newPrice: string;
  cycle: "monthly" | "annual";
  cents: number;
  effective: number;
  schedule: string | null;
  originSchedule: string | null;
  attempt: string | null;
};

const ref = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;

export async function scheduleCadenceChange(stripe: Provider, change: CadenceChange,
  bind: (schedule: string, confirmed: boolean) => Promise<boolean>, wallTime = () => Date.now() / 1000, live = false) {
  const subscription = await stripe.subscriptions.retrieve(change.subscription);
  const item = subscription.items.data[0];
  const clockId = ref(subscription.test_clock);
  let now = wallTime();
  if (clockId) {
    if (live) return false;
    const clock = await stripe.testHelpers.testClocks.retrieve(clockId);
    if (clock.id !== clockId || clock.livemode !== false || clock.status !== "ready") return false;
    now = clock.frozen_time;
  }
  if (subscription.livemode !== live || subscription.id !== change.subscription || ref(subscription.customer) !== change.customer
    || subscription.status !== "active" || subscription.ended_at !== null || subscription.cancel_at !== null || subscription.cancel_at_period_end
    || subscription.pause_collection || subscription.pending_update || subscription.pending_invoice_item_interval
    || subscription.discounts.length || subscription.default_tax_rates?.length || subscription.automatic_tax.enabled
    || subscription.billing_thresholds || subscription.transfer_data || subscription.on_behalf_of || subscription.application_fee_percent
    || subscription.collection_method !== "charge_automatically" || subscription.items.has_more || subscription.items.data.length !== 1
    || item.quantity !== 1 || item.discounts.length || item.tax_rates?.length || item.billing_thresholds || item.price.id !== change.oldPrice
    || item.price.livemode !== live || item.price.currency !== "eur" || item.current_period_end !== change.effective
    || item.current_period_start > now || now >= change.effective) return false;

  const price = await stripe.prices.retrieve(change.newPrice);
  const interval = change.cycle === "monthly" ? "month" : "year";
  if (price.id !== change.newPrice || price.id === change.oldPrice || price.livemode !== live || !price.active
    || price.currency !== "eur" || price.unit_amount !== change.cents || price.billing_scheme !== "per_unit"
    || price.recurring?.interval !== interval || price.recurring.interval_count !== 1
    || price.recurring.usage_type !== "licensed") return false;

  const attached = ref(subscription.schedule);
  if (change.schedule && attached !== change.schedule) return false;
  const schedules = stripe.subscriptionSchedules;
  const knownTrialSchedule = attached && attached === change.originSchedule && change.attempt ? attached : null;
  // A retry can recover a lost create response from the same Stripe idempotency key.
  // Do not adopt a schedule merely because it is attached to the subscription.
  const knownSchedule = change.schedule ?? knownTrialSchedule;
  const schedule = knownSchedule ? await schedules.retrieve(knownSchedule)
    : await schedules.create({ from_subscription: subscription.id }, { idempotencyKey: "patrigest-cadence-create-" + change.id });
  if (schedule.livemode !== live || schedule.status !== "active" || ref(schedule.subscription) !== subscription.id
    || ref(schedule.customer) !== change.customer || (attached && schedule.id !== attached)) return false;

  const first = schedule.phases[0];
  const next = schedule.phases[1];
  function isPlanned(value: Stripe.SubscriptionSchedule) {
    const [current, future] = value.phases;
    return value.id === schedule.id && value.livemode === live && value.status === "active"
      && ref(value.subscription) === subscription.id && ref(value.customer) === change.customer
      && value.metadata?.patrigest_cadence === change.id && value.end_behavior === "release"
      && value.phases.length === 2 && current?.end_date === change.effective && current.proration_behavior === "none"
      && current.items.length === 1 && ref(current.items[0]?.price) === change.oldPrice && current.items[0].quantity === 1
      && future?.start_date === change.effective && future.items.length === 1 && ref(future.items[0]?.price) === change.newPrice
      && future.items[0].quantity === 1 && future.end_date > change.effective
      && future.proration_behavior === "none" && future.billing_cycle_anchor === "phase_start";
  }
  if (isPlanned(schedule)) return bind(schedule.id, true);
  const metadataKeys = Object.keys(schedule.metadata ?? {});
  const originalTrial = schedule.id === knownTrialSchedule && schedule.metadata?.patrigest_attempt === change.attempt
    && metadataKeys.length === 1 && first?.end_date === change.effective;
  if (next || !first || schedule.phases.length !== 1 || (metadataKeys.length !== 0 && !originalTrial)
    || schedule.end_behavior !== "release" || schedule.current_phase?.start_date !== first.start_date
    || first.start_date > now || ref(first.items[0]?.price) !== change.oldPrice || first.items.length !== 1
    || first.items[0].quantity !== 1 || first.discounts?.length || first.add_invoice_items.length || first.default_tax_rates?.length
    || first.trial || first.trial_end && first.trial_end > now || first.billing_thresholds || first.transfer_data
    || first.application_fee_percent || first.on_behalf_of || first.automatic_tax?.enabled
    || first.items[0].discounts?.length || first.items[0].tax_rates?.length || first.items[0].billing_thresholds
    || !await bind(schedule.id, false)) return false;

  const current = await stripe.subscriptions.retrieve(subscription.id);
  if (current.livemode !== live || current.id !== subscription.id || ref(current.customer) !== change.customer
    || ref(current.schedule) !== schedule.id || current.status !== "active" || current.cancel_at_period_end
    || current.cancel_at !== null || current.pending_update || current.items.data[0]?.price.id !== change.oldPrice
    || current.items.data[0]?.current_period_end !== change.effective) return false;

  const paymentMethod = ref(first.default_payment_method) ?? ref(subscription.default_payment_method);
  const phaseSettings = {
    collection_method: "charge_automatically",
    proration_behavior: "none",
    ...(paymentMethod ? { default_payment_method: paymentMethod } : {}),
    ...(first.description ? { description: first.description } : {}),
  } as const;
  const result = await schedules.update(schedule.id, {
    end_behavior: "release", proration_behavior: "none", metadata: { patrigest_cadence: change.id },
    phases: [
      { ...phaseSettings, start_date: first.start_date, end_date: change.effective, items: [{ price: change.oldPrice, quantity: 1 }] },
      { ...phaseSettings, start_date: change.effective, duration: { interval, interval_count: 1 },
        billing_cycle_anchor: "phase_start", items: [{ price: change.newPrice, quantity: 1 }] },
    ],
  }, { idempotencyKey: "patrigest-cadence-update-" + change.id });
  return isPlanned(result) && bind(schedule.id, true);
}
