import Link from "next/link";
import { Archive, Clock3, CreditCard, Database, FileText, ShieldCheck } from "lucide-react";
import { COMMERCIAL_PRICING_PLANS } from "@/lib/pricing";
import type { AccountDossierCapacityResult } from "../account-dossier-capacity";
import { AccountDossierCapacity } from "./account-dossier-capacity";
import { isAccountTrialRestricted, type AccountTrialState } from "@/domains/trials/trial-state";
import { checkoutMessages, type CheckoutCycle, type CheckoutOffer, type CheckoutReturnStatus } from "@/domains/subscriptions/checkout";
import { AccountCheckoutForm } from "./account-checkout-form";
import { AccountTrialSchedule } from "./account-trial-schedule";
import type { TrialSchedulePanel } from "@/domains/subscriptions/trial-schedule";
import type { BillingAccountResult, getBillingInvoices } from "@/domains/subscriptions/billing-account-service";
import type { StripeMode } from "@/domains/subscriptions/stripe-mode";
import { AccountBillingPortal, AccountBillingRefresh, AccountCancelCadence, AccountPlanCadence, AccountResumeRenewal } from "./account-billing-controls";
import { SubscriptionWarning } from "./subscription-warning";

const checkoutReturnMessages: Record<CheckoutReturnStatus, string> = {
  open: "La session Stripe est toujours ouverte. Vous pouvez la reprendre avec la même périodicité.",
  abandoned: "Vous avez quitté Stripe. Sélectionnez la même périodicité pour reprendre, ou relancez la demande si la session a expiré.",
  pending: "Votre souscription Stripe est en cours de vérification. La confirmation peut prendre quelques minutes. Aucun nouveau paiement n’est nécessaire.",
  setup_pending: "La saisie du moyen de paiement est terminée dans Stripe. La planification du premier prélèvement reste en attente. Votre essai continue.",
  invalid: "Cette tentative Stripe est introuvable pour votre compte.",
  unavailable: "Impossible de vérifier l’état de cette tentative Stripe pour le moment.",
};

function SubscriptionCheckoutReturnNotice({ status }: { status: CheckoutReturnStatus }) {
  const message = checkoutReturnMessages[status];
  if (status === "pending" || status === "setup_pending") {
    return <SubscriptionWarning title={status === "pending" ? "Souscription en cours de vérification" : "Premier prélèvement en attente de planification"}>
      <p>{message}</p>
    </SubscriptionWarning>;
  }
  if (status === "invalid" || status === "unavailable") {
    return <p role="alert" className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-950">{message}</p>;
  }
  return <p role="status" className="mt-3 rounded-xl bg-blue-50 p-3 text-sm text-blue-950">{message}</p>;
}

const billingDate = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "Europe/Paris" });
const billingAmount = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

