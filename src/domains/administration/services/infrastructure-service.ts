import "server-only";

import { unstable_cache } from "next/cache";
import { z } from "zod";
import { collectInfrastructureStatuses, type InfrastructureAdapters } from "../infrastructure-monitoring";
import { requirePlatformAdministrator } from "./administration-service";
import { getGandiInfrastructure } from "./gandi-infrastructure-service";
import { withInfrastructureTimeout } from "./infrastructure-http";
import { getResendInfrastructure } from "./resend-infrastructure-service";
import { getSupabaseInfrastructure } from "./supabase-infrastructure-service";
import { getVercelInfrastructure } from "./vercel-infrastructure-service";

const adapters: InfrastructureAdapters = {
  supabase: () => withInfrastructureTimeout(getSupabaseInfrastructure),
  vercel: () => withInfrastructureTimeout(getVercelInfrastructure),
  resend: () => withInfrastructureTimeout(getResendInfrastructure),
  gandi: () => withInfrastructureTimeout(getGandiInfrastructure),
};

const getCachedInfrastructureStatuses = unstable_cache(
  () => collectInfrastructureStatuses(adapters),
  ["administration-infrastructure-v1"],
  { revalidate: 300 },
);

const anomaly = z.object({ reason: z.string(), count: z.number().int().positive() });
const billingOperationsHealth = z.object({
  erasureEnabled: z.boolean(),
  stripe: z.array(anomaly.extend({ mode: z.enum(["test", "live"]) })),
  notifications: z.array(anomaly),
  erasures: z.array(anomaly),
});
export type BillingOperationsHealth = z.infer<typeof billingOperationsHealth>;

export async function getInfrastructureDashboard() {
  const { supabase } = await requirePlatformAdministrator();
  const [results, health] = await Promise.all([
    getCachedInfrastructureStatuses(),
    withInfrastructureTimeout(async signal => supabase.rpc("get_billing_operations_health").abortSignal(signal))
      .then(({ data, error }) => error ? null : billingOperationsHealth.safeParse(data).data ?? null)
      .catch(() => null),
  ]);
  return { results, health, executorEnabled: process.env.LIFECYCLE_ERASURE_EXECUTOR_ENABLED === "true" };
}
