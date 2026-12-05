import Link from "next/link";
import { decidePaymentIncidentAction } from "../payment-incidents-actions";
import type { IncidentFilter, IncidentMode, PaymentIncidentOverview, PaymentIncidents } from "../services/payment-incidents-service";

const labels = {
  refund_partial: "Remboursement partiel",
  refund_historical: "Remboursement intégral d’une ancienne période",
  refund_current: "Remboursement intégral de la période courante",
  dispute_open: "Litige en cours",
  dispute_won: "Litige gagné",
  dispute_lost: "Litige perdu",
  fraud: "Signalement Stripe de fraude",
};

const filters: Record<IncidentFilter, string> = {
  all: "Tous", decision: "Décision requise", partial: "Remboursements partiels", total_refund: "Remboursements totaux",
  open: "Litiges ouverts", won: "Litiges remportés", lost: "Litiges perdus", treated: "Incidents traités",
};
const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Paris" });
const stripeStatuses: Record<string, string> = {
  succeeded: "Remboursement réussi", needs_response: "Réponse demandée", warning_needs_response: "Réponse demandée",
  under_review: "En cours d’examen", warning_under_review: "En cours d’examen", warning_closed: "Alerte clôturée",
  won: "Remporté", lost: "Perdu", prevented: "Évité",
};
const stripeReasons: Record<string, string> = {
  fraudulent: "Fraude", duplicate: "Double paiement", subscription_canceled: "Abonnement résilié",
  product_not_received: "Produit ou service non reçu", product_unacceptable: "Produit ou service non conforme",
  general: "Autre motif", credit_not_processed: "Crédit non traité", unrecognized: "Paiement non reconnu",
  requested_by_customer: "À la demande du client", expired_uncaptured_charge: "Autorisation expirée",
};

function IncidentCard({ item }: { item: PaymentIncidents[number] }) {
  const amount = new Intl.NumberFormat("fr-FR", { style: "currency", currency: item.currency }).format((item.amount_cents ?? item.amount_due_cents) / 100);
  return <article className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-base font-semibold">{labels[item.category]}</h2>
      <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${item.mode === "test" ? "bg-violet-100 text-violet-950" : "bg-slate-200 text-slate-950"}`}>{item.mode === "test" ? "Test" : "Production"}</span>
      {item.actionable && <span className="rounded-full bg-orange-100 px-2 py-0.5 text-xs font-semibold text-orange-950">Décision requise</span>}
    </div>
    <dl className="mt-3 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      <div><dt className="font-semibold">Compte</dt><dd className="break-all">{item.email ?? "Compte supprimé"}</dd></div>
      <div><dt className="font-semibold">Date de l’événement</dt><dd><time dateTime={item.occurred_at}>{date.format(new Date(item.occurred_at))}</time></dd></div>
      <div><dt className="font-semibold">{item.amount_cents === null ? "Montant de la facture" : "Montant de l’incident"}</dt><dd>{amount}</dd></div>
      <div><dt className="font-semibold">Motif Stripe</dt><dd>{item.stripe_reason ? stripeReasons[item.stripe_reason] ?? item.stripe_reason : "Non renseigné"}</dd></div>
      <div><dt className="font-semibold">Statut Stripe</dt><dd>{item.stripe_status ? stripeStatuses[item.stripe_status] ?? item.stripe_status : "Non enregistré"}</dd></div>
      {item.reply_by && <div><dt className="font-semibold">Échéance de réponse</dt><dd><time dateTime={item.reply_by}>{date.format(new Date(item.reply_by))}</time></dd></div>}
    </dl>
    <p className="mt-3 break-all text-xs text-slate-600">{item.stripe_object_id}</p>
    {item.disposition && <div className="mt-3 text-sm">
      <p className="font-semibold">{item.disposition === "maintain" ? "Droits maintenus" : "Suspension décidée"}{item.decided_at && ` · ${date.format(new Date(item.decided_at))}`}</p>
      {item.decision_reason && <p className="wrap-break-word">{item.decision_reason}</p>}
    </div>}
    {!item.current && <p className="mt-2 text-sm">Un événement plus récent est disponible.</p>}
    {item.current && !item.disposition && !item.actionable && <p className="mt-2 text-sm">Les échéances et droits existants continuent de s’appliquer.</p>}
    {item.actionable && <form action={decidePaymentIncidentAction} className="mt-3 grid max-w-lg gap-2">
          <input type="hidden" name="incident" value={item.id} />
          <label className="text-sm">Motif de la décision
            <textarea name="reason" required maxLength={500} className="mt-1 block w-full rounded border border-slate-300 p-2" />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="button button-secondary" name="decision" value="maintain">Maintenir les droits</button>
            <button type="submit" className="button button-secondary" name="decision" value="suspend">Suspendre les droits</button>
          </div>
    </form>}
  </article>;
}

export function PaymentIncidentsPanel({ result, filter, mode, page, status }: {
  result: PaymentIncidentOverview | null; filter: IncidentFilter; mode: IncidentMode; page: number; status?: string;
}) {
  const href = (nextFilter: IncidentFilter, nextMode: IncidentMode, nextPage = 1) =>
    `/administration/incidents-paiement?filtre=${nextFilter}&environnement=${nextMode}&page=${nextPage}`;
  const lastPage = Math.max(1, Math.ceil((result?.total ?? 0) / 25));
  return <section id="incidents-stripe" className="mt-6 space-y-4" aria-label="Remboursements et litiges Stripe">
    {status === "enregistre" && <p role="status" className="rounded-xl bg-emerald-50 p-3 text-emerald-950">Décision enregistrée.</p>}
    {status === "refuse" && <p role="alert" className="rounded-xl bg-red-50 p-3 text-red-950">La décision a été refusée. Vérifiez l’état actuel chez Stripe et le motif saisi.</p>}
    <nav aria-label="Environnements Stripe" className="flex flex-wrap gap-2">
      {(["all", "test", "live"] as const).map(entry => <Link key={entry} href={href(filter, entry)} aria-current={mode === entry ? "page" : undefined} className={`button button-secondary ${mode === entry ? "ring-2 ring-blue-600" : ""}`}>
        {entry === "all" ? "Tous les environnements" : entry === "test" ? "Test" : "Production"}
      </Link>)}
    </nav>
    {!result ? <p role="status">Le suivi des incidents est temporairement indisponible.</p> : <>
      <nav aria-label="Filtres d’incidents" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {(Object.keys(filters) as IncidentFilter[]).map(entry => <Link key={entry} href={href(entry, mode)} aria-current={filter === entry ? "page" : undefined} className={`focus-ring flex min-w-0 items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white p-2 text-sm font-semibold sm:p-3 ${filter === entry ? "ring-2 ring-blue-600" : ""}`}>
          <span>{filters[entry]}</span><span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5">{result.counts[entry]}</span>
        </Link>)}
      </nav>
      {result.items.length === 0 && <p>Aucun incident pour ces filtres.</p>}
      {result.items.map(item => <IncidentCard key={item.id} item={item} />)}
      {(page > 1 || lastPage > 1) && <nav aria-label="Pagination des incidents" className="flex flex-wrap items-center gap-3">
        {page > 1 && <Link className="button button-secondary" href={href(filter, mode, Math.min(lastPage, page - 1))}>Précédente</Link>}
        <span className="text-sm">Page {page} sur {lastPage}</span>
        {page < lastPage && <Link className="button button-secondary" href={href(filter, mode, page + 1)}>Suivante</Link>}
      </nav>}
    </>}
  </section>;
}