export function AccountSubscriptionView({ dossierCapacity, trialState, checkout, billing: billingResult, lifecycleSuspensionShown }: {
  dossierCapacity: AccountDossierCapacityResult | null;
  trialState: AccountTrialState;
  checkout?: { offer: CheckoutOffer; returned: CheckoutReturnStatus | null; schedule?: TrialSchedulePanel | null; selectedCycle?: CheckoutCycle; mode: StripeMode } | null;
  billing?: BillingAccountResult;
  lifecycleSuspensionShown?: boolean;
}) {
  const offer = checkout?.offer;
  const billing = billingResult === "unavailable" ? null : billingResult;
  const billingUnavailable = billingResult === "unavailable";
  const paymentPending = offer?.status === "pending" || checkout?.returned === "pending";
  const capacityAwaitingPayment = paymentPending && dossierCapacity?.status === "error"
    && dossierCapacity.reason === "subscription_missing";
  const targetCycle = billing?.cycle === "monthly" ? "annual" : "monthly";
  return <AccountServicePanel icon={CreditCard} title="Abonnement" description={checkout
    ? checkout.mode === "test" ? "Souscription Essentiel en environnement Stripe de test." : "Gérez votre abonnement Essentiel."
    : "Les abonnements PatriGest ne sont pas encore disponibles."}>
    {!billing?.paid && !(lifecycleSuspensionShown && isAccountTrialRestricted(trialState.state)) && <AccountTrialNotice trialState={trialState} />}
    {billing?.paid && <section className="mt-4 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm">
      <h3 className="font-bold">{billing.cancelAt ? "Résiliation programmée" : "Abonnement Essentiel payé et actif"}</h3>
      {billing.cents !== null && <p>{billingAmount.format(billing.cents / 100)} {billing.cycle === "annual" ? "par an" : "par mois"} · 2 dossiers actifs</p>}
      {billing.cancelAt
        ? <p>Votre abonnement prendra fin le {billingDate.format(new Date(billing.cancelAt))}. Vos droits restent valables jusqu’à la fin de la période payée.</p>
        : billing.nextAt && <p>Prochaine échéance prévue le {billingDate.format(new Date(billing.nextAt))}.</p>}
      {!billing.cancelAt && billing.cadenceChange?.cancelPending && <p role="status" className="mt-2 font-semibold text-orange-900">La résiliation est en attente de confirmation Stripe.</p>}
      {!billing.cancelAt && billing.cadenceChange && !billing.cadenceChange.cancelPending && <p role="status" className="mt-2 font-semibold">
        Changement programmé le {billingDate.format(new Date(billing.cadenceChange.effective))}. Le prochain prélèvement sera de {billingAmount.format(billing.cadenceChange.cents / 100)} {billing.cadenceChange.cycle === "annual" ? "par an" : "par mois"}.
      </p>}
    </section>}
    {billing?.cadenceChangesEnabled && billing.paid && billing.cycle && billing.paidUntil && !billing.cancelAt && !billing.cadenceChange &&
      <AccountPlanCadence effective={billing.paidUntil} cycle={targetCycle}
        payment={billingAmount.format(targetCycle === "annual" ? 30 : 3) + " le " + billingDate.format(new Date(billing.paidUntil))} />}
    {billingUnavailable && !paymentPending && <p role="alert" className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-950">Impossible de vérifier l’état de votre abonnement pour le moment.</p>}
    {!billingUnavailable && !billing?.paid && !paymentPending && !checkout?.schedule && <p className="mt-3 rounded-xl bg-blue-50 p-3 text-sm text-blue-950">{trialState.state === "subscribed"
      ? "Un abonnement actif couvre actuellement votre accès. Aucun détail de paiement ou de renouvellement non vérifié n’est affiché."
      : (offer?.status === "ready" && offer.conversion) || offer?.status === "trial_assignment"
        ? "Votre attribution administrative gratuite est actuellement en vigueur."
        : "Vous n’avez pas de période payée confirmée."}</p>}
    {billing && <AccountBillingPortal />}
    {billing?.paymentFailed && <p role="status" className="mt-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-950">Stripe indique un échec du dernier paiement. Vous pouvez vérifier votre moyen de paiement dans le portail.</p>}
    {!billing?.paid && paymentPending && <SubscriptionCheckoutReturnNotice status="pending" />}
    {!paymentPending && !billing?.paymentFailed && !billing?.paid && checkout?.returned && !(checkout.returned === "setup_pending" && checkout.schedule?.state === "scheduled")
      && <SubscriptionCheckoutReturnNotice status={checkout.returned} />}
    {!paymentPending && !billing?.paid && checkout?.schedule !== undefined && <AccountTrialSchedule schedule={checkout.schedule} mode={checkout.mode} />}
    <AccountBillingRefresh active={!billing?.paid && (paymentPending
      || (checkout?.schedule ? ["verifying_setup", "awaiting_payment", "cancel_pending"].includes(checkout.schedule.state)
        : checkout?.returned === "setup_pending"))} />
    {offer && offer.status !== "ready" && offer.status !== "pending" && <p role="status" className="mt-3 text-sm text-slate-700">{checkoutMessages[offer.status]}</p>}
    {dossierCapacity && !capacityAwaitingPayment && <AccountDossierCapacity result={dossierCapacity} />}
    <div className="mt-5 grid gap-3">
      {COMMERCIAL_PRICING_PLANS.map(plan => <article key={plan.id} className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-4">
        <h3 className="font-bold">{plan.name}</h3>
        <p className="mt-2 text-xl font-bold">{plan.monthlyPrice} €<span className="text-xs font-semibold text-[#64748B]">/mois</span></p>
        <p className="mt-1 text-sm font-semibold text-brand-accent">ou {plan.annualPrice} €/an</p>
        <p className="mt-3 text-xs leading-5 text-[#64748B]">2 dossiers actifs inclus. Renouvellement automatique.</p>
        {offer?.status === "ready" && !billingUnavailable && !billing?.paid && !paymentPending
          && (!checkout?.schedule || ["session_open", "canceled"].includes(checkout.schedule.state))
          && <AccountCheckoutForm offer={offer} selectedCycle={checkout?.selectedCycle} mode={checkout?.mode ?? "test"} />}
      </article>)}
    </div>
    <Link href="/tarifs" className="button button-secondary mt-5 w-full sm:w-auto">Voir tous les tarifs</Link>
  </AccountServicePanel>;
}

function AccountTrialNotice({ trialState }: { trialState: AccountTrialState }) {
  const formatDate = (value: string | null) => value
    ? new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "Europe/Paris" }).format(new Date(value))
    : null;

  if (!trialState.enforcementEnabled && isAccountTrialRestricted(trialState.state)) return null;

  if (trialState.state === "active") {
    return <div className="mt-4 rounded-xl border border-blue-200 bg-blue-50/70 p-4 text-sm leading-6 text-blue-950" role="status">
      <p className="font-bold">Essai gratuit actif — {trialState.remainingDays} {trialState.remainingDays === 1 ? "jour restant" : "jours restants"}</p>
      <p className="mt-1">Fin de l’essai : {formatDate(trialState.endsAt)}. Limite : {trialState.activeDossierLimit} dossiers actifs.</p>
      <p className="mt-1 text-xs">Dossiers actifs actuellement : {trialState.activeDossierCount}.</p>
    </div>;
  }

  if (trialState.state === "suspended") {
    return <SubscriptionWarning role="alert" title="Votre essai est terminé : les dossiers et fonctions métier sont suspendus.">
      <p>Vous pouvez souscrire jusqu’au {formatDate(trialState.deletionEligibleAt)}. Passé ce délai, le compte et les données de l’essai deviendront éligibles à la suppression.</p>
    </SubscriptionWarning>;
  }

  if (trialState.state === "deletion_due") {
    return <div className="mt-4 rounded-xl border border-red-300 bg-red-50 p-4 text-sm leading-6 text-red-950" role="alert">
      <p className="font-bold">Compte en attente de suppression.</p>
      <p className="mt-1">La période supplémentaire de 30 jours est écoulée. L’essai ne peut pas être réactivé. Aucune suppression automatique n’est exécutée dans cette version.</p>
    </div>;
  }

  if (trialState.state === "awaiting_activation") {
    return <SubscriptionWarning title="Activation de l’essai en attente">
      <p>Les conditions de l’essai sont enregistrées. Les 30 jours commenceront lors de la validation du compte.</p>
    </SubscriptionWarning>;
  }

  if (trialState.state === "subscribed") {
    return <div className="mt-4 rounded-xl border border-green-200 bg-green-50 p-4 text-sm leading-6 text-green-950" role="status">Un abonnement actif a été confirmé côté serveur. La période d’essai n’impose plus de suspension.</div>;
  }

  return null;
}

