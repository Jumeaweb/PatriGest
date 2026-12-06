import type Stripe from "stripe";
import { z } from "zod";
import type { StripeMode } from "./stripe-mode";

const customerSchema = z.object({
  account: z.string().regex(/^acct_[A-Za-z0-9]+$/),
  mode: z.enum(["test", "live"]),
  customer: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  acceptedInvoices: z.array(z.string().regex(/^in_[A-Za-z0-9]+$/)),
});

export const erasureReviewSchema = z.object({
  lease: z.uuid(), deadline: z.iso.datetime({ offset: true }),
  dossiers: z.number().int().nonnegative(), objects: z.number().int().nonnegative(),
  operationsPending: z.number().int().nonnegative(), customers: z.array(customerSchema),
});

type Provider = Pick<Stripe, "accounts" | "subscriptions" | "subscriptionSchedules" | "checkout" | "invoices" | "charges">;
type Customer = z.infer<typeof customerSchema>;
type Finding = "unavailable" | "provider_scope" | "incomplete_inventory" | "active_contract" | "unsettled_payment" | "clear";

export async function inspectErasureStripeCustomer(provider: Provider, subject: Customer, mode: StripeMode = "test"): Promise<Finding> {
  try {
    if (subject.mode !== mode || (await provider.accounts.retrieveCurrent()).id !== subject.account) return "provider_scope";
    const filter = { customer: subject.customer, limit: 100 };
    const [subscriptions, schedules, checkout, invoices, charges] = await Promise.all([
      provider.subscriptions.list({ ...filter, status: "all" }), provider.subscriptionSchedules.list(filter),
      provider.checkout.sessions.list(filter), provider.invoices.list(filter), provider.charges.list(filter),
    ]);
    if ([subscriptions, schedules, checkout, invoices, charges].some(list => list.has_more)) return "incomplete_inventory";
    const all = [...subscriptions.data, ...schedules.data, ...checkout.data, ...invoices.data, ...charges.data];
    if (all.some(row => row.livemode !== (mode === "live") || (typeof row.customer === "string" ? row.customer : row.customer?.id) !== subject.customer)) {
      return "provider_scope";
    }
    if (subscriptions.data.some(row => !["canceled", "incomplete_expired"].includes(row.status))
      || schedules.data.some(row => ["not_started", "active"].includes(row.status))
      || checkout.data.some(row => row.status === "open")) return "active_contract";
    const accepted = new Set(subject.acceptedInvoices);
    if (invoices.data.some(row => row.status === "open" || row.status === "draft"
      || (row.status === "paid" && row.amount_paid > 0 && !accepted.has(row.id)))
      || charges.data.some(row => row.disputed || row.status === "pending")) return "unsettled_payment";
    return "clear";
  } catch {
    return "unavailable";
  }
}
