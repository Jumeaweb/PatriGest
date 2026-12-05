import { summarizeBillingOperationsHealth, type BillingOperationAnomaly, type BillingOperationsHealth } from "../billing-operations-health";
import { BillingOperationReviewCounts } from "./billing-operation-review-counts";
import { BillingOperationReviewForm } from "./billing-operation-review-form";

const erasureReasons: Record<string, string> = {
  interrupted: "Exécution interrompue",
  review_required: "Contrôle préalable à reprendre",
  review_interrupted: "Réservation expirée",
  resume_required: "Effacement à reprendre",
  document_operations: "Opérations documentaires en cours",
  not_ready: "Candidature non admissible ou déjà réservée",
  stripe_unavailable: "Stripe indisponible",
  stripe_scope: "Contexte Stripe hors périmètre",
  stripe_inventory: "Inventaire Stripe incomplet",
  stripe_contract: "Contrat ou session Stripe encore actif",
  stripe_payment: "Paiement Stripe à vérifier",
  seal_declined: "Contrôles avant scellement à reprendre",
  confirmation_expired: "Confirmation non envoyée dans le délai",
  confirmation_unconfirmed: "Confirmation d’effacement non confirmée",
  worker_error: "Erreur technique lors de l’effacement",
};

export function BillingOperationsPanel({ health, executorEnabled }: {
  health: BillingOperationsHealth | null;
  executorEnabled: boolean;
}) {
  const totals = health ? summarizeBillingOperationsHealth(health) : null;

  return (
    <section aria-labelledby="billing-operations-title" className="mt-5 rounded-xl border border-slate-200 bg-white p-4">
      <h2 id="billing-operations-title" className="text-base font-bold">Supervision des traitements automatiques</h2>
      {!health || !totals ? (
        <p role="status" className="mt-2 text-sm text-slate-700">La supervision est momentanément indisponible.</p>
      ) : (
        <>
          <p className="mt-2 text-sm text-slate-700">
            Exécuteur périodique des effacements {executorEnabled && health.erasureEnabled ? "autorisé" : "désactivé"}.
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <AnomalyGroup title="Anomalies Stripe" count={totals.stripe.test + totals.stripe.live} items={health.stripe.map(row => ({
              key: `${row.mode}:${row.reason}`,
              label: `${row.mode === "test" ? "Test" : "Production"} · ${row.reason === "ERASURE_LATE_PAYMENT_REVIEW" ? "Paiement après scellement" : row.reason}`,
              count: row.count,
            }))} />
            <AnomalyGroup title="Notifications en échec terminal" count={totals.notifications} items={health.notifications.map(row => ({
              key: row.reason, label: row.reason, count: row.count,
            }))} />
            <AnomalyGroup title="Anomalies d’effacement" count={totals.erasures} items={health.erasures.map(row => ({
              key: row.reason, label: erasureReasons[row.reason] ?? row.reason, count: row.count,
            }))} />
          </div>
          {health.anomalies ? (
            <>
              <BillingOperationReviewCounts anomalies={health.anomalies} />
              {health.anomalies.length > 0 && (
                <>
                  <p className="mt-4 text-sm text-slate-700">Les anomalies affichées sont toujours signalées par les traitements. Leur examen administratif ne change pas leur état technique.</p>
                  <ul className="mt-2 space-y-2">
                    {health.anomalies.map(anomaly => <AnomalyDetails key={anomaly.id} anomaly={anomaly} />)}
                  </ul>
                </>
              )}
            </>
          ) : <p role="status" className="mt-3 text-sm text-slate-700">Les statuts d’examen sont momentanément indisponibles.</p>}
        </>
      )}
    </section>
  );
}

function AnomalyGroup({ title, count, items }: { title: string; count: number; items: { key: string; label: string; count: number }[] }) {
  return (
    <div className="min-w-0 rounded-lg bg-slate-50 p-3">
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-sm font-semibold">{title}</h3>
        <span className={count ? "rounded bg-amber-100 px-2 text-sm font-bold text-amber-950" : "px-2 text-sm font-semibold"}>{count}</span>
      </div>
      {count > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-slate-700">
          {items.map(item => <li key={item.key} className="break-words">{item.label} · {item.count}</li>)}
        </ul>
      )}
    </div>
  );
}

const dateFormat = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Paris",
});

function AnomalyDetails({ anomaly }: { anomaly: BillingOperationAnomaly }) {
  const title = anomaly.kind === "stripe"
    ? `Stripe ${anomaly.mode === "test" ? "Test" : "Production"}`
    : anomaly.kind === "notification" ? "Notification" : "Effacement";
  const reason = anomaly.reason === "ERASURE_LATE_PAYMENT_REVIEW" ? "Paiement après scellement" : erasureReasons[anomaly.reason] ?? anomaly.reason;

  return (
    <li className="rounded-lg border border-slate-200 p-3">
      <details>
        <summary className="cursor-pointer break-words text-sm font-semibold">
          {title} · {reason}
          <span className={anomaly.review ? "ml-2 rounded bg-slate-100 px-2 py-1 text-slate-800" : "ml-2 rounded bg-orange-100 px-2 py-1 text-orange-950"}>
            {anomaly.review ? "Examinée" : "À examiner"}
          </span>
        </summary>
        <p className="mt-2 text-sm font-semibold text-amber-900">Toujours signalée techniquement</p>
        <p className="break-all text-xs text-slate-600">Source technique {anomaly.source}</p>
        {anomaly.review ? (
          <div className="mt-2 space-y-1 text-sm text-slate-700">
            <p>Examinée le <time dateTime={anomaly.review.at}>{dateFormat.format(new Date(anomaly.review.at))}</time> (Paris)</p>
            <p className="break-all">Administrateur {anomaly.review.administrator}</p>
            <p className="whitespace-pre-wrap break-words">{anomaly.review.comment}</p>
          </div>
        ) : <BillingOperationReviewForm id={anomaly.id} />}
      </details>
    </li>
  );
}