export function AccountInvoicesView({ invoices }: { invoices?: Awaited<ReturnType<typeof getBillingInvoices>> }) {
  const statuses: Record<string, string> = { paid: "Payée", open: "À payer", void: "Annulée", uncollectible: "Irrécouvrable" };
  return <AccountServicePanel icon={FileText} title="Factures" description="Consultez vos factures et les reçus de paiement disponibles dans Stripe.">
    {invoices?.unavailable ? <AvailabilityNotice>Impossible de charger les factures pour le moment.</AvailabilityNotice>
      : !invoices?.items.length ? <AvailabilityNotice>Aucune facture disponible.</AvailabilityNotice>
        : <ul className="mt-4 divide-y rounded-xl border px-4">
          {invoices.items.map(item => <li key={item.id} className="flex flex-wrap items-baseline gap-3 py-3 text-sm">
            <time dateTime={new Date(item.created * 1000).toISOString()}>{billingDate.format(new Date(item.created * 1000))}</time>
            <span>{item.number ?? "Sans numéro"}</span><strong>{billingAmount.format(item.amount / 100)}</strong>
            <span>{statuses[item.status] ?? "À vérifier"}</span>
            {item.invoiceUrl && <a className="underline" href={item.invoiceUrl}>Voir la facture</a>}
            {item.receiptUrl && <a className="underline" href={item.receiptUrl}>Voir le reçu de paiement</a>}
          </li>)}
        </ul>}
    {invoices?.hasMore && <p className="mt-3 text-sm">Retrouvez l’historique complet dans le portail Stripe.</p>}
    {invoices && !invoices.unavailable && <AccountBillingPortal />}
  </AccountServicePanel>;
}

