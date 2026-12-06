import "server-only";

import Stripe from "stripe";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { getApplicationOrigin } from "@/lib/auth/redirects";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  beginCheckout, checkoutAttempt, CheckoutError, checkoutOffer, checkoutReservation,
  checkoutReturnStatus, hasBlockingTestStripeContract, type CheckoutCycle, type CheckoutOffer, type CheckoutReturnStatus,
} from "./checkout";
import { processTestTrialSchedule, trialSchedulePanel } from "./trial-schedule";
import { stripeApiVersion, stripeModeConfig, stripeOperation, stripeWebhookSecret, type StripeMode } from "./stripe-mode";

async function immediatePaymentEnabled(admin: ReturnType<typeof createAdminClient>, subject: { p_owner: string; p_account: string }, mode: StripeMode) {
  if (!stripeModeConfig(mode, "BILLING")) return false;
  const result = await stripeOperation(admin, mode, "is_test_stripe_billing_account", subject);
  return !result.error && result.data === true;
}

function checkoutConfig(mode: StripeMode) {
  const config = stripeModeConfig(mode, "CHECKOUT");
  if (mode === "live" && (!stripeModeConfig(mode, "BILLING") || !stripeModeConfig(mode, "WEBHOOK") || !stripeWebhookSecret(mode))) return null;
  return config;
}

async function verifiedStripeClient(config: NonNullable<ReturnType<typeof checkoutConfig>>) {
  const stripe = new Stripe(config.key, { apiVersion: stripeApiVersion, timeout: 5000, maxNetworkRetries: 1 });
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) throw new CheckoutError("configuration");
  return stripe;
}

type CheckoutQuery = { checkout?: string | string[]; attempt?: string | string[] };

export async function getCheckoutPanel(query: CheckoutQuery) {
  return await checkoutPanelInMode(query, "live") ?? checkoutPanelInMode(query, "test");
}

async function checkoutPanelInMode(query: CheckoutQuery, mode: StripeMode) {
  const config = checkoutConfig(mode);
  if (!config) return null;
  const { userId } = await getAuthenticatedUser();
  const admin = createAdminClient();
  const subject = { p_owner: userId, p_account: config.account };
  let offer: CheckoutOffer;
  try {
    const result = await stripeOperation(admin, mode, "get_test_checkout_offer", subject);
    if (result.error) throw new CheckoutError("configuration");
    const parsed = checkoutOffer.parse(result.data);
    if (parsed.status === "disabled") return null;
    offer = parsed;
    if (parsed.status === "ready" && parsed.intent === "subscribe_now") {
      if (!await immediatePaymentEnabled(admin, subject, mode)) {
        offer = { status: "ineligible" };
      } else {
        try {
          const registered = await stripeOperation(admin, mode, "get_test_billing_portal_subject", subject);
          if (registered.error) throw new CheckoutError("temporary");
          if (registered.data !== null) {
            const { customer, paid } = z.object({
              customer: z.string().regex(/^cus_[a-zA-Z0-9]+$/), paid: z.boolean(),
            }).parse(registered.data);
            if (paid) offer = { status: "existing" };
            else if (await hasBlockingTestStripeContract(await verifiedStripeClient(config), customer)) offer = { status: "pending" };
          }
        } catch {
          offer = { status: "configuration" };
        }
      }
    }
  } catch {
    // Keep the account page available during application/SQL rollout.
    return null;
  }
  const schedule = await (async () => {
    if (!stripeModeConfig(mode, "TRIAL_SCHEDULE")) return undefined;
    const result = await stripeOperation(admin, mode, "get_test_trial_schedule", subject);
    if (result.error) return undefined;
    return trialSchedulePanel.nullable().safeParse(result.data).data;
  })();
  let returned: CheckoutReturnStatus | null = null;
  let selectedCycle: CheckoutCycle | undefined;
  if (query.checkout === "return" || query.checkout === "cancel", mode) {
    const id = z.uuid().safeParse(query.attempt);
    try {
      if (!id.success) return { offer, returned: "invalid" as const, schedule, mode };
      const attempt = await stripeOperation(admin, mode, "get_test_checkout_attempt", { ...subject, p_attempt: id.data });
      if (attempt.error) return { offer, returned: "unavailable" as const, schedule, mode };
      const parsed = checkoutAttempt.safeParse(attempt.data);
      if (parsed.success) selectedCycle = parsed.data.cycle;
      returned = parsed.success
        ? await checkoutReturnStatus(await verifiedStripeClient(config), parsed.data, query.checkout === "cancel", mode)
        : "invalid";
    } catch {
      returned = "unavailable";
    }
  }
  return { offer, returned, schedule, selectedCycle, mode };
}

export async function changeTestTrialSchedule(attempt: string, action: "plan" | "cancel", mode: StripeMode = "test") {
  const config = stripeModeConfig(mode, "TRIAL_SCHEDULE");
  if (!config) return "unavailable";
  const { userId } = await getAuthenticatedUser();
  const stripe = new Stripe(config.key, { apiVersion: stripeApiVersion, timeout: 5000, maxNetworkRetries: 1 });
  return processTestTrialSchedule(createAdminClient(), stripe, config.account, action, { owner: userId, attempt }, Date.now, mode);
}

export async function openTestCheckout(input: { cycle: CheckoutCycle; version: string; conversion: boolean }, mode: StripeMode = "test") {
  const config = checkoutConfig(mode);
  if (!config) throw new CheckoutError("disabled");
  const { userId } = await getAuthenticatedUser();
  const admin = createAdminClient();
  const subject = { p_owner: userId, p_account: config.account };
  const status = await stripeOperation(admin, mode, "get_test_checkout_offer", subject);
  if (status.error) throw new CheckoutError("configuration");
  const offer = checkoutOffer.parse(status.data);
  if (offer.status !== "ready") throw new CheckoutError(offer.status);
  if (offer.intent === "subscribe_now" && !await immediatePaymentEnabled(admin, subject, mode)) throw new CheckoutError("disabled");
  if (mode === "live" && offer.intent === "setup_trial" && !stripeModeConfig(mode, "TRIAL_SCHEDULE")) throw new CheckoutError("disabled");
  if (offer.version !== input.version || offer.conversion !== input.conversion) throw new CheckoutError("changed");
  if (!offer.cycles.includes(input.cycle)) throw new CheckoutError("configuration");
  const stripe = await verifiedStripeClient(config);
  const origin = await getApplicationOrigin();
  return beginCheckout(stripe, {
    async reserve(customer) {
      const result = await stripeOperation(admin, mode, "reserve_test_checkout", {
        ...subject, p_cycle: input.cycle, p_version: input.version, p_origin: origin,
        p_conversion: input.conversion, ...(customer ? { p_customer: customer } : {}),
      });
      if (result.error) throw new CheckoutError("temporary");
      return checkoutReservation.parse(result.data);
    },
    async record(attempt, session, state) {
      const result = await stripeOperation(admin, mode, "record_test_checkout_session", {
        ...subject, p_attempt: attempt, p_session: session, p_state: state,
      });
      if (result.error || result.data !== true) throw new CheckoutError("temporary");
    },
  }, Date.now(), mode);
}
