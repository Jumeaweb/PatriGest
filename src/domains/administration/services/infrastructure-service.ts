import "server-only";

import { unstable_cache } from "next/cache";
import { cache } from "react";
import { billingOperationsHealth } from "../billing-operations-health";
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

const getInfrastructureAdministrator = cache(requirePlatformAdministrator);

export const getBillingOperationsHealth = cache(async () => {
  const { supabase } = await getInfrastructureAdministrator();
  try {
    const { data, error } = await withInfrastructureTimeout(
      async signal => supabase.rpc("get_billing_operations_health").abortSignal(signal),
    );
    return error ? null : billingOperationsHealth.safeParse(data).data ?? null;
  } catch {
    return null;
  }
});

export async function getInfrastructureDashboard() {
  await getInfrastructureAdministrator();
  const [results, health] = await Promise.all([
    getCachedInfrastructureStatuses(),
    getBillingOperationsHealth(),
  ]);
  return { results, health, executorEnabled: process.env.LIFECYCLE_ERASURE_EXECUTOR_ENABLED === "true" };
}
