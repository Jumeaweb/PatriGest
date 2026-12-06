import { stripeWebhook } from "@/domains/subscriptions/stripe-http";

export const runtime = "nodejs";
export const maxDuration = 45;

export function POST(request: Request) {
  return stripeWebhook(request, "test");
}
