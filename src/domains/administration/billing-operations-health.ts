import { z } from "zod";

const anomaly = z.object({ reason: z.string(), count: z.number().int().positive() });

export const anomalyId = z.string().regex(/^[0-9a-f]{64}$/);

const anomalyDetails = z.object({
  id: anomalyId,
  kind: z.enum(["stripe", "notification", "erasure"]),
  reason: z.string(),
  source: z.string(),
  mode: z.enum(["test", "live"]).nullable(),
  review: z.object({ at: z.iso.datetime({ offset: true }), administrator: z.uuid(), comment: z.string() }).nullable(),
});

export type BillingOperationAnomaly = z.infer<typeof anomalyDetails>;

export const billingOperationsHealth = z.object({
  erasureEnabled: z.boolean(),
  stripe: z.array(anomaly.extend({ mode: z.enum(["test", "live"]) })),
  notifications: z.array(anomaly),
  erasures: z.array(anomaly),
  anomalies: z.array(anomalyDetails).optional(),
});

export type BillingOperationsHealth = z.infer<typeof billingOperationsHealth>;

export function summarizeBillingOperationsHealth(health: BillingOperationsHealth) {
  const stripe = { test: 0, live: 0 };
  for (const row of health.stripe) stripe[row.mode] += row.count;

  return {
    stripe,
    notifications: health.notifications.reduce((total, row) => total + row.count, 0),
    erasures: health.erasures.reduce((total, row) => total + row.count, 0),
  };
}

export function countBillingOperationReviews(anomalies: BillingOperationAnomaly[]) {
  const reviewed = anomalies.filter(anomaly => anomaly.review !== null).length;
  return { toReview: anomalies.length - reviewed, reviewed, total: anomalies.length };
}

export function infrastructureBadgeCount(count: number | undefined) {
  return count !== undefined && count > 0 ? count : undefined;
}
