import { recoverStripeWork } from "@/domains/subscriptions/stripe-http";

export const runtime = "nodejs";
export const maxDuration = 60;

export function GET(request: Request) {
  return recoverStripeWork(request, "test");
}
