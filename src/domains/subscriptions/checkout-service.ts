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
import { processTestTrialSchedule, testTrialScheduleEnabled, trialSchedulePanel } from "./trial-schedule";
import { stripeTestBillingEnabled } from "./stripe-test-billing";

async function immediatePaymentEnabled(admin: ReturnType<typeof createAdminClient>, subject: { p_owner: string; p_account: string }) {
  if (!stripeTestBillingEnabled()) return false;
  const result = await admin.rpc("is_test_stripe_billing_account", subject);
  return !result.error && result.data === true;
}

function testConfig() {
  const key = process.env.STRIPE_TEST_SECRET_KEY;
  const account = process.env.STRIPE_TEST_ACCOUNT_ID;
  if (process.env.STRIPE_TEST_CHECKOUT_ENABLED !== "true" || !key || !/^(sk|rk)_test_[a-zA-Z0-9]+$/.test(key)
    || !account || !/^acct_[a-zA-Z0-9]+$/.test(account)) return null;
  return { key, account };
}

async function stripeTestClient(config: NonNullable<ReturnType<typeof testConfig>>) {
  const stripe = new Stripe(config.key, { apiVersion: "2026-11-18.endive", timeout: 5000, maxNetworkRetries: 1 });
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) throw new CheckoutError("configuration");
  return stripe;
}

export async function getCheckoutPanel(query: { checkout?: string | string[]; attempt?: string | string[] }) {
  const config = testConfig();
  if (!config) return null;
  const { userId } = await getAuthenticatedUser();
  const admin = createAdminClient();
  const subject = { p_owner: userId, p_account: config.account };
  let offer: CheckoutOffer;
  try {
    const result = await admin.rpc("get_test_checkout_offer", subject);
    if (result.error) throw new CheckoutError("configuration");
    const parsed = checkoutOffer.parse(result.data);
    if (parsed.status === "disabled") return null;
    offer = parsed;
    if (parsed.status === "ready" && parsed.intent === "subscribe_now") {
      if (!await immediatePaymentEnabled(admin, subject)) {
        offer = { status: "ineligible" };
      } else {
        try {
          const registered = await admin.rpc("get_test_billing_portal_subject", subject);
          if (registered.error) throw new CheckoutError("temporary");
          if (registered.data !== null) {
            const { customer, paid } = z.object({
              customer: z.string().regex(/^cus_[a-zA-Z0-9]+$/), paid: z.boolean(),
            }).parse(registered.data);
            if (paid) offer = { status: "existing" };
            else if (await hasBlockingTestStripeContract(await stripeTestClient(config), customer)) offer = { status: "pending" };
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
    if (!testTrialScheduleEnabled()) return undefined;
    const result = await admin.rpc("get_test_trial_schedule", subject);
    if (result.error) return undefined;
    return trialSchedulePanel.nullable().safeParse(result.data).data;
  })();
  let returned: CheckoutReturnStatus | null = null;
  let selectedCycle: CheckoutCycle | undefined;
  if (query.checkout === "return" || query.checkout === "cancel") {
    const id = z.uuid().safeParse(query.attempt);
    try {
      if (!id.success) return { offer, returned: "invalid" as const, schedule };
      const attempt = await admin.rpc("get_test_checkout_attempt", { ...subject, p_attempt: id.data });
      if (attempt.error) return { offer, returned: "unavailable" as const, schedule };
      const parsed = checkoutAttempt.safeParse(attempt.data);
      if (parsed.success) selectedCycle = parsed.data.cycle;
      returned = parsed.success
        ? await checkoutReturnStatus(await stripeTestClient(config), parsed.data, query.checkout === "cancel")
        : "invalid";
    } catch {
      returned = "unavailable";
    }
  }
  return { offer, returned, schedule, selectedCycle };
}

export async function changeTestTrialSchedule(attempt: string, action: "plan" | "cancel") {
  const config = testConfig();
  if (!config || !testTrialScheduleEnabled()) return "unavailable";
  const { userId } = await getAuthenticatedUser();
  const stripe = new Stripe(config.key, { apiVersion: "2026-11-18.endive", timeout: 5000, maxNetworkRetries: 1 });
  return processTestTrialSchedule(createAdminClient(), stripe, config.account, action, { owner: userId, attempt });
}

export async function openTestCheckout(input: { cycle: CheckoutCycle; version: string; conversion: boolean }) {
  const config = testConfig();
  if (!config) throw new CheckoutError("disabled");
  const { userId } = await getAuthenticatedUser();
  const admin = createAdminClient();
  const subject = { p_owner: userId, p_account: config.account };
  const status = await admin.rpc("get_test_checkout_offer", subject);
  if (status.error) throw new CheckoutError("configuration");
  const offer = checkoutOffer.parse(status.data);
  if (offer.status !== "ready") throw new CheckoutError(offer.status);
  if (offer.intent === "subscribe_now" && !await immediatePaymentEnabled(admin, subject)) throw new CheckoutError("disabled");
  if (offer.version !== input.version || offer.conversion !== input.conversion) throw new CheckoutError("changed");
  if (!offer.cycles.includes(input.cycle)) throw new CheckoutError("configuration");
  const stripe = await stripeTestClient(config);
  const origin = await getApplicationOrigin();
  return beginCheckout(stripe, {
    async reserve(customer) {
      const result = await admin.rpc("reserve_test_checkout", {
        ...subject, p_cycle: input.cycle, p_version: input.version, p_origin: origin,
        p_conversion: input.conversion, ...(customer ? { p_customer: customer } : {}),
      });
      if (result.error) throw new CheckoutError("temporary");
      return checkoutReservation.parse(result.data);
    },
    async record(attempt, session, state) {
      const result = await admin.rpc("record_test_checkout_session", {
        ...subject, p_attempt: attempt, p_session: session, p_state: state,
      });
      if (result.error || result.data !== true) throw new CheckoutError("temporary");
    },
  });
}
