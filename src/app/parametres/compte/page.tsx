import type { LucideIcon } from "lucide-react";
import { Mail, ShieldCheck, Trash2, UserRound } from "lucide-react";
import type { Metadata } from "next";
import { PrivateShell } from "@/components/layout/private-shell";
import { AppBreadcrumb } from "@/components/ui/app-breadcrumb";
import { getPrivateAccessContext } from "@/domains/administration/services/private-access-context";
import {
  shouldLoadOwnedDossierCapacity,
  type AccountDossierCapacityResult,
} from "@/domains/account/account-dossier-capacity";
import { getAccountView, isAccountProfileView } from "@/domains/account/account-navigation";
import { AccountDeletionForm } from "@/domains/account/components/account-deletion-form";
import { AccountNavigation, AccountProfileNavigation } from "@/domains/account/components/account-navigation";
import { AccountCancellationView, AccountDataView, AccountInvoicesView, AccountSubscriptionView } from "@/domains/account/components/account-service-views";
import { EmailForm } from "@/domains/account/components/email-form";
import { PasswordForm } from "@/domains/account/components/password-form";
import { ProfileForm } from "@/domains/account/components/profile-form";
import { getAccountData } from "@/domains/account/services";
import { getCheckoutPanel } from "@/domains/subscriptions/checkout-service";
import { getBillingAccount, getBillingInvoices } from "@/domains/subscriptions/billing-account-service";
import { getOwnedDossierCapacity, getOwnedDossierQuotaGate } from "@/domains/subscriptions/services";
import { DossierCapacityServiceError } from "@/domains/subscriptions/dossier-capacity";
import { getCurrentAccountTrialState } from "@/domains/trials/services";
import { getSubscriptionLifecycle } from "@/domains/subscriptions/subscription-lifecycle-service";
import { SubscriptionLifecycleNotice } from "@/domains/account/components/subscription-lifecycle-notice";
import { isAccountTrialRestricted } from "@/domains/trials/trial-state";

export const metadata: Metadata = { title: "Mon compte" };
export const dynamic = "force-dynamic";

