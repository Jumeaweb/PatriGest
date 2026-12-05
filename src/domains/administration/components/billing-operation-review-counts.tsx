import { countBillingOperationReviews, type BillingOperationAnomaly } from "../billing-operations-health";

export function BillingOperationReviewCounts({ anomalies }: { anomalies: BillingOperationAnomaly[] }) {
  const counts = countBillingOperationReviews(anomalies);
  return (
    <dl className="mt-3 grid grid-cols-3 gap-2 text-center text-sm">
      <div className="rounded-lg bg-orange-50 p-2 text-orange-950"><dt>À examiner</dt><dd className="font-bold">{counts.toReview}</dd></div>
      <div className="rounded-lg bg-slate-100 p-2"><dt>Examinées</dt><dd className="font-bold">{counts.reviewed}</dd></div>
      <div className="rounded-lg bg-slate-100 p-2"><dt>Total</dt><dd className="font-bold">{counts.total}</dd></div>
    </dl>
  );
}
