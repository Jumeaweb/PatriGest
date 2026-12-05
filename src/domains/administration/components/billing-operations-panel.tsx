import type { BillingOperationsHealth } from "../services/infrastructure-service";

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
  return (
    <section aria-labelledby="billing-operations-title" className="mt-5 rounded-xl border border-slate-200 bg-white p-4">
      <h2 id="billing-operations-title" className="text-base font-bold">Traitements de facturation</h2>
      {!health ? (
        <p role="status" className="mt-2 text-sm text-slate-700">La supervision est momentanément indisponible.</p>
      ) : (
        <>
          <p className="mt-2 text-sm text-slate-700">
            Exécuteur périodique des effacements {executorEnabled && health.erasureEnabled ? "autorisé" : "désactivé"}.
          </p>
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <AnomalyGroup title="Événements Stripe à examiner" items={health.stripe.map(row => ({
              key: `${row.mode}:${row.reason}`,
              label: `${row.mode === "test" ? "Test" : "Production"} · ${row.reason === "ERASURE_LATE_PAYMENT_REVIEW" ? "Paiement après scellement" : row.reason}`,
              count: row.count,
            }))} />
            <AnomalyGroup title="Notifications en échec terminal" items={health.notifications.map(row => ({
              key: row.reason, label: row.reason, count: row.count,
            }))} />
            <AnomalyGroup title="Effacements à examiner" items={health.erasures.map(row => ({
              key: row.reason, label: erasureReasons[row.reason] ?? row.reason, count: row.count,
            }))} />
          </div>
        </>
      )}
    </section>
  );
}

function AnomalyGroup({ title, items }: { title: string; items: { key: string; label: string; count: number }[] }) {
  const count = items.reduce((total, item) => total + item.count, 0);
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
