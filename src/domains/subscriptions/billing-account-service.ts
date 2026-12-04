import "server-only";

import { z } from "zod";
import type Stripe from "stripe";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { getApplicationOrigin } from "@/lib/auth/redirects";
import { createAdminClient } from "@/lib/supabase/admin";
import { isAllowedTestPortal, stripeBillingLink, stripeTestBillingEnabled } from "./stripe-test-billing";
import { testStripeClient } from "./stripe-test-webhook";

const subjectSchema = z.object({
  customer: z.string().regex(/^cus_[A-Za-z0-9]+$/), cycle: z.enum(["monthly", "annual"]).nullable(),
  cents: z.number().int().nullable(), paidUntil: z.iso.datetime({ offset: true }).nullable(),
  nextAt: z.iso.datetime({ offset: true }).nullable(), cancelAt: z.iso.datetime({ offset: true }).nullable(),
  paid: z.boolean(), paymentFailed: z.boolean(),
});
export type BillingAccount = Omit<z.infer<typeof subjectSchema>, "customer">;
export type BillingAccountResult = BillingAccount | "unavailable" | null;
export type BillingInvoice = {
  id: string; created: number; number: string | null; amount: number; status: string;
  invoiceUrl: string | null; receiptUrl: string | null;
};

async function billingSubject() {
  const account = process.env.STRIPE_TEST_ACCOUNT_ID;
  const key = process.env.STRIPE_TEST_SECRET_KEY;
  if (!stripeTestBillingEnabled() || !account || !/^acct_[a-zA-Z0-9]+$/.test(account)
    || !key || !/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)) return null;
  const { userId } = await getAuthenticatedUser();
  const result = await createAdminClient().rpc("get_test_billing_portal_subject", { p_owner: userId, p_account: account });
  if (result.error) throw new Error("BILLING_ACCOUNT_UNAVAILABLE");
  if (result.data === null) return null;
  return { subject: subjectSchema.parse(result.data), key, account };
}

export async function getBillingAccount(): Promise<BillingAccountResult> {
  try {
    const config = await billingSubject();
    if (!config) return null;
    const { cycle, cents, paidUntil, nextAt, cancelAt, paid, paymentFailed } = config.subject;
    return { cycle, cents, paidUntil, nextAt, cancelAt, paid, paymentFailed };
  } catch {
    console.warn("STRIPE_TEST_BILLING_ACCOUNT_READ_FAILED");
    return "unavailable";
  }
}

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

async function receipt(stripe: Stripe, invoice: Stripe.Invoice, customer: string) {
  if (invoice.status !== "paid") return null;
  try {
    const payments = await stripe.invoicePayments.list({ invoice: invoice.id, limit: 3 });
    const paid = payments.data.filter(p => p.status === "paid");
    const entry = paid[0];
    if (payments.has_more || paid.length !== 1 || entry.livemode !== false || stripeId(entry.invoice) !== invoice.id) return null;
    const intent = stripeId(entry.payment.payment_intent);
    if (!intent) return null;
    const payment = await stripe.paymentIntents.retrieve(intent);
    const chargeId = stripeId(payment.latest_charge);
    if (!chargeId || payment.livemode !== false || stripeId(payment.customer) !== customer || payment.status !== "succeeded") return null;
    const charge = await stripe.charges.retrieve(chargeId);
    if (charge.livemode !== false || stripeId(charge.customer) !== customer || stripeId(charge.payment_intent) !== intent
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
    const items = await Promise.all(list.data.filter(i => i.livemode === false && stripeId(i.customer) === config.subject.customer
      && i.currency === "eur" && i.status && i.status !== "draft").map(async invoice => ({
      id: invoice.id, created: invoice.created, number: invoice.number, amount: invoice.total, status: invoice.status!,
      invoiceUrl: stripeBillingLink(invoice.hosted_invoice_url, ["invoice.stripe.com", "pay.stripe.com"]),
      receiptUrl: await receipt(stripe, invoice, config.subject.customer),
    })));
    return { items, hasMore: list.has_more };
  } catch {
    return { items: [], hasMore: false, unavailable: true };
  }
}

export async function openBillingPortal() {
  const config = await billingSubject();
  const portal = process.env.STRIPE_TEST_PORTAL_CONFIGURATION_ID;
  if (!config || !portal || !/^bpc_[a-zA-Z0-9]+$/.test(portal)) return null;
  const stripe = testStripeClient(config.key);
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) return null;
  const settings = await stripe.billingPortal.configurations.retrieve(portal);
  if (settings.id !== portal || !isAllowedTestPortal(settings)) return null;
  const session = await stripe.billingPortal.sessions.create({ customer: config.subject.customer, configuration: portal,
    return_url: new URL("/parametres/compte?vue=abonnement", await getApplicationOrigin()).href });
  return session.livemode === false && session.customer === config.subject.customer && session.configuration === portal
    ? stripeBillingLink(session.url, ["billing.stripe.com"]) : null;
}
