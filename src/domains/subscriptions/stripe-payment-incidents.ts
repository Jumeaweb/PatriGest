import type Stripe from "stripe";

type Provider = Pick<Stripe, "charges" | "disputes" | "refunds">;
type Reference = string | { id: string } | null | undefined;
const ref = (value: Reference) => typeof value === "string" ? value : value?.id;

export async function inspectStripePaymentIncident(stripe: Provider, object: string, customer?: string, live = false) {
  const dispute = object.startsWith("du_") ? await stripe.disputes.retrieve(object) : null;
  if ((!dispute && !object.startsWith("ch_")) || (dispute && (dispute.id !== object || dispute.livemode !== live))) return null;
  const chargeId = dispute ? ref(dispute.charge) : object;
  if (!chargeId?.startsWith("ch_")) return null;
  const charge = await stripe.charges.retrieve(chargeId);
  const subject = ref(charge.customer);
  const intent = ref(charge.payment_intent);
  if (charge.id !== chargeId || charge.livemode !== live || !charge.paid || !charge.captured
    || !subject?.startsWith("cus_") || (customer && customer !== subject) || !intent?.startsWith("pi_")
    || (dispute && ref(dispute.payment_intent) !== intent)) return null;
  const status = !dispute ? "refund" : dispute.status === "won" ? "won" : dispute.status === "lost" ? "lost"
    : dispute.reason === "fraudulent" ? "fraud" : "open";
  let refunded = 0;
  let refundReason: string | null = null;
  if (!dispute) {
    const refunds = await stripe.refunds.list({ charge: charge.id, limit: 100 });
    if (refunds.has_more || refunds.data.some(row => ref(row.charge) !== chargeId || ref(row.payment_intent) !== intent
      || row.currency !== charge.currency)) throw new Error("REFUND_INVENTORY_UNVERIFIED");
    const settled = refunds.data.filter(row => row.status === "succeeded");
    refunded = settled.reduce((sum, row) => sum + row.amount, 0);
    const reasons = new Set(settled.map(row => row.reason));
    if (reasons.size === 1) refundReason = settled[0].reason ?? null;
    if (refunded <= 0 || refunded > charge.amount_captured) throw new Error("REFUND_NOT_SETTLED");
  }
  return {
    customer: subject, intent, kind: dispute ? "dispute" : "refund",
    status, refunded, captured: charge.amount_captured,
    amount: dispute ? dispute.amount : refunded,
    reason: dispute?.reason ?? refundReason,
    stripeStatus: dispute?.status ?? "succeeded",
    replyBy: dispute?.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000).toISOString() : null,
  };
}
