import Link from "next/link";
import { PrivateShell } from "@/components/layout/private-shell";
import { AdministrationDashboard } from "@/domains/administration/components/administration-dashboard";
import { listPaymentIncidents } from "@/domains/administration/services/payment-incidents-service";

export const dynamic = "force-dynamic";

export default async function AdministrationPage() {
  const incidents = await listPaymentIncidents().catch(() => []);
  const requiresAttention = incidents.some(item => item.current && !item.disposition
    && ["dispute_open", "dispute_lost", "fraud", "refund_current"].includes(item.category));
  return <PrivateShell current="administration">
    {requiresAttention && <p role="status" className="mb-4 rounded-xl bg-amber-50 p-4 text-sm text-amber-950">
      Un remboursement ou un litige Stripe Test nécessite votre attention.{" "}
      <Link className="auth-link" href="/administration/infrastructure#incidents-stripe">Consulter les incidents de paiement</Link>
    </p>}
    <AdministrationDashboard />
  </PrivateShell>;
}