export default async function AccountPage({
  searchParams,
}: {
  searchParams: Promise<{ vue?: string | string[]; checkout?: string | string[]; attempt?: string | string[] }>;
}) {
  const query = await searchParams;
  const trialState = await getCurrentAccountTrialState();
  const trialRestricted = trialState.enforcementEnabled && isAccountTrialRestricted(trialState.state);
  const requested = getAccountView(query.vue);
  const current = trialRestricted && requested !== "invoices" && requested !== "cancellation" ? "subscription" : requested;
  const currentProfileView = isAccountProfileView(current) ? current : null;
  const [account, accessContext, checkout, billing, invoices, lifecycle] = await Promise.all([
    getAccountData(),
    current === "subscription" ? getPrivateAccessContext() : Promise.resolve(null),
    current === "subscription" ? getCheckoutPanel(query) : Promise.resolve(null),
    current === "subscription" || current === "cancellation" ? getBillingAccount() : Promise.resolve(null),
    current === "invoices" ? getBillingInvoices() : Promise.resolve(null),
    getSubscriptionLifecycle(),
  ]);
  let dossierCapacity: AccountDossierCapacityResult | null = null;
  const quota = accessContext?.canCreateDossier ? await getOwnedDossierQuotaGate() : null;
  const commercialAccessSuspended = quota?.block_reason === "account_suspended";
  const lifecycleSuspensionShown = lifecycle !== null && "state" in lifecycle
    && ["trial_suspended", "retention", "purge_eligible", "purge_irreversible"].includes(lifecycle.state);

  if (accessContext && shouldLoadOwnedDossierCapacity(accessContext) && !commercialAccessSuspended) {
    try {
      dossierCapacity = { status: "ready", capacity: await getOwnedDossierCapacity() };
    } catch (error) {
      if (error instanceof DossierCapacityServiceError && error.code === "subscription_missing") {
        dossierCapacity = { status: "error", message: error.message, reason: "subscription_missing" };
      } else {
        console.warn("ACCOUNT_DOSSIER_CAPACITY_READ_FAILED");
        dossierCapacity = { status: "error" };
      }
    }
  }

  return (
    <PrivateShell current="account">
      <div className="mx-auto max-w-5xl">
        <AppBreadcrumb items={[{ label: "Tableau de bord", href: "/tableau-de-bord" }, { label: "Mon compte" }]} />
        <header>
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-[#2563EB]">Espace personnel</p>
          <h1 className="mt-1 font-bold tracking-tight">Mon compte</h1>
          <p className="mt-1 text-sm text-[#64748B]">Gérez votre profil, votre abonnement, vos factures et vos données personnelles.</p>
        </header>

        <SubscriptionLifecycleNotice lifecycle={lifecycle} onSubscriptionPage={current === "subscription"} />
        <AccountNavigation current={current} subscriptionOnly={trialRestricted} />
        {currentProfileView && <AccountProfileNavigation current={currentProfileView} />}

        <div className="mt-5">
          {current === "profile" && (
            <AccountCard icon={UserRound} title="Profil" description="Vos informations personnelles utilisées dans PatriGest.">
              <ProfileForm firstName={account.firstName} lastName={account.lastName} />
              <dl className="mt-5 grid gap-3 border-t border-[#E2E8F0] pt-4 sm:grid-cols-2">
                <div className="rounded-xl bg-slate-50 px-3.5 py-3">
                  <dt className="text-xs font-semibold text-[#64748B]">Statut</dt>
                  <dd className="mt-1 text-sm font-bold text-[#166534]">Compte actif</dd>
                </div>
                {account.isPlatformAdmin && (
                  <div className="rounded-xl bg-blue-50 px-3.5 py-3">
                    <dt className="text-xs font-semibold text-[#64748B]">Rôle</dt>
                    <dd className="mt-1 flex items-center gap-2 text-sm font-bold text-[#1D4ED8]"><ShieldCheck aria-hidden="true" size={16} />Administrateur PatriGest</dd>
                  </div>
                )}
              </dl>
            </AccountCard>
          )}

          {current === "email" && (
            <AccountCard icon={Mail} title="Adresse e-mail" description="Modifiez l’adresse utilisée pour vous connecter à PatriGest.">
              <EmailForm currentEmail={account.email} pendingEmail={account.pendingEmail} />
            </AccountCard>
          )}

          {current === "security" && (
            <AccountCard icon={ShieldCheck} title="Sécurité" description="Choisissez un nouveau mot de passe pour votre compte.">
              <PasswordForm />
            </AccountCard>
          )}

          {current === "deletion" && (
            <section className="rounded-2xl border border-red-200 bg-white p-4 shadow-[0_8px_24px_rgba(127,29,29,0.05)] sm:p-5">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-red-50 text-[#B91C1C]"><Trash2 aria-hidden="true" size={19} /></span>
                <div>
                  <p className="text-xs font-bold uppercase tracking-[0.12em] text-[#B91C1C]">Zone dangereuse</p>
                  <h2 className="mt-1 text-lg font-bold">Supprimer mon compte</h2>
                </div>
              </div>
              <div className="mt-3 space-y-2 text-sm leading-6 text-[#64748B]">
                <p>Cette opération est irréversible. Votre compte de connexion, votre profil et vos accès aux dossiers partagés seront supprimés.</p>
                <p>Les références vous concernant sont détachées ou anonymisées lorsque cela est nécessaire. Les dossiers, opérations, rapports, snapshots, PDF et justificatifs utiles à l’historique métier sont conservés.</p>
                <p>La suppression est impossible tant que vous possédez un dossier. Vous devez d’abord le transférer ou le supprimer. Un administrateur PatriGest ne peut pas supprimer son propre compte.</p>
              </div>
              <AccountDeletionForm eligibility={account.deletionEligibility} />
            </section>
          )}

          {current === "subscription" && <>
            {commercialAccessSuspended && <p role="status" className="mb-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
              Vos droits sont suspendus. La création et la restauration de dossiers sont indisponibles. Vos dossiers restent conservés.
            </p>}
            <AccountSubscriptionView dossierCapacity={dossierCapacity} trialState={trialState} checkout={checkout} billing={billing}
              lifecycleSuspensionShown={lifecycleSuspensionShown} />
          </>}
          {current === "invoices" && <AccountInvoicesView invoices={invoices} />}
          {current === "cancellation" && <AccountCancellationView billing={billing} />}
          {current === "data" && <AccountDataView />}
        </div>
      </div>
    </PrivateShell>
  );
}

function AccountCard({ icon: Icon, title, description, children }: { icon: LucideIcon; title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-[#E2E8F0] bg-white p-4 shadow-[0_8px_24px_rgba(15,23,42,0.04)] sm:p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-navigation/35 text-brand-foreground"><Icon aria-hidden="true" size={19} /></span>
        <div><h2 className="text-lg font-bold">{title}</h2><p className="mt-1 text-xs text-[#64748B]">{description}</p></div>
      </div>
      {children}
    </section>
  );
}
