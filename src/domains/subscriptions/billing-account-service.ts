import "server-only";

import { z } from "zod";
import type Stripe from "stripe";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { getApplicationOrigin } from "@/lib/auth/redirects";
import { createAdminClient } from "@/lib/supabase/admin";
import { isAllowedTestPortal, stripeBillingLink } from "./stripe-test-billing";
import { testStripeClient } from "./stripe-test-webhook";
import { resumeScheduledRenewal } from "./renewal-resumption";
import { scheduleCadenceChange } from "./cadence-change";
import { cancelScheduledCadence } from "./cadence-cancellation";
import { checkoutCycle } from "./checkout";
import { stripeModeConfig, stripeOperation, type StripeMode } from "./stripe-mode";

const subjectSchema = z.object({
  customer: z.string().regex(/^cus_[A-Za-z0-9]+$/), cycle: z.enum(["monthly", "annual"]).nullable(),
  cents: z.number().int().nullable(), paidUntil: z.iso.datetime({ offset: true }).nullable(),
  nextAt: z.iso.datetime({ offset: true }).nullable(), cancelAt: z.iso.datetime({ offset: true }).nullable(),
  paid: z.boolean(), paymentFailed: z.boolean(),
  cadenceChange: z.object({ cycle: checkoutCycle, cents: z.number().int(), effective: z.iso.datetime({ offset: true }),
    cancelPending: z.boolean().optional(), cancelConfirmed: z.boolean().optional() }).nullish(),
});
export type BillingAccount = Omit<z.infer<typeof subjectSchema>, "customer"> & { cadenceChangesEnabled: boolean };
export type BillingAccountResult = BillingAccount | "unavailable" | null;
export type BillingInvoice = {
  id: string; created: number; number: string | null; amount: number; status: string;
  invoiceUrl: string | null; receiptUrl: string | null;
};

async function billingSubject() {
  const configs = [stripeModeConfig("live", "BILLING"), stripeModeConfig("test", "BILLING")].filter(config => config !== null);
  if (!configs.length) return null;
  const { userId } = await getAuthenticatedUser();
  const admin = createAdminClient();
  for (const config of configs) {
    const result = await stripeOperation(admin, config.mode, "get_test_billing_portal_subject", { p_owner: userId, p_account: config.account });
    if (result.error) throw new Error("BILLING_ACCOUNT_UNAVAILABLE");
    if (result.data !== null) return { ...config, subject: subjectSchema.parse(result.data), userId };
  }
  return null;
}

export async function getBillingAccount(): Promise<BillingAccountResult> {
  try {
    const config = await billingSubject();
    if (!config) return null;
    const { cycle, cents, paidUntil, nextAt, cancelAt, paid, paymentFailed, cadenceChange } = config.subject;
    return { cycle, cents, paidUntil, nextAt, cancelAt, paid, paymentFailed, cadenceChange,
      cadenceChangesEnabled: stripeModeConfig(config.mode, "CADENCE") !== null };
  } catch {
    console.warn("STRIPE_TEST_BILLING_ACCOUNT_READ_FAILED");
    return "unavailable";
  }
}

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

async function receipt(stripe: Stripe, invoice: Stripe.Invoice, customer: string, mode: StripeMode) {
  if (invoice.status !== "paid") return null;
  try {
    const payments = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 3 });
    const paid = payments.data.filter(p => p.status === "paid");
    const entry = paid[0];
    if (payments.has_more || paid.length !== 1 || entry.livemode !== (mode === "live") || stripeId(entry.invoice) !== invoice.id) return null;
    const intent = stripeId(entry.payment.payment_intent);
    if (!intent) return null;
    const payment = await stripe.paymentIntents.retrieve(intent);
    const chargeId = stripeId(payment.latest_charge);
    if (!chargeId || payment.livemode !== (mode === "live") || stripeId(payment.customer) !== customer || payment.status !== "succeeded") return null;
    const charge = await stripe.charges.retrieve(chargeId);
    if (charge.livemode !== (mode === "live") || stripeId(charge.customer) !== customer || stripeId(charge.payment_intent) !== intent
      || !charge.paid || !charge.captured) return null;
    return stripeBillingLink(charge.receipt_url, ["pay.stripe.com"]);
  } catch {
    return null;
  }
}

export async function getBillingInvoices(): Promise<{ items: BillingInvoice[]; hasMore: boolean; unavailable?: boolean } | null> {
  try {
    const config = await billingSubject();
    if (!config) return null;
    const stripe = testStripeClient(config.key);
    if ((await stripe.accounts.retrieveCurrent()).id !== config.account) throw new Error("BILLING_ACCOUNT_MISMATCH");
    const list = await stripe.invoices.list({ customer: config.subject.customer, limit: 10 });
    const items = await Promise.all(list.data.filter(i => i.livemode === (config.mode === "live") && stripeId(i.customer) === config.subject.customer
      && i.currency === "eur" && i.status && i.status !== "draft").map(async invoice => ({
      id: invoice.id, created: invoice.created, number: invoice.number, amount: invoice.total, status: invoice.status!,
      invoiceUrl: stripeBillingLink(invoice.hosted_invoice_url, ["invoice.stripe.com", "pay.stripe.com"]),
      receiptUrl: await receipt(stripe, invoice, config.subject.customer, config.mode),
    })));
    return { items, hasMore: list.has_more };
  } catch {
    return { items: [], hasMore: false, unavailable: true };
  }
}

