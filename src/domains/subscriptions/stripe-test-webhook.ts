import Stripe from "stripe";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
// @ts-expect-error Node's strip-types maintenance scripts require the source extension.
import { publishObservedSubscription, stripeTestBillingEnabled, verifyAndProjectPaidInvoice } from "./stripe-test-billing.ts";
// @ts-expect-error Node's strip-types maintenance scripts require the source extension.
import { inspectStripePaymentIncident } from "./stripe-payment-incidents.ts";

export const stripeApiVersion = "2026-11-18.endive";
const allowedSnapshotVersions = new Set(["2026-10-28.endive", "2026-11-18.endive"]);

export const stripeTestEvents = {
  "checkout.session.completed": "checkout",
  "checkout.session.expired": "checkout",
  "setup_intent.created": "setup",
  "setup_intent.requires_action": "setup",
  "setup_intent.setup_failed": "setup",
  "setup_intent.succeeded": "setup",
  "setup_intent.canceled": "setup",
  "payment_method.attached": "paymentMethod",
  "payment_method.detached": "paymentMethod",
  "customer.subscription.created": "subscription",
  "customer.subscription.updated": "subscription",
  "customer.subscription.deleted": "subscription",
  "customer.subscription.paused": "subscription",
  "customer.subscription.resumed": "subscription",
  "subscription_schedule.created": "schedule",
  "subscription_schedule.updated": "schedule",
  "subscription_schedule.completed": "schedule",
  "subscription_schedule.canceled": "schedule",
  "subscription_schedule.aborted": "schedule",
  "subscription_schedule.released": "schedule",
  "invoice.finalized": "invoice",
  "invoice.paid": "invoice",
  "invoice.payment_failed": "invoice",
  "invoice.voided": "invoice",
  "invoice.marked_uncollectible": "invoice",
  "charge.refunded": "charge",
  "charge.dispute.created": "dispute",
  "charge.dispute.updated": "dispute",
  "charge.dispute.closed": "dispute",
} as const satisfies Partial<Record<Stripe.Event.Type, string>>;
type EventType = keyof typeof stripeTestEvents;

const eventId = z.string().regex(/^evt_[a-zA-Z0-9]{1,120}$/);
const objectId = z.string().regex(/^[a-z]+_[a-zA-Z0-9_]{1,120}$/);
const customerId = z.string().regex(/^cus_[a-zA-Z0-9]{1,120}$/);
const eventType = z.custom<EventType>(value => typeof value === "string" && Object.hasOwn(stripeTestEvents, value));
const objectPrefixes = {
  checkout: "cs_test_", setup: "seti_", paymentMethod: "pm_", subscription: "sub_", schedule: "sub_sched_", invoice: "in_",
  charge: "ch_", dispute: "du_",
};
export const stripeEventLease = z.object({
  id: eventId, type: eventType, object: objectId, customer: customerId, lease: z.uuid(),
});
type Work = z.infer<typeof stripeEventLease>;
export type EventRecord = Omit<Work, "lease"> & { created: string };
const setupStatus = z.enum(["requires_payment_method", "requires_confirmation", "requires_action", "processing", "canceled", "succeeded"]);
const sessionStatus = z.enum(["open", "complete", "expired"]);
const sessionMode = z.enum(["setup", "subscription"]);
type Sync = { attempt: string; session: string; status: z.infer<typeof sessionStatus>; mode: "setup" | "subscription";
  setup?: { id: string; status: z.infer<typeof setupStatus> } };
export type EventResolution = { outcome: "processed" | "ignored" | "retry"; code: string; sync?: Sync };

export function testStripeClient(key: string) {
  return new Stripe(key, { apiVersion: stripeApiVersion, timeout: 5000, maxNetworkRetries: 1 });
}

export function stripeTestWebhookConfig() {
  const key = process.env.STRIPE_TEST_SECRET_KEY;
  const account = process.env.STRIPE_TEST_ACCOUNT_ID;
  if (process.env.STRIPE_TEST_WEBHOOK_ENABLED !== "true" || !key || !/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)
    || !account || !/^acct_[a-zA-Z0-9]+$/.test(account)) return null;
  return { key, account };
}

