import { z } from "zod";
import type Stripe from "stripe";
import type { StripeMode } from "./stripe-mode";

export const checkoutCycle = z.enum(["monthly", "annual"]);
export type CheckoutCycle = z.infer<typeof checkoutCycle>;
export const essentialAmount = { monthly: 300, annual: 3000 } as const;
const intent = z.enum(["setup_trial", "subscribe_now"]);
const date = z.iso.datetime({ offset: true });

export const checkoutOffer = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), intent, scheduledFor: date.nullable(),
    conversion: z.boolean(), version: z.string().regex(/^[0-9a-f]{32}$/), cycles: z.array(checkoutCycle).min(1) }),
  z.object({ status: z.enum(["disabled", "existing", "capacity", "trial_assignment", "ineligible", "configuration", "pending"]) }),
]);
export type CheckoutOffer = z.infer<typeof checkoutOffer>;

export const checkoutAttempt = z.object({
  id: z.uuid(), intent, state: z.string(), scheduledFor: date.nullable(),
  consentedAt: date, expiresAt: date, key: z.uuid(), sessionId: z.string().regex(/^cs_(test|live)_[a-zA-Z0-9]+$/).nullable(),
  origin: z.url(), stripeCustomer: z.string().regex(/^cus_[a-zA-Z0-9]+$/),
  stripePrice: z.string().regex(/^price_[a-zA-Z0-9]+$/), cycle: checkoutCycle,
});
type Attempt = z.infer<typeof checkoutAttempt>;

export const checkoutReservation = z.discriminatedUnion("status", [
  z.object({ status: z.literal("customer"), key: z.uuid() }),
  z.object({ status: z.literal("attempt"), attempt: checkoutAttempt, compatible: z.boolean() }),
  z.object({ status: z.enum(["disabled", "existing", "capacity", "trial_assignment", "ineligible", "configuration", "changed", "customer_review", "pending"]) }),
]);
type Reservation = z.infer<typeof checkoutReservation>;
type ObservedState = "session_open" | "awaiting_payment" | "expired";
type CheckoutStore = {
  reserve(customer?: string): Promise<Reservation>;
  record(attempt: string, session: string | null, state: ObservedState): Promise<void>;
};
type CheckoutProvider = Pick<Stripe, "customers" | "prices" | "subscriptions" | "subscriptionSchedules" | "checkout">;
type Session = Stripe.Checkout.Session;
export type CheckoutReturnStatus = "pending" | "setup_pending" | "open" | "abandoned" | "invalid" | "unavailable";

export const checkoutMessages = {
  disabled: "La souscription n’est pas disponible pour ce compte.",
  existing: "Un abonnement ou une souscription est déjà en cours.",
  capacity: "L’offre Essentiel permet au maximum deux dossiers actifs.",
  trial_assignment: "Votre attribution gratuite reste valable. La conversion pourra être proposée à la fin de votre essai.",
  ineligible: "Ce compte ne remplit pas les conditions de souscription.",
  configuration: "Le tarif Essentiel sélectionné est momentanément indisponible.",
  changed: "Votre situation a changé. Rechargez la page et vérifiez les nouvelles conditions.",
  customer_review: "La création du client Stripe doit être vérifiée avant une nouvelle tentative.",
  pending: "Une tentative est déjà en cours de vérification. Réessayez plus tard.",
  different: "Un autre choix est déjà ouvert dans Stripe. Sélectionnez à nouveau sa périodicité ou attendez son expiration.",
  expired: "La session a expiré. Vous pouvez relancer la souscription.",
  temporary: "Impossible de préparer Stripe Checkout pour le moment. Réessayez avec les mêmes choix.",
} as const;
type CheckoutIssue = keyof typeof checkoutMessages;
export class CheckoutError extends Error {
  readonly issue: CheckoutIssue;

  constructor(issue: CheckoutIssue) {
    super(checkoutMessages[issue]);
    this.issue = issue;
  }
}

function assertSession(session: Session, attempt: Attempt, mode: StripeMode) {
  const customer = typeof session.customer === "string" ? session.customer : session.customer?.id;
  if (session.livemode !== (mode === "live") || !session.id.startsWith(`cs_${mode}_`)
    || (attempt.sessionId && session.id !== attempt.sessionId) || customer !== attempt.stripeCustomer
    || session.client_reference_id !== attempt.id || session.metadata?.patrigest_attempt !== attempt.id
    || session.mode !== (attempt.intent === "setup_trial" ? "setup" : "subscription")) {
    throw new CheckoutError("temporary");
  }
}

function sessionParams(attempt: Attempt): Stripe.Checkout.SessionCreateParams {
  const callback = new URL("/parametres/compte", attempt.origin);
  callback.searchParams.set("vue", "abonnement");
  callback.searchParams.set("attempt", attempt.id);
  const metadata = { patrigest_attempt: attempt.id };
  const base: Stripe.Checkout.SessionCreateParams = {
    customer: attempt.stripeCustomer,
    client_reference_id: attempt.id,
    metadata,
    allowed_payment_method_types: ["card"],
    expires_at: Math.floor(Date.parse(attempt.expiresAt) / 1000),
    success_url: `${callback}&checkout=return`,
    cancel_url: `${callback}&checkout=cancel`,
  };
  if (attempt.intent === "setup_trial") {
    if (!attempt.scheduledFor) throw new CheckoutError("configuration");
    const amount = attempt.cycle === "monthly" ? "3 € par mois" : "30 € par an";
    const start = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris" })
      .format(new Date(attempt.scheduledFor));
    return { ...base, mode: "setup", currency: "eur", setup_intent_data: { metadata },
      custom_text: { submit: { message: `Essentiel — ${amount}. 0 € aujourd’hui. Début de facturation prévu le ${start}, heure de Paris. Gérez la planification depuis Mon compte.` } },
    };
  }
  return { ...base, mode: "subscription", line_items: [{ price: attempt.stripePrice, quantity: 1 }],
    subscription_data: { metadata } };
}

