import Link from "next/link";
import { PrivateShell } from "@/components/layout/private-shell";
import { AdministrationDashboard } from "@/domains/administration/components/administration-dashboard";
import { getPaymentIncidents } from "@/domains/administration/services/payment-incidents-service";

export const dynamic = "force-dynamic";

export default async function AdministrationPage() {
  const counts = (await getPaymentIncidents("all", "all", 1).catch(() => null))?.counts;
  const requiresAttention = counts && (counts.decision > 0 || counts.open > 0);
  return <PrivateShell current="administration">
    {requiresAttention && <p role="status" className="mb-4 rounded-xl bg-amber-50 p-4 text-sm text-amber-950">
      Un remboursement ou un litige Stripe nécessite votre attention.{" "}
      <Link className="auth-link" href="/administration/incidents-paiement">Consulter les incidents de paiement</Link>
    </p>}
    <AdministrationDashboard />
  </PrivateShell>;
}