function providerId(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
  return null;
}

export function stripeEventRecord(event: Stripe.Event, account: string, disputeCustomer?: string): EventRecord | null {
  if (event.livemode !== false || (event.account && event.account !== account)
    || (event.context && event.context !== account)) throw new Error("CONTEXT_REJECTED");
  if (typeof event.api_version !== "string" || !allowedSnapshotVersions.has(event.api_version)) {
    throw new Error("SNAPSHOT_VERSION_REJECTED");
  }
  const type = eventType.safeParse(event.type);
  if (!type.success) return null;
  const object = z.object({ id: objectId, customer: z.unknown().optional() }).parse(event.data.object);
  if (!object.id.startsWith(objectPrefixes[stripeTestEvents[type.data]])) throw new Error("OBJECT_REJECTED");
  const previous = z.object({ customer: z.unknown().optional() }).safeParse(event.data.previous_attributes);
  const customer = customerId.safeParse(providerId(object.customer)
    ?? (stripeTestEvents[type.data] === "dispute" ? disputeCustomer : undefined)
    ?? (type.data === "payment_method.detached" && previous.success ? providerId(previous.data.customer) : null));
  if (!customer.success) return null;
  return { id: eventId.parse(event.id), type: type.data, object: object.id, customer: customer.data,
    created: new Date(z.number().int().positive().parse(event.created) * 1000).toISOString() };
}

export async function resolveStripeEventRecord(event: Stripe.Event, account: string, stripe: Pick<Stripe, "accounts" | "charges" | "disputes" | "refunds">) {
  const record = stripeEventRecord(event, account);
  if (record || (event.type !== "charge.dispute.created" && event.type !== "charge.dispute.updated"
    && event.type !== "charge.dispute.closed")) return record;
  if ((await stripe.accounts.retrieveCurrent()).id !== account) throw new Error("CONTEXT_REJECTED");
  const incident = await inspectStripePaymentIncident(stripe, event.data.object.id);
  return incident ? stripeEventRecord(event, account, incident.customer) : null;
}

const bodyLimit = 1024 * 1024;
async function rawWebhookBody(request: Request) {
  if (!request.body || Number(request.headers.get("content-length")) > bodyLimit) throw new Error("BODY_REJECTED");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return Buffer.concat(chunks, size);
    size += chunk.value.length;
    if (size > bodyLimit) {
      await reader.cancel();
      throw new Error("BODY_REJECTED");
    }
    chunks.push(chunk.value);
  }
}

