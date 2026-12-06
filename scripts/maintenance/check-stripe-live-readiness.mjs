import Stripe from "stripe";
import { stripeApiVersion, stripeTestEvents } from "../../src/domains/subscriptions/stripe-test-webhook.ts";

export function parseLiveReadinessInput(env) {
  const values = {
    key: env.STRIPE_LIVE_SECRET_KEY,
    account: env.STRIPE_LIVE_ACCOUNT_ID,
    product: env.STRIPE_LIVE_ESSENTIAL_PRODUCT_ID,
    monthly: env.STRIPE_LIVE_ESSENTIAL_MONTHLY_PRICE_ID,
    annual: env.STRIPE_LIVE_ESSENTIAL_ANNUAL_PRICE_ID,
    portal: env.STRIPE_LIVE_PORTAL_CONFIGURATION_ID,
  };
  if (!/^(sk|rk)_live_[A-Za-z0-9]+$/.test(values.key ?? "")
    || !/^acct_[A-Za-z0-9]+$/.test(values.account ?? "")
    || !/^prod_[A-Za-z0-9]+$/.test(values.product ?? "")
    || !/^price_[A-Za-z0-9]+$/.test(values.monthly ?? "")
    || !/^price_[A-Za-z0-9]+$/.test(values.annual ?? "") || values.monthly === values.annual
    || !/^bpc_[A-Za-z0-9]+$/.test(values.portal ?? "")) throw new Error("LIVE_CONFIGURATION_INVALID");
  if (env.STRIPE_LIVE_WEBHOOK_ENDPOINT_ID && !/^we_[A-Za-z0-9]+$/.test(env.STRIPE_LIVE_WEBHOOK_ENDPOINT_ID)) {
    throw new Error("LIVE_ENDPOINT_ID_INVALID");
  }
  return { ...values, endpoint: env.STRIPE_LIVE_WEBHOOK_ENDPOINT_ID };
}

const objectId = value => typeof value === "string" ? value : value?.id;

export async function inspectLiveReadiness(stripe, config) {
  if ((await stripe.accounts.retrieveCurrent()).id !== config.account) throw new Error("LIVE_ACCOUNT_MISMATCH");
  const [product, monthly, annual, portal] = await Promise.all([
    stripe.products.retrieve(config.product),
    stripe.prices.retrieve(config.monthly),
    stripe.prices.retrieve(config.annual),
    stripe.billingPortal.configurations.retrieve(config.portal),
  ]);
  if (product.id !== config.product || !product.active || product.livemode !== true) throw new Error("LIVE_PRODUCT_MISMATCH");
  const priceMatches = (price, expected, interval, cents) =>
    price.id === expected && price.livemode === true && price.active && objectId(price.product) === product.id
    && price.currency === "eur" && price.type === "recurring" && price.billing_scheme === "per_unit"
    && price.unit_amount === cents && price.recurring?.interval === interval
    && price.recurring.interval_count === 1 && price.recurring.usage_type === "licensed";
  if (!priceMatches(monthly, config.monthly, "month", 300) || !priceMatches(annual, config.annual, "year", 3000)) {
    throw new Error("LIVE_PRICE_MISMATCH");
  }
  const f = portal.features;
  if (portal.id !== config.portal || portal.livemode !== true || !portal.active || portal.login_page?.enabled
    || f.subscription_update.enabled || !f.subscription_cancel.enabled || f.subscription_cancel.mode !== "at_period_end"
    || f.subscription_cancel.proration_behavior !== "none" || !f.invoice_history.enabled || !f.payment_method_update.enabled
    || f.customer_update.allowed_updates.some(field => !["name", "address", "tax_id"].includes(field))) {
    throw new Error("LIVE_PORTAL_MISMATCH");
  }
  if (!config.endpoint) return { account: "confirmed", prices: "confirmed", portal: "confirmed", endpoint: "not_supplied" };

  const endpoint = await stripe.webhookEndpoints.retrieve(config.endpoint);
  const knownEvents = Object.keys(stripeTestEvents);
  if (endpoint.id !== config.endpoint || endpoint.livemode !== true || endpoint.api_version !== stripeApiVersion
    || endpoint.url !== "https://www.patrigest.fr/api/stripe/webhook/live"
    || !knownEvents.every(event => endpoint.enabled_events.includes(event)) || endpoint.enabled_events.includes("*")) {
    throw new Error("LIVE_ENDPOINT_MISMATCH");
  }
  return { account: "confirmed", prices: "confirmed", portal: "confirmed", endpoint: endpoint.status };
}

if (import.meta.main) {
  try {
    const config = parseLiveReadinessInput(process.env);
    const stripe = new Stripe(config.key, { apiVersion: stripeApiVersion, timeout: 5000, maxNetworkRetries: 1 });
    console.log(JSON.stringify(await inspectLiveReadiness(stripe, config)));
  } catch (error) {
    // Stripe exceptions may contain request details. Only emit our own fixed error codes.
    const message = error instanceof Error ? error.message : "";
    console.error(/^LIVE_[A-Z_]+$/.test(message) ? message : "LIVE_READ_FAILED");
    process.exitCode = 1;
  }
}
