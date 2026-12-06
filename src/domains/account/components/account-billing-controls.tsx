"use client";

import { useActionState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { cancelBillingAtCadence, planBillingCadence, startBillingPortal, resumeBillingRenewal } from "@/domains/subscriptions/checkout-actions";

export function AccountBillingPortal() {
  const [state, action, pending] = useActionState(startBillingPortal, { error: null });
  return <form action={action} className="mt-4">
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Ouverture de Stripe…" : "Gérer la facturation dans Stripe"}
    </button>
    {state.error && <p role="alert" className="mt-2 text-sm text-red-800">{state.error}</p>}
  </form>;
}

export function AccountBillingRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    let remaining = 12;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      router.refresh();
      if (--remaining === 0) window.clearInterval(timer);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [active, router]);
  return null;
}

export function AccountResumeRenewal({ cancellation, nextPayment }: { cancellation: string; nextPayment: string }) {
  const [state, action, pending] = useActionState(resumeBillingRenewal, { error: null, confirmed: false });
  if (state.confirmed) return <>
    <p role="status" className="mt-3 text-sm text-green-900">Stripe a confirmé la reprise du renouvellement. Actualisation du compte en cours.</p>
    <AccountBillingRefresh active />
  </>;
  return <form action={action} className="mt-4 space-y-3">
    <input type="hidden" name="cancelAt" value={cancellation} />
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
      <span>Je confirme la reprise du renouvellement automatique. Prochaine échéance prévue {nextPayment}.</span>
    </label>
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Vérification auprès de Stripe…" : "Annuler la résiliation programmée"}
    </button>
    {state.error && <p role="alert" className="text-sm text-red-800">{state.error}</p>}
  </form>;
}

export function AccountPlanCadence({ effective, cycle, payment }: { effective: string; cycle: "monthly" | "annual"; payment: string }) {
  const [state, action, pending] = useActionState(planBillingCadence, { error: null });
  return <form action={action} className="mt-4 space-y-3">
    <input type="hidden" name="effective" value={effective} />
    <input type="hidden" name="cycle" value={cycle} />
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
      <span>Je confirme le changement à échéance. Prochain prélèvement {payment}, sans paiement aujourd’hui.</span>
    </label>
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Programmation en cours…" : cycle === "annual" ? "Passer au tarif annuel" : "Passer au tarif mensuel"}
    </button>
    {state.error && <p role="alert" className="text-sm text-red-800">{state.error}</p>}
  </form>;
}

export function AccountCancelCadence({ effective, date, isPending }: { effective: string; date: string; isPending: boolean }) {
  const [state, action, pending] = useActionState(cancelBillingAtCadence, { error: null, confirmed: false });
  if (state.confirmed) return <>
    <p role="status" className="mt-3 text-sm text-green-900">Stripe a confirmé la résiliation. Vos droits sont maintenus jusqu’au {date}.</p>
    <AccountBillingRefresh active />
  </>;
  return <form action={action} className="mt-4 space-y-3">
    {isPending && <p role="status" className="text-sm font-semibold text-orange-900">La résiliation est en attente de confirmation Stripe.</p>}
    <input type="hidden" name="effective" value={effective} />
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
      <span>Je confirme la fin de mon abonnement le {date}. Le changement de tarif programmé sera annulé. Mes droits restent valables jusqu’à cette date.</span>
    </label>
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Vérification auprès de Stripe…" : isPending ? "Vérifier et reprendre la résiliation" : "Confirmer la résiliation à échéance"}
    </button>
    {state.error && <p role="alert" className="text-sm text-red-800">{state.error}</p>}
  </form>;
}
