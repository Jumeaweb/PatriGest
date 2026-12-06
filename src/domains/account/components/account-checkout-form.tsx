"use client";

import { useActionState, useState } from "react";
import { startTestCheckout } from "@/domains/subscriptions/checkout-actions";
import type { CheckoutCycle, CheckoutOffer } from "@/domains/subscriptions/checkout";
import type { StripeMode } from "@/domains/subscriptions/stripe-mode";

type ReadyOffer = Extract<CheckoutOffer, { status: "ready" }>;
const terms: Record<CheckoutCycle, string> = { monthly: "3 € par mois", annual: "30 € par an" };

export function AccountCheckoutForm({ offer, selectedCycle, mode }: { offer: ReadyOffer; selectedCycle?: CheckoutCycle; mode: StripeMode }) {
  const [state, action, pending] = useActionState(startTestCheckout, { error: null });
  const [cycle, setCycle] = useState<CheckoutCycle | null>(selectedCycle && offer.cycles.includes(selectedCycle) ? selectedCycle : null);
  const firstPayment = offer.scheduledFor ? new Intl.DateTimeFormat("fr-FR", {
    dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris",
  }).format(new Date(offer.scheduledFor)) : null;

  return <form action={action} className="mt-4 space-y-3 border-t border-emerald-200 pt-4 text-sm">
    <input type="hidden" name="version" value={offer.version} />
    <input type="hidden" name="mode" value={mode} />
    <fieldset disabled={pending} className="space-y-2">
      <legend className="font-semibold">Périodicité</legend>
      {(["monthly", "annual"] as const).filter((entry) => offer.cycles.includes(entry)).map((entry) =>
        <label key={entry} className="flex items-center gap-2">
          <input type="radio" name="cycle" value={entry} required checked={cycle === entry} onChange={() => setCycle(entry)} />
          {entry === "monthly" ? "Mensuel" : "Annuel"} — {terms[entry]}
        </label>
      )}
    </fieldset>
    {cycle && <dl className="space-y-1">
      <div><dt className="inline font-semibold">Formule </dt><dd className="inline">Essentiel, {terms[cycle]}</dd></div>
      <div><dt className="inline font-semibold">Dû maintenant </dt><dd className="inline">{firstPayment ? "0 €" : cycle === "annual" ? "30 €" : "3 €"}</dd></div>
      {firstPayment && <div><dt className="inline font-semibold">Début de facturation prévu </dt><dd className="inline">{firstPayment}, à la fin de l’essai. Vous pouvez annuler la planification depuis Mon compte.</dd></div>}
    </dl>}
    <label className="flex items-start gap-2">
      <input type="checkbox" name="consent" value="yes" required className="mt-1" />
      <span>J’accepte la souscription Essentiel à {cycle ? terms[cycle] : "la périodicité choisie"}, avec renouvellement automatique{firstPayment ? ` à compter du ${firstPayment}` : ""}.</span>
    </label>
    {offer.conversion && <label className="flex items-start gap-2">
      <input type="checkbox" name="conversion" value="yes" required className="mt-1" />
      <span>Je demande la conversion de mon attribution gratuite vers Essentiel après confirmation serveur du premier paiement.</span>
    </label>}
    {state.error && <p role="alert" className="font-semibold text-red-800">{state.error}</p>}
    <button type="submit" disabled={pending || !cycle} aria-busy={pending} className="button button-primary w-full">
      {pending ? "Préparation de Stripe Checkout…" : mode === "test" ? "Souscrire à Essentiel en mode test" : "Souscrire à Essentiel"}
    </button>
  </form>;
}
