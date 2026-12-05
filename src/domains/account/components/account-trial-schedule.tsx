"use client";

import { useActionState } from "react";
import { updateTestTrialSchedule } from "@/domains/subscriptions/checkout-actions";
import type { TrialSchedulePanel } from "@/domains/subscriptions/trial-schedule";
import { SubscriptionWarning } from "./subscription-warning";

const labels: Record<TrialSchedulePanel["state"], string> = {
  session_open: "Saisie du moyen de paiement en cours",
  verifying_setup: "Moyen de paiement en cours de vérification",
  awaiting_payment: "Moyen de paiement enregistré, planification en attente",
  scheduled: "Souscription programmée",
  cancel_pending: "Annulation en cours",
  canceled: "Demande de souscription annulée",
  consent: "Une nouvelle confirmation est nécessaire",
  elapsed: "Planification indisponible à cette échéance",
  verification: "Situation à vérifier",
  started: "Facturation démarrée dans Stripe",
};
const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris" });
const amount = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const confirmedStates = new Set<TrialSchedulePanel["state"]>(["scheduled", "canceled", "started"]);

export function AccountTrialSchedule({ schedule }: { schedule: TrialSchedulePanel | null }) {
  const [state, action, pending] = useActionState(updateTestTrialSchedule, { error: null });
  if (!schedule) return <p className="mt-3 text-sm text-slate-700">Aucune souscription programmée.</p>;
  const details = <>
    <p className="mt-1">Essentiel {schedule.cycle === "annual" ? "annuel" : "mensuel"} — {amount.format(schedule.cents / 100)}</p>
    {schedule.state === "scheduled" && <>
      <p className="mt-1">Début de facturation prévu le {date.format(new Date(schedule.startsAt))}, heure de Paris.</p>
      <p>Aucun prélèvement immédiat. L’annulation en ligne se ferme 90 secondes avant l’échéance.</p>
    </>}
    {schedule.state === "canceled" && <p className="mt-1">Votre essai se poursuit jusqu’à sa date initiale.</p>}
    {schedule.state === "consent" && <p className="mt-1">Annulez la demande puis confirmez de nouveau le tarif et la périodicité.</p>}
    {schedule.state === "verification" && <p className="mt-1">La dernière opération n’a pas pu être confirmée auprès de Stripe.</p>}
  </>;
  return <section className="mt-4 text-sm">
    {confirmedStates.has(schedule.state) ? <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-emerald-950">
      <h3 className="font-bold">{labels[schedule.state]}</h3>
      {details}
    </div> : <SubscriptionWarning title={labels[schedule.state]}>{details}</SubscriptionWarning>}
    {(schedule.canPlan || schedule.canCancel) && <form action={action} className="mt-3">
      <input type="hidden" name="attempt" value={schedule.id} />
      <div className="flex flex-wrap gap-2">
        {schedule.canPlan && <button className="button button-secondary" disabled={pending} name="operation" value="plan">
          {schedule.state === "verification" ? "Vérifier la planification" : "Confirmer la planification"}
        </button>}
        {schedule.canCancel && <button className="button button-secondary" disabled={pending} name="operation" value="cancel">
          {schedule.state === "scheduled" ? "Annuler la souscription programmée" : "Demander ou vérifier l’annulation"}
        </button>}
      </div>
      {pending && <SubscriptionWarning title="Vérification auprès de Stripe…" />}
    </form>}
    {state.error && <p className="mt-2 text-red-800" role="alert">{state.error}</p>}
  </section>;
}