export function AccountCancellationView({ billing }: { billing?: BillingAccountResult }) {
  if (billing === "unavailable") return <AccountServicePanel icon={Archive} title="Résiliation" description="Gérez l’arrêt du renouvellement dans le portail Stripe.">
    <AvailabilityNotice>Impossible de vérifier l’état de votre abonnement pour le moment.</AvailabilityNotice>
  </AccountServicePanel>;
  if (billing) return <AccountServicePanel icon={Archive} title="Résiliation" description="Gérez l’arrêt du renouvellement dans le portail Stripe.">
    {billing.cancelAt && <p className="mt-3 text-sm">Résiliation programmée le {billingDate.format(new Date(billing.cancelAt))}.</p>}
    {billing.paid && billing.cancelAt && billing.cents !== null && billing.cycle && (
      <AccountResumeRenewal key={billing.cancelAt} cancellation={billing.cancelAt}
        nextPayment={billingAmount.format(billing.cents / 100) + " le " + billingDate.format(new Date(billing.cancelAt))} />
    )}
    {billing.paid && !billing.cancelAt && billing.paidUntil && billing.cadenceChange && <AccountCancelCadence
      effective={billing.paidUntil} date={billingDate.format(new Date(billing.paidUntil))} isPending={billing.cadenceChange.cancelPending === true} />}
    <AccountBillingPortal />
  </AccountServicePanel>;
  return <AccountServicePanel icon={Archive} title="Résiliation" description="Cet espace accueillera la gestion de la résiliation lorsqu’un abonnement réel pourra être souscrit.">
    <AvailabilityNotice>Aucune action de résiliation n’est nécessaire ou possible actuellement, puisqu’aucun abonnement n’est attribué à votre compte.</AvailabilityNotice>
    <div className="mt-4 flex items-start gap-3 rounded-xl border border-blue-100 bg-blue-50/60 p-4 text-sm leading-6 text-[#475569]">
      <ShieldCheck aria-hidden="true" className="mt-0.5 shrink-0 text-brand-accent" size={18} />
      <p>Les futures modalités préciseront l’arrêt du renouvellement, la date de fin d’accès et la récupération préalable des données, sous réserve des droits légaux applicables.</p>
    </div>
  </AccountServicePanel>;
}

export function AccountDataView() {
  return <AccountServicePanel icon={Database} title="Mes données" description="Préparation du futur export sécurisé de votre espace PatriGest.">
    <div className="mt-4 rounded-xl border border-[#E2E8F0] bg-slate-50 p-4">
      <div className="flex items-start gap-3">
        <Clock3 aria-hidden="true" className="mt-0.5 shrink-0 text-brand-accent" size={19} />
        <div><h3 className="text-sm font-bold">Export ZIP à venir</h3><p className="mt-1 text-sm leading-6 text-[#64748B]">Lorsqu’il sera disponible, l’export permettra de récupérer les données auxquelles vous êtes autorisé à accéder ainsi que les documents associés disponibles.</p></div>
      </div>
      <p className="mt-3 border-t border-[#E2E8F0] pt-3 text-xs font-semibold text-[#475569]">L’export est prévu pour les utilisateurs autorisés à accéder aux données concernées.</p>
    </div>
    <p className="mt-4 text-xs leading-5 text-[#64748B]">L’export réel et ses contrôles de sécurité seront implémentés dans le lot PAT-EXPORT-01. Aucun téléchargement n’est proposé à ce stade.</p>
  </AccountServicePanel>;
}

function AvailabilityNotice({ children }: { children: React.ReactNode }) {
  return <div className="mt-4 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/70 p-4 text-sm leading-6 text-amber-950"><Clock3 aria-hidden="true" className="mt-0.5 shrink-0 text-amber-700" size={18} /><p>{children}</p></div>;
}

function AccountServicePanel({ icon: Icon, title, description, children }: { icon: typeof CreditCard; title: string; description: string; children: React.ReactNode }) {
  return <section className="rounded-2xl border border-[#E2E8F0] bg-white p-4 shadow-[0_8px_24px_rgba(15,23,42,0.04)] sm:p-5">
    <div className="flex items-start gap-3"><span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-navigation/35 text-brand-foreground"><Icon aria-hidden="true" size={19} /></span><div><h2 className="text-lg font-bold">{title}</h2><p className="mt-1 text-xs text-[#64748B]">{description}</p></div></div>
    {children}
  </section>;
}
