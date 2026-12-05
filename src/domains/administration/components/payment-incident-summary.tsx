import Link from "next/link";
import { CreditCard } from "lucide-react";
import type { PaymentIncidentSummaryData } from "../services/payment-incidents-service";

const metrics = [
  { key: "total", label: "Total des incidents", color: "bg-slate-100 text-slate-950" },
  { key: "actionRequired", label: "À traiter", color: "bg-red-50 text-red-950" },
  { key: "inProgress", label: "En cours", color: "bg-orange-50 text-orange-950" },
  { key: "resolved", label: "Résolus", color: "bg-emerald-50 text-emerald-950" },
] as const;

export function PaymentIncidentSummary({ summary }: { summary: PaymentIncidentSummaryData | null }) {
  return <section aria-labelledby="payment-incident-summary-title" className="mt-5 rounded-xl border border-[#E2E8F0] bg-white p-4 shadow-[0_6px_18px_rgba(15,23,42,0.035)] sm:p-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#2563EB]"><CreditCard size={18} aria-hidden="true" /></span>
        <h2 id="payment-incident-summary-title" className="text-base font-bold">Incidents de paiement</h2>
      </div>
      <Link href="/administration/incidents-paiement" className="focus-ring rounded text-sm font-semibold text-[#2563EB] hover:underline">Voir les incidents de paiement</Link>
    </header>
    <p className="mt-2 text-sm text-slate-600">Environnement utilisé actuellement <strong>Stripe Test</strong></p>
    {summary ? <div className="mt-4 grid gap-5 xl:grid-cols-2">
      {([{ key: "test", label: "Stripe Test" }, { key: "live", label: "Stripe Production" }] as const).map(({ key, label }) => <div key={key}>
        <h3 className="text-sm font-bold">{label}</h3>
        <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {metrics.map((metric) => <div key={metric.key} className={"min-w-0 rounded-lg p-2.5 " + metric.color}>
            <dt className="text-xs font-semibold">{metric.label}</dt>
            <dd className="mt-1 break-words text-xl font-bold tabular-nums">{summary[key][metric.key]}</dd>
          </div>)}
        </dl>
      </div>)}
    </div> : <p role="status" className="mt-3 rounded-lg bg-slate-100 p-3 text-sm text-slate-700">Les compteurs sont momentanément indisponibles.</p>}
  </section>;
}
