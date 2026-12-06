import { Check, Clock3 } from "lucide-react";
import { COMMERCIAL_PRICING_PLANS } from "@/lib/pricing";

export function PricingSelector() {
  return <div className="mx-auto max-w-2xl">
    {COMMERCIAL_PRICING_PLANS.map(plan => <article key={plan.id} className="rounded-2xl border border-[#E2E8F0] bg-white p-6 shadow-[0_12px_32px_rgba(15,23,42,0.06)]">
      <h2 className="text-xl font-bold">{plan.name}</h2>
      <p className="mt-2 text-sm leading-6 text-[#64748B]">{plan.description}</p>
      <dl className="mt-5 grid gap-3 border-y border-[#E2E8F0] py-5 sm:grid-cols-2">
        <div><dt className="text-sm font-semibold">Mensuel</dt><dd className="text-3xl font-bold">{plan.monthlyPrice} € par mois</dd></div>
        <div><dt className="text-sm font-semibold">Annuel</dt><dd className="text-3xl font-bold">{plan.annualPrice} € par an</dd></div>
      </dl>
      <p className="mt-3 text-sm text-[#64748B]">Par utilisateur, avec renouvellement automatique selon la périodicité choisie.</p>
      <ul className="mt-5 space-y-3 text-sm leading-5">
        {plan.features.map(feature => <li key={feature.label} className="flex items-start gap-2.5">
          {feature.availability === "available"
            ? <Check aria-hidden="true" className="mt-0.5 shrink-0 text-emerald-600" size={17} />
            : <Clock3 aria-hidden="true" className="mt-0.5 shrink-0 text-amber-600" size={17} />}
          <span>{feature.label}{feature.availability === "upcoming" && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-800">À venir</span>}</span>
        </li>)}
      </ul>
    </article>)}
  </div>;
}
