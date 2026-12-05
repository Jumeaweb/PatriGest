import Link from "next/link";
import type { SubscriptionLifecycle } from "@/domains/subscriptions/subscription-lifecycle";
import { SubscriptionWarning } from "./subscription-warning";

const date = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris",
});

export function SubscriptionLifecycleNotice({ lifecycle, onSubscriptionPage = false }: {
  lifecycle: SubscriptionLifecycle | null;
  onSubscriptionPage?: boolean;
}) {
  if (!lifecycle) return null;
  if ("suspendedSharedDossiers" in lifecycle) {
    if (lifecycle.suspendedSharedDossiers === 0) return null;
    return <SubscriptionWarning title="Accès à certains dossiers partagés suspendu">
      <p>Certains dossiers partagés sont indisponibles parce que leur propriétaire a perdu ses droits.
        Les partages encore valides seront rétablis quand le propriétaire retrouvera son accès.</p>
    </SubscriptionWarning>;
  }
  if (lifecycle.state === "grace" && lifecycle.graceUntil) {
    return <SubscriptionWarning title="Renouvellement en attente de paiement">
      <p>Vos droits sont maintenus jusqu’au {date.format(new Date(lifecycle.graceUntil))} (heure de Paris).
        Sans paiement vérifié à cette échéance, vos accès seront suspendus.</p>
      {!onSubscriptionPage && <Link className="auth-link" href="/parametres/compte?vue=abonnement">Consulter mon abonnement</Link>}
    </SubscriptionWarning>;
  }
  if (lifecycle.state === "active" && lifecycle.source === "administrative" && lifecycle.rightsUntil) {
    return <p role="status" className="mt-4 rounded-xl bg-blue-50 p-4 text-sm text-blue-950">
      Votre attribution administrative est valable jusqu’au {date.format(new Date(lifecycle.rightsUntil))} (heure de Paris).
    </p>;
  }
  if (!["trial_suspended", "retention", "purge_eligible", "purge_irreversible"].includes(lifecycle.state)) return null;
  return <SubscriptionWarning title={lifecycle.state === "purge_irreversible" ? "Suppression du compte en cours" : "Accès aux dossiers et documents suspendu"}>
    {lifecycle.suspendedAt && <p>Suspension depuis le {date.format(new Date(lifecycle.suspendedAt))} (heure de Paris).</p>}
    {lifecycle.retentionUntil && <p>Date prévisionnelle de suppression : {date.format(new Date(lifecycle.retentionUntil))} (heure de Paris).</p>}
    {lifecycle.state !== "purge_irreversible" && !onSubscriptionPage
      && <Link className="auth-link" href="/parametres/compte?vue=abonnement">Reprendre mon abonnement</Link>}
  </SubscriptionWarning>;
}
