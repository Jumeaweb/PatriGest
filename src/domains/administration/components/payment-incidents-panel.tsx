import { decidePaymentIncidentAction } from "../payment-incidents-actions";
import type { PaymentIncidents } from "../services/payment-incidents-service";

const labels = {
  refund_partial: "Remboursement partiel",
  refund_historical: "Remboursement intégral d’une ancienne période",
  refund_current: "Remboursement intégral de la période courante",
  dispute_open: "Litige en cours",
  dispute_won: "Litige gagné",
  dispute_lost: "Litige perdu",
  fraud: "Signalement Stripe de fraude",
};

export function PaymentIncidentsPanel({ items, status }: { items: PaymentIncidents | null; status?: string }) {
  return <section id="incidents-stripe" className="mt-6 rounded-xl border border-slate-200 bg-white p-4">
    <h2 className="text-lg font-semibold">Remboursements et litiges Stripe Test</h2>
    {status === "enregistre" && <p role="status">Décision enregistrée.</p>}
    {status === "refuse" && <p role="alert">La décision a été refusée. Vérifiez l’état actuel chez Stripe et le motif saisi.</p>}
    {!items && <p role="status">Le suivi des incidents est temporairement indisponible.</p>}
    {items?.length === 0 && <p>Aucun incident Stripe lié à un paiement vérifié.</p>}
    {items?.map(item => {
      const actionable = item.current && !item.disposition && ["refund_current", "dispute_lost", "fraud"].includes(item.category);
      return <article key={item.id} className="mt-3 border-t border-slate-200 pt-3">
        <h3 className="font-semibold">{labels[item.category]}</h3>
        <p className="text-sm">{item.email ?? "Compte supprimé"} · {item.stripe_object_id}</p>
        {!item.current ? <p className="text-sm">Un événement plus récent est disponible.</p>
          : item.disposition ? <p className="text-sm">{item.disposition === "maintain" ? "Droits maintenus" : "Suspension décidée"}</p>
            : !actionable && <p className="text-sm">Les échéances et droits existants continuent de s’appliquer.</p>}
        {actionable && <form action={decidePaymentIncidentAction} className="mt-2 grid max-w-lg gap-2">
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
    })}
  </section>;
}
