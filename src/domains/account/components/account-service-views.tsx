import { Clock3, Database } from "lucide-react";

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

function AccountServicePanel({ icon: Icon, title, description, children }: { icon: typeof Database; title: string; description: string; children: React.ReactNode }) {
  return <section className="rounded-2xl border border-[#E2E8F0] bg-white p-4 shadow-[0_8px_24px_rgba(15,23,42,0.04)] sm:p-5">
    <div className="flex items-start gap-3"><span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-navigation/35 text-brand-foreground"><Icon aria-hidden="true" size={19} /></span><div><h2 className="text-lg font-bold">{title}</h2><p className="mt-1 text-xs text-[#64748B]">{description}</p></div></div>
    {children}
  </section>;
}
