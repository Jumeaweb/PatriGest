"use client";

import { useActionState, useState } from "react";
import { startTestCheckout } from "@/domains/subscriptions/checkout-actions";
import type { CheckoutCycle, CheckoutOffer } from "@/domains/subscriptions/checkout";

type ReadyOffer = Extract<CheckoutOffer, { status: "ready" }>;
const terms: Record<CheckoutCycle, string> = { monthly: "3 € par mois", annual: "30 € par an" };

export function AccountCheckoutForm({ offer }: { offer: ReadyOffer }) {
  const [state, action, pending] = useActionState(startTestCheckout, { error: null });
  const [cycle, setCycle] = useState<CheckoutCycle>(offer.cycles.includes("monthly") ? "monthly" : "annual");
  const firstPayment = offer.scheduledFor ? new Intl.DateTimeFormat("fr-FR", {
    dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris",
  }).format(new Date(offer.scheduledFor)) : null;

  return <form action={action} className="mt-4 space-y-3 border-t border-emerald-200 pt-4 text-sm">
    <input type="hidden" name="version" value={offer.version} />
    <fieldset disabled={pending} className="space-y-2">
      <legend className="font-semibold">Périodicité</legend>
      {(["monthly", "annual"] as const).filter((entry) => offer.cycles.includes(entry)).map((entry) =>
        <label key={entry} className="flex items-center gap-2">
          <input type="radio" name="cycle" value={entry} checked={cycle === entry} onChange={() => setCycle(entry)} />
          {entry === "monthly" ? "Mensuel" : "Annuel"} — {terms[entry]}
        </label>
      )}
    </fieldset>
    <p>{firstPayment
      ? `Aucun prélèvement à cette étape. Premier prélèvement prévu au plus tôt le ${firstPayment}, à la fin de votre essai.`
      : "Le premier prélèvement de test intervient lors de la validation dans Stripe."}</p>
    <label className="flex items-start gap-2">
      <input type="checkbox" name="consent" value="yes" required className="mt-1" />
      <span>J’accepte la souscription Essentiel à {terms[cycle]}, avec renouvellement automatique{firstPayment ? ` à compter du ${firstPayment}` : ""}.</span>
    </label>
    {offer.conversion && <label className="flex items-start gap-2">
      <input type="checkbox" name="conversion" value="yes" required className="mt-1" />
      <span>Je demande la conversion de mon attribution gratuite vers Essentiel après confirmation serveur du premier paiement.</span>
    </label>}
    {state.error && <p role="alert" className="font-semibold text-red-800">{state.error}</p>}
    <button type="submit" disabled={pending} aria-busy={pending} className="button button-primary w-full">
      {pending ? "Préparation de Stripe Checkout…" : "Souscrire à Essentiel en mode test"}
    </button>
  </form>;
}
