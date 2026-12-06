import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/types/database";

export type StripeMode = "test" | "live";
type StripeFeature = "CHECKOUT" | "WEBHOOK" | "BILLING" | "TRIAL_SCHEDULE" | "CADENCE" | "ERASURE_REVIEW";
export const stripeApiVersion = "2026-11-18.endive";

export function stripeModeConfig(mode: StripeMode, feature: StripeFeature, env = process.env) {
  const prefix = mode === "live" ? "STRIPE_LIVE" : "STRIPE_TEST";
  const key = env[prefix + "_SECRET_KEY"];
  const account = env[prefix + "_ACCOUNT_ID"];
  const validKey = mode === "live" ? /^(sk|rk)_live_[A-Za-z0-9]+$/ : /^(sk|rk)_test_[A-Za-z0-9]+$/;
  if (env[prefix + "_" + feature + "_ENABLED"] !== "true" || !key || !validKey.test(key)
    || !account || !/^acct_[A-Za-z0-9]+$/.test(account)) return null;
  return { mode, key, account };
}

export function stripeWebhookSecret(mode: StripeMode, env = process.env) {
  const secret = mode === "live" ? env.STRIPE_LIVE_WEBHOOK_SECRET : env.STRIPE_TEST_WEBHOOK_SECRET;
  const other = mode === "live" ? env.STRIPE_TEST_WEBHOOK_SECRET : env.STRIPE_LIVE_WEBHOOK_SECRET;
  return secret && /^whsec_[A-Za-z0-9_-]+$/.test(secret) && (mode === "test" || !other || secret !== other) ? secret : null;
}

type BillingOperations =
  | "get_test_checkout_offer"
  | "reserve_test_checkout"
  | "get_test_checkout_attempt"
  | "record_test_checkout_session"
  | "is_test_stripe_billing_account"
  | "get_test_billing_portal_subject"
  | "get_test_trial_schedule"
  | "claim_test_trial_schedule"
  | "authorize_test_trial_schedule_create"
  | "finish_test_trial_schedule"
  | "get_test_trial_cancellation_queue"
  | "remember_test_trial_cancel_subscription"
  | "remember_test_trial_cancel_charge"
  | "is_test_trial_cancellation_refund"
  | "requeue_test_trial_cancellation_for_paid_invoice"
  | "receive_test_stripe_event"
  | "claim_test_stripe_event"
  | "finish_test_stripe_event"
  | "get_test_stripe_event_queue"
  | "observe_test_stripe_subscription"
  | "get_test_billing_contract_source"
  | "project_test_stripe_invoice"
  | "record_test_payment_incident_details"
  | "decide_test_payment_incident"
  | "reserve_test_cadence_change"
  | "bind_test_cadence_schedule"
  | "request_test_cadence_cancellation"
  | "get_test_cadence_cancellation_queue"
  | "confirm_test_cadence_cancellation";
type Functions = Database["public"]["Functions"];

export async function stripeOperation<Name extends BillingOperations>(
  admin: Pick<SupabaseClient<Database>, "rpc">, mode: StripeMode,
  name: Name, args: Functions[Name]["Args"],
): Promise<{ data: Functions[Name]["Returns"] | null; error: PostgrestError | null }> {
  const result = mode === "live"
    ? await admin.rpc("run_stripe_live_operation", { p_operation: name.replace("_test_", "_"), p_input: args as Json })
    : await admin.rpc(name, args as never);
  return { data: result.data as Functions[Name]["Returns"] | null, error: result.error };
}