export async function receiveStripeTestWebhook(request: Request, input: {
  stripe: Pick<Stripe, "webhooks">; account: string; signatureSecret: string;
  enqueue: (event: EventRecord) => Promise<boolean>; schedule: (id: string) => void;
  resolveDispute?: (event: Stripe.Event) => Promise<EventRecord | null>;
}) {
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response(null, { status: 400 });
  let record: EventRecord | null;
  let event: Stripe.Event;
  try {
    const payload = await rawWebhookBody(request);
    event = input.stripe.webhooks.constructEvent(payload, signature, input.signatureSecret);
    record = stripeEventRecord(event, input.account);
  } catch {
    return new Response(null, { status: 400 });
  }
  try {
    if (!record && input.resolveDispute) record = await input.resolveDispute(event);
    if (!record) return new Response(null, { status: 204 });
    if (await input.enqueue(record)) input.schedule(record.id);
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

type Provider = Pick<Stripe, "checkout" | "setupIntents" | "paymentMethods" | "subscriptions" | "subscriptionSchedules" | "invoices"
  | "invoicePayments" | "paymentIntents" | "charges" | "disputes" | "refunds">;
function matches(object: { id: string; livemode: boolean; customer: unknown }, work: Work) {
  return object.id === work.object && object.livemode === false && providerId(object.customer) === work.customer;
}

async function synchronizeSession(stripe: Provider, session: Stripe.Checkout.Session, work: Work,
  knownSetup?: Stripe.SetupIntent): Promise<EventResolution> {
  const attempt = z.uuid().safeParse(session.client_reference_id);
  const status = sessionStatus.safeParse(session.status);
  const mode = sessionMode.safeParse(session.mode);
  if (!attempt.success || !status.success || session.metadata?.patrigest_attempt !== attempt.data
    || session.livemode !== false || providerId(session.customer) !== work.customer
    || !session.id.startsWith("cs_test_") || !mode.success) {
    return { outcome: "ignored", code: "SESSION_MISMATCH" };
  }
  const sync: Sync = { attempt: attempt.data, session: session.id, status: status.data, mode: mode.data };
  const setupId = providerId(session.setup_intent);
  if (session.mode === "setup" && setupId) {
    const setup = knownSetup ?? await stripe.setupIntents.retrieve(setupId);
    const checked = setupStatus.safeParse(setup.status);
    if (setup.id !== setupId || !checked.success || setup.livemode !== false || providerId(setup.customer) !== work.customer
      || setup.metadata?.patrigest_attempt !== attempt.data) return { outcome: "ignored", code: "SETUP_MISMATCH" };
    if (status.data === "complete" && checked.data !== "succeeded") return { outcome: "retry", code: "SETUP_NOT_READY" };
    sync.setup = { id: setup.id, status: checked.data };
  } else if (session.mode === "setup" && status.data === "complete") {
    return { outcome: "retry", code: "SETUP_NOT_READY" };
  }
  return { outcome: "processed", code: "CHECKOUT_OBSERVED", sync };
}

export async function observeStripeTestEvent(stripe: Provider, work: Work,
  billing?: { admin: SupabaseClient<Database>; account: string }): Promise<EventResolution> {
  const kind = stripeTestEvents[work.type];
  if (!work.object.startsWith(objectPrefixes[kind])) return { outcome: "ignored", code: "OBJECT_MISMATCH" };
  if (kind === "checkout") {
    const session = await stripe.checkout.sessions.retrieve(work.object);
    return matches(session, work) ? synchronizeSession(stripe, session, work) : { outcome: "ignored", code: "SESSION_MISMATCH" };
  }
  if (kind === "setup") {
    const setup = await stripe.setupIntents.retrieve(work.object);
    const attempt = z.uuid().safeParse(setup.metadata?.patrigest_attempt);
    if (!matches(setup, work) || !attempt.success) {
      return { outcome: "ignored", code: "SETUP_MISMATCH" };
    }
    const sessions = await stripe.checkout.sessions.list({ customer: work.customer, limit: 100,
      created: { gte: setup.created - 24 * 60 * 60 } });
    const matching = sessions.data.filter(s => s.client_reference_id === attempt.data
      && providerId(s.setup_intent) === setup.id);
    if (sessions.has_more || matching.length !== 1) return { outcome: "retry", code: "SESSION_NOT_READY" };
    const session = await stripe.checkout.sessions.retrieve(matching[0].id);
    return synchronizeSession(stripe, session, work, setup);
  }
  if (kind === "invoice") {
    const invoice = await stripe.invoices.retrieve(work.object);
    if (!matches(invoice, work)) return { outcome: "ignored", code: "OBJECT_MISMATCH" };
    if (billing && invoice.status === "paid") {
      const subscription = providerId(invoice.parent?.subscription_details?.subscription);
      if (subscription && invoice.billing_reason === "subscription_create" && invoice.amount_paid > 0) {
        const cancellation = await billing.admin.rpc("requeue_test_trial_cancellation_for_paid_invoice", {
          p_account: billing.account, p_event: work.id, p_lease: work.lease, p_subscription: subscription,
        });
        if (cancellation.error) return { outcome: "retry", code: "TRIAL_CANCELLATION_LOOKUP_FAILED" };
        if (cancellation.data === true) return { outcome: "processed", code: "TRIAL_LATE_INVOICE_OBSERVED" };
      }
      return { outcome: "processed", code: await verifyAndProjectPaidInvoice(billing.admin, stripe, billing.account, work, invoice) };
    }
    return { outcome: "processed", code: "OBSERVED_ONLY" };
  }
  if (kind === "subscription") {
    const subscription = await stripe.subscriptions.retrieve(work.object);
    if (!matches(subscription, work)) return { outcome: "ignored", code: "OBJECT_MISMATCH" };
    if (billing) await publishObservedSubscription(billing.admin, billing.account, work.id, work.lease, subscription);
    return { outcome: "processed", code: "OBSERVED_ONLY" };
  }
  if (kind === "charge" || kind === "dispute") {
    if (!billing) return { outcome: "retry", code: "BILLING_REVIEW_DISABLED" };
    const snapshot = await inspectStripePaymentIncident(stripe, work.object, work.customer);
    if (!snapshot) return { outcome: "ignored", code: "INCIDENT_MISMATCH" };
    if (kind === "charge" && work.type === "charge.refunded") {
      const compensation = await billing.admin.rpc("is_test_trial_cancellation_refund", {
        p_account: billing.account, p_event: work.id, p_lease: work.lease,
      });
      if (compensation.error) return { outcome: "retry", code: "TRIAL_CANCELLATION_LOOKUP_FAILED" };
      if (compensation.data === true) return { outcome: "processed", code: "TRIAL_CANCELLATION_REFUND" };
    }
    const result = await billing.admin.rpc("record_test_payment_incident_details", {
      p_account: billing.account, p_event: work.id, p_lease: work.lease, p_intent: snapshot.intent,
      p_kind: snapshot.kind, p_status: snapshot.status, p_refunded: snapshot.refunded, p_captured: snapshot.captured,
      p_amount: snapshot.amount, p_stripe_reason: snapshot.reason, p_stripe_status: snapshot.stripeStatus, p_reply_by: snapshot.replyBy,
    });
    if (result.error || !result.data) return { outcome: "retry", code: "INCIDENT_RECORD_FAILED" };
    return { outcome: result.data === "INVOICE_UNLINKED" ? "retry" : "processed", code: result.data };
  }
  const object = kind === "paymentMethod" ? await stripe.paymentMethods.retrieve(work.object)
    : await stripe.subscriptionSchedules.retrieve(work.object);
  return matches(object, work) ? { outcome: "processed", code: "OBSERVED_ONLY" }
    : { outcome: "ignored", code: "OBJECT_MISMATCH" };
}

export async function enqueueStripeTestEvent(admin: SupabaseClient<Database>, account: string, record: EventRecord) {
  const result = await admin.rpc("receive_test_stripe_event", { p_account: account, p_event: record.id,
    p_type: record.type, p_object: record.object, p_customer: record.customer, p_created: record.created });
  if (result.error || result.data === null) throw new Error("STRIPE_WEBHOOK_ENQUEUE_FAILED");
  return result.data;
}

export async function processStripeTestEvent(admin: SupabaseClient<Database>, stripe: Stripe, account: string, event?: string) {
  const claim = await admin.rpc("claim_test_stripe_event", { p_account: account, ...(event ? { p_event: event } : {}) });
  if (claim.error) throw new Error("STRIPE_WEBHOOK_CLAIM_FAILED");
  if (claim.data === null) return false;
  const work = stripeEventLease.parse(claim.data);
  let resolution: EventResolution;
  try {
    if ((await stripe.accounts.retrieveCurrent()).id !== account) {
      resolution = { outcome: "retry", code: "STRIPE_ACCOUNT_MISMATCH" };
    } else {
      resolution = await observeStripeTestEvent(stripe, work, stripeTestBillingEnabled() ? { admin, account } : undefined);
    }
  } catch {
    resolution = { outcome: "retry", code: "STRIPE_READ_FAILED" };
  }
  const { sync } = resolution;
  const finish = await admin.rpc("finish_test_stripe_event", { p_account: account, p_event: work.id,
    p_lease: work.lease, p_outcome: resolution.outcome, p_code: resolution.code, ...(sync ? {
      p_attempt: sync.attempt, p_session: sync.session, p_session_status: sync.status, p_mode: sync.mode,
      ...(sync.setup ? { p_setup: sync.setup.id, p_setup_status: sync.setup.status } : {}),
    } : {}),
  });
  if (finish.error || finish.data !== true) throw new Error("STRIPE_WEBHOOK_FINISH_FAILED");
  return true;
}