export async function validateCheckoutPrice(stripe: Pick<Stripe, "prices">, attempt: Pick<Attempt, "stripePrice" | "cycle">, mode: StripeMode = "test") {
  const price = await stripe.prices.retrieve(attempt.stripePrice);
  if (price.id !== attempt.stripePrice || price.livemode !== (mode === "live") || !price.active || price.currency !== "eur"
    || price.unit_amount !== essentialAmount[attempt.cycle] || price.billing_scheme !== "per_unit" || price.custom_unit_amount
    || price.recurring?.interval !== (attempt.cycle === "monthly" ? "month" : "year")
    || price.recurring.interval_count !== 1 || price.recurring.usage_type !== "licensed") {
    throw new CheckoutError("configuration");
  }
}

async function recoverSession(stripe: CheckoutProvider, attempt: Attempt) {
  const list = await stripe.checkout.sessions.list({ customer: attempt.stripeCustomer, limit: 100,
    created: { gte: Math.floor(Date.parse(attempt.consentedAt) / 1000) - 24 * 60 * 60 } });
  const found = list.data.filter((session) => session.client_reference_id === attempt.id);
  if (list.has_more || found.length > 1) throw new CheckoutError("pending");
  if (!found.length && list.data.some((session) => session.status === "open")) throw new CheckoutError("existing");
  return found[0];
}

export async function hasBlockingTestStripeContract(
  stripe: Pick<CheckoutProvider, "subscriptions" | "subscriptionSchedules">,
  customer: string,
) {
  const [subscriptions, schedules] = await Promise.all([
    stripe.subscriptions.list({ customer, status: "all", limit: 100 }),
    stripe.subscriptionSchedules.list({ customer, scheduled: true, limit: 1 }),
  ]);
  return subscriptions.has_more || subscriptions.data.some(s => s.status !== "canceled" && s.status !== "incomplete_expired")
    || schedules.data.length > 0 || schedules.has_more;
}

export async function beginCheckout(stripe: CheckoutProvider, store: CheckoutStore, now = Date.now(), mode: StripeMode = "test") {
  let reservation = await store.reserve();
  if (reservation.status === "customer") {
    // Same parameters and key on every retry. Email is never a customer lookup key.
    const customer = await stripe.customers.create({ metadata: { patrigest_provision: reservation.key } },
      { idempotencyKey: reservation.key });
    if (customer.livemode !== (mode === "live") || customer.metadata.patrigest_provision !== reservation.key) throw new CheckoutError("customer_review");
    reservation = await store.reserve(customer.id);
  }
  if (reservation.status !== "attempt") {
    throw new CheckoutError(reservation.status === "customer" ? "customer_review" : reservation.status);
  }
  const { attempt, compatible } = reservation;
  if (attempt.sessionId && !attempt.sessionId.startsWith(`cs_${mode}_`)) throw new CheckoutError("configuration");
  if (attempt.state !== "reserved" && attempt.state !== "session_open") throw new CheckoutError("pending");
  let session: Session | undefined = attempt.sessionId
    ? await stripe.checkout.sessions.retrieve(attempt.sessionId)
    : undefined;
  const remaining = Date.parse(attempt.expiresAt) - now;
  if (!session) {
    session = await recoverSession(stripe, attempt);
    if (!session) {
      if (remaining <= 0) {
        await store.record(attempt.id, null, "expired");
        throw new CheckoutError("expired");
      }
      if (!compatible) throw new CheckoutError("different");
      if (remaining <= 31 * 60_000) throw new CheckoutError("pending");
      await validateCheckoutPrice(stripe, attempt, mode);
      if (await hasBlockingTestStripeContract(stripe, attempt.stripeCustomer)) throw new CheckoutError("existing");
      session = await stripe.checkout.sessions.create(sessionParams(attempt), { idempotencyKey: attempt.key });
    }
  }
  assertSession(session, attempt, mode);
  if (session.status === "complete") {
    await store.record(attempt.id, session.id, "awaiting_payment");
    throw new CheckoutError("pending");
  }
  if (session.status === "expired") {
    await store.record(attempt.id, session.id, "expired");
    throw new CheckoutError("expired");
  }
  if (!compatible) throw new CheckoutError("different");
  if (remaining <= 0) throw new CheckoutError("pending");
  if (session.status !== "open" || !session.url) throw new CheckoutError("temporary");
  const destination = new URL(session.url);
  if (destination.origin !== "https://checkout.stripe.com" || destination.username || destination.password) throw new CheckoutError("temporary");
  await store.record(attempt.id, session.id, "session_open");
  return destination.href;
}

export async function checkoutReturnStatus(stripe: CheckoutProvider, attempt: Attempt, abandoned: boolean, mode: StripeMode = "test"): Promise<CheckoutReturnStatus> {
  if (!attempt.sessionId?.startsWith(`cs_${mode}_`)) return "invalid";
  const session = await stripe.checkout.sessions.retrieve(attempt.sessionId);
  assertSession(session, attempt, mode);
  if (session.status === "complete") return attempt.intent === "setup_trial" ? "setup_pending" : "pending";
  if (session.status === "expired") return "abandoned";
  if (session.status === "open") return abandoned ? "abandoned" : "open";
  return "unavailable";
}