export async function openBillingPortal() {
  const config = await billingSubject();
  const portal = config?.mode === "live" ? process.env.STRIPE_LIVE_PORTAL_CONFIGURATION_ID : process.env.STRIPE_TEST_PORTAL_CONFIGURATION_ID;
  if (!config || !portal || !/^bpc_[a-zA-Z0-9]+$/.test(portal)) return null;
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return null;
  const settings = await stripe.billingPortal.configurations.retrieve(portal);
  if (settings.id !== portal || !isAllowedTestPortal(settings, config.mode)) return null;
  const session = await stripe.billingPortal.sessions.create({ customer: config.subject.customer, configuration: portal,
    return_url: new URL("/parametres/compte?vue=abonnement", await getApplicationOrigin()).href });
  return session.livemode === (config.mode === "live") && session.customer === config.subject.customer && session.configuration === portal
    ? stripeBillingLink(session.url, ["billing.stripe.com"]) : null;
}

export async function resumeTestBillingRenewal(expectedCancellation: string) {
  const config = await billingSubject();
  if (!config) return false;
  const { customer, cancelAt, paidUntil, paid, cycle, cents } = config.subject;
  if (!paid || !cancelAt || !paidUntil || !cycle || !cents
    || cancelAt !== expectedCancellation || Date.parse(cancelAt) !== Date.parse(paidUntil)) return false;
  if (config.subject.cadenceChange?.cancelConfirmed) return updateCadenceCancellation(config, paidUntil, "resume", customer);
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return false;
  return resumeScheduledRenewal(stripe.subscriptions, { customer, cancelAt: Date.parse(cancelAt) / 1000, cycle, cents }, undefined, config.mode === "live");
}

const cadenceReservation = z.object({
  id: z.uuid(), customer: z.string().regex(/^cus_[A-Za-z0-9]+$/), subscription: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  oldPrice: z.string().regex(/^price_[A-Za-z0-9]+$/), newPrice: z.string().regex(/^price_[A-Za-z0-9]+$/),
  cycle: checkoutCycle, cents: z.number().int(), effective: z.number().int(), schedule: z.string().regex(/^sub_sched_[A-Za-z0-9]+$/).nullable(),
  originSchedule: z.string().regex(/^sub_sched_[A-Za-z0-9]+$/).nullable(), attempt: z.uuid().nullable(),
});

export async function planTestCadenceChange(effective: string, cycle: z.infer<typeof checkoutCycle>) {
  const config = await billingSubject();
  if (!config || !stripeModeConfig(config.mode, "CADENCE") || !config.subject.paid || !config.subject.cycle || config.subject.cycle === cycle
    || config.subject.cancelAt || config.subject.paidUntil !== effective) return false;
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return false;
  const admin = createAdminClient();
  const scope = { p_owner: config.userId, p_account: config.account };
  const reservation = await stripeOperation(admin, config.mode, "reserve_test_cadence_change", { ...scope, p_effective: effective, p_cycle: cycle });
  const change = cadenceReservation.safeParse(reservation.data);
  if (reservation.error || !change.success || change.data.customer !== config.subject.customer
    || change.data.cycle !== cycle || change.data.cents !== (cycle === "annual" ? 3000 : 300)
    || change.data.effective !== Date.parse(effective) / 1000) return false;
  return scheduleCadenceChange(stripe, change.data, async (id, confirmed) => {
    const bound = await stripeOperation(admin, config.mode, "bind_test_cadence_schedule", { ...scope, p_change: change.data.id, p_schedule: id, p_confirm: confirmed });
    return !bound.error && bound.data === true;
  }, undefined, config.mode === "live");
}

const cadenceCancellation = z.object({
  id: z.uuid(), schedule: z.string().regex(/^sub_sched_[A-Za-z0-9]+$/), customer: z.string().regex(/^cus_[A-Za-z0-9]+$/),
  subscription: z.string().regex(/^sub_[A-Za-z0-9]+$/), price: z.string().regex(/^price_[A-Za-z0-9]+$/),
  target: z.string().regex(/^price_[A-Za-z0-9]+$/), attempt: z.uuid().nullable(), effective: z.number().int(),
});

export async function cancelTestBillingAtCadence(effective: string) {
  const config = await billingSubject();
  if (!config || !config.subject.paid || config.subject.paidUntil !== effective) return false;
  return updateCadenceCancellation(config, effective, "cancel", config.subject.customer);
}

export async function retryPendingCadenceCancellation(config: NonNullable<ReturnType<typeof stripeModeConfig>>, owner: string, effective: string) {
  return updateCadenceCancellation({ ...config, userId: owner }, effective, "cancel");
}

async function updateCadenceCancellation(config: NonNullable<ReturnType<typeof stripeModeConfig>> & { userId: string }, effective: string,
  operation: "cancel" | "resume", expectedCustomer?: string) {
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return false;
  const admin = createAdminClient();
  const scope = { p_owner: config.userId, p_account: config.account };
  const reservation = await stripeOperation(admin, config.mode, "request_test_cadence_cancellation", { ...scope, p_effective: effective });
  const consent = cadenceCancellation.safeParse(reservation.data);
  if (reservation.error || !consent.success || (expectedCustomer && consent.data.customer !== expectedCustomer)
    || consent.data.effective !== Date.parse(effective) / 1000
    || !await cancelScheduledCadence(stripe, consent.data, config.mode === "live", undefined, operation)) return false;
  const confirmed = await stripeOperation(admin, config.mode, "confirm_test_cadence_cancellation", {
    ...scope, p_change: consent.data.id, p_schedule: consent.data.schedule, p_resume: operation === "resume",
  });
  return !confirmed.error && confirmed.data === true;
}
