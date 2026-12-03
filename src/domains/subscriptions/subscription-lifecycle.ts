import { z } from "zod";

const date = z.iso.datetime({ offset: true }).nullable();
export const subscriptionLifecycleSchema = z.union([
  z.object({ suspendedSharedDossiers: z.number().int().nonnegative() }),
  z.object({
    state: z.enum(["active", "grace", "trial_suspended", "retention", "purge_eligible", "purge_irreversible", "unavailable"]),
    source: z.enum(["none", "trial", "commercial", "administrative", "legacy", "development"]),
    graceUntil: date,
    rightsUntil: date,
    suspendedAt: date,
    retentionUntil: date,
  }),
]);

export type SubscriptionLifecycle = z.infer<typeof subscriptionLifecycleSchema>;
