import Link from "next/link";
import { ServerCog } from "lucide-react";
import { BillingOperationReviewCounts } from "./billing-operation-review-counts";
import { countBillingOperationReviews, summarizeBillingOperationsHealth, type BillingOperationAnomaly, type BillingOperationsHealth } from "../billing-operations-health";

export function BillingOperationsSummary({ health }: { health: BillingOperationsHealth | null }) {
  const totals = health ? summarizeBillingOperationsHealth(health) : null;

  return (
    <section aria-labelledby="billing-operations-summary-title" className="mt-5 rounded-xl border border-slate-200 bg-white p-4 shadow-[0_6px_18px_rgba(15,23,42,0.035)] sm:p-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#2563EB]">
            <ServerCog aria-hidden="true" size={18} />
          </span>
          <h2 id="billing-operations-summary-title" className="text-base font-bold">Anomalies techniques</h2>
        </div>
        <Link href="/administration/infrastructure" className="focus-ring rounded text-sm font-semibold text-[#2563EB] hover:underline">
          Voir Infrastructure
        </Link>
      </header>
      {health?.anomalies ? <BillingOperationReviewCounts anomalies={health.anomalies} /> : null}
      {totals && !health?.anomalies ? <p role="status" className="mt-3 text-sm text-slate-700">Les statuts d’examen sont momentanément indisponibles.</p> : null}
      {totals ? (
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          <div className="min-w-0 rounded-lg bg-slate-50 p-3">
            <h3 className="text-sm font-semibold">Anomalies Stripe</h3>
            <dl className="mt-2 grid grid-cols-2 gap-3">
              <AnomalyMetric label="Test" total={totals.stripe.test} anomalies={health?.anomalies?.filter(row => row.mode === "test")} />
              <AnomalyMetric label="Production" total={totals.stripe.live} anomalies={health?.anomalies?.filter(row => row.mode === "live")} />
            </dl>
          </div>
          <dl className="min-w-0 rounded-lg bg-slate-50 p-3">
            <AnomalyMetric label="Notifications en échec terminal" total={totals.notifications} anomalies={health?.anomalies?.filter(row => row.kind === "notification")} />
          </dl>
          <dl className="min-w-0 rounded-lg bg-slate-50 p-3">
            <AnomalyMetric label="Anomalies d’effacement" total={totals.erasures} anomalies={health?.anomalies?.filter(row => row.kind === "erasure")} />
          </dl>
        </div>
      ) : (
        <p role="status" className="mt-3 rounded-lg bg-slate-100 p-3 text-sm text-slate-700">Les compteurs sont momentanément indisponibles.</p>
      )}
    </section>
  );
}

function AnomalyMetric({ label, total, anomalies }: {
  label: string;
  total: number;
  anomalies?: BillingOperationAnomaly[];
}) {
  const review = anomalies ? countBillingOperationReviews(anomalies) : null;
  return (
    <div>
      <dt className="text-sm font-semibold">{label}</dt>
      <dd className="text-xl font-bold tabular-nums">{total}</dd>
      {review && <dd className="text-xs text-slate-700">{review.toReview} à examiner · {review.reviewed} examinées</dd>}
    </div>
  );
}
