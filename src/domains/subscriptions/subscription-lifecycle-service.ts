import "server-only";

import { createClient } from "@/lib/supabase/server";
import { subscriptionLifecycleSchema } from "./subscription-lifecycle";

export async function getSubscriptionLifecycle() {
  const client = await createClient();
  const { data } = await client.rpc("get_current_subscription_lifecycle");
  const result = subscriptionLifecycleSchema.safeParse(data);
  return result.success ? result.data : null;
}
