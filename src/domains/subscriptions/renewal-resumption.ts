import type Stripe from "stripe";

type RenewalConsent = {
  customer: string;
  cancelAt: number;
  cycle: "monthly" | "annual";
  cents: number;
};

export async function resumeScheduledRenewal(
  subscriptions: Pick<Stripe["subscriptions"], "list" | "update">,
  consent: RenewalConsent,
  now = () => Date.now() / 1000,
  live = false,
): Promise<boolean> {
  const page = await subscriptions.list({ customer: consent.customer, status: "active", limit: 2 });
  const contract = page.data[0];
  const item = contract?.items.data[0];
  const price = item?.price;
  if (page.has_more || page.data.length !== 1 || !contract || !item || !price
    || contract.customer !== consent.customer || contract.livemode !== live || contract.status !== "active"
    || contract.ended_at !== null || contract.schedule || contract.pending_update
    || contract.collection_method !== "charge_automatically" || contract.items.has_more || contract.items.data.length !== 1
    || item.quantity !== 1 || price.livemode !== live || price.currency !== "eur"
    || price.unit_amount !== consent.cents || price.recurring?.interval_count !== 1
    || price.recurring.interval !== (consent.cycle === "monthly" ? "month" : "year")
    || item.current_period_end !== consent.cancelAt || consent.cancelAt <= now()) return false;
  if (!contract.cancel_at_period_end) return contract.cancel_at === null;
  if (contract.cancel_at !== null && contract.cancel_at !== consent.cancelAt) return false;

  const updated = await subscriptions.update(contract.id, {
    cancel_at_period_end: false,
    proration_behavior: "none",
  });
  return updated.id === contract.id && updated.customer === consent.customer && updated.livemode === live
    && updated.status === "active" && !updated.cancel_at_period_end && updated.cancel_at === null
    && updated.items.data.length === 1 && updated.items.data[0]?.price.id === price.id
    && updated.items.data[0]?.current_period_end === consent.cancelAt;
}
