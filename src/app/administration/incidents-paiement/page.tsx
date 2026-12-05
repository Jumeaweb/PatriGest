import { z } from "zod";
import { PrivateShell } from "@/components/layout/private-shell";
import { AppBreadcrumb } from "@/components/ui/app-breadcrumb";
import { PaymentIncidentsPanel } from "@/domains/administration/components/payment-incidents-panel";
import { getPaymentIncidents, incidentFilters } from "@/domains/administration/services/payment-incidents-service";
import { requirePlatformAdministrator } from "@/domains/administration/services/administration-service";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  filtre: z.enum(incidentFilters).catch("all"),
  environnement: z.enum(["all", "test", "live"]).catch("all"),
  page: z.coerce.number().int().min(1).max(10000).catch(1),
  incident: z.enum(["enregistre", "refuse"]).optional().catch(undefined),
});

export default async function AdministrationPaymentIncidentsPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePlatformAdministrator();
  const query = querySchema.parse(await searchParams);
  const result = await getPaymentIncidents(query.filtre, query.environnement, query.page).catch(() => null);
  return <PrivateShell current="administration-payment-incidents">
    <AppBreadcrumb items={[{ label: "Administration", href: "/administration" }, { label: "Incidents de paiement" }]} />
    <header><h1>Incidents de paiement</h1><p className="mt-1 text-sm text-slate-600">Suivez les remboursements et les litiges Stripe.</p></header>
    <PaymentIncidentsPanel result={result} filter={query.filtre} mode={query.environnement} page={query.page} status={query.incident} />
  </PrivateShell>;
}
