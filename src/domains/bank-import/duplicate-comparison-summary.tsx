import { TriangleAlert } from "lucide-react";
import type { selectionSummary } from "./duplicate-comparison";

const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

export type FileNotice = {
  kind: "analyzed" | "registered" | "analyzed-overlap" | "registered-overlap" | "registered-unknown-start";
  detail?: string;
};

const warnings: Record<FileNotice["kind"], { title: string; description: string }> = {
  analyzed: {
    title: "Relevé déjà analysé",
    description: "Ce même PDF a déjà été analysé dans ce journal ouvert. Vérifiez que vous ne préparez pas deux fois les mêmes opérations.",
  },
  registered: {
    title: "Relevé déjà enregistré",
    description: "Ce PDF est identique à une version vérifiée d’un relevé enregistré pour ce compte.",
  },
  "analyzed-overlap": {
    title: "Chevauchement avec un autre PDF analysé",
    description: "Les périodes de deux PDF analysés dans ce journal se recouvrent. Comparez les opérations communes.",
  },
  "registered-overlap": {
    title: "Chevauchement avec un relevé enregistré",
    description: "Certaines opérations de cette période peuvent déjà figurer dans le journal.",
  },
  "registered-unknown-start": {
    title: "Relevé enregistré dans la période analysée",
    description: "Sa date de début est inconnue. Certaines opérations peuvent déjà figurer dans le journal.",
  },
};

export function FileWarnings({ notices }: { notices: FileNotice[] }) {
  const groups = new Map<FileNotice["kind"], Set<string>>();
  for (const { kind, detail } of notices) {
    if (!groups.has(kind)) groups.set(kind, new Set());
    if (detail) groups.get(kind)?.add(detail);
  }
  return <div aria-live="polite">
    {groups.size > 0 && <section aria-label="Avertissements sur le relevé" className="mb-4 grid gap-2">
      {[...groups].map(([kind, details]) => <article key={kind} className="flex items-start gap-3 rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950">
        <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <div>
          <h3 className="font-bold">{warnings[kind].title}</h3>
          <p>{warnings[kind].description}</p>
          {details.size > 0 && <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {[...details].map((detail) => <li key={detail}>{detail}</li>)}
          </ul>}
        </div>
      </article>)}
    </section>}
  </div>;
}

export function DuplicateSelectionSummary({ selection, statementCount, retainedCount, manualCount, ready, inProgress, error, writable = false }: {
  selection: ReturnType<typeof selectionSummary>;
  statementCount: number;
  retainedCount: number;
  manualCount: number;
  ready: boolean;
  inProgress: boolean;
  error: string;
  writable?: boolean;
}) {
  const counters = [
    { label: "À importer", value: selection.count, tone: "border-emerald-200 bg-emerald-50 text-emerald-950" },
    { label: "Déjà enregistrées ou reconnues", value: selection.alreadyRecorded, tone: "border-blue-200 bg-blue-50 text-blue-950" },
    { label: "À décider", value: selection.pending, tone: "border-orange-200 bg-orange-50 text-orange-950" },
    { label: "Bloquées", value: selection.blocked, tone: "border-red-200 bg-red-50 text-red-950" },
    { label: "Non retenues pour l’import", value: selection.notImported, tone: "border-slate-200 bg-slate-50 text-slate-800" },
    { label: "Retirées pour erreur d’extraction", value: selection.extractionRemoved, tone: "border-slate-300 bg-slate-100 text-slate-800" },
    ...(selection.manualRemoved ? [{ label: "Ajouts manuels retirés", value: selection.manualRemoved, tone: "border-slate-300 bg-slate-100 text-slate-800" }] : []),
  ];
  const pending = selection.pending === 1 ? "1 opération nécessite votre décision" : selection.pending + " opérations nécessitent votre décision";
  const blocked = selection.blocked === 1 ? "1 opération est bloquée" : selection.blocked + " opérations sont bloquées";
  const reasons = [selection.pending ? pending : "", selection.blocked ? blocked : ""].filter(Boolean).join(" et ");
  const title = writable ? "Sélection à importer" : "Sélection pour un futur import";
  return <section aria-label={title} className="mt-3 space-y-3 rounded-xl border border-slate-200 bg-white p-3 text-sm">
    <div>
      <h3 className="text-base font-bold">{title}</h3>
      <p className="text-slate-700">{writable ? "Vérifiez les lignes retenues avant de confirmer." : "Les décisions préparent le futur import."} Les totaux bancaires figurent dans les contrôles du relevé.</p>
    </div>
    <p className="font-semibold">{statementCount} {statementCount === 1 ? "ligne détectée" : "lignes détectées"}
      {" · "}{retainedCount} {retainedCount === 1 ? "opération retenue pour les contrôles bancaires" : "opérations retenues pour les contrôles bancaires"}
      {manualCount > 0 && (" · " + manualCount + (manualCount === 1 ? " ajout manuel" : " ajouts manuels"))}</p>
    {ready ? <>
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{counters.map(({ label, value, tone }) => (
        <div key={label} className={"rounded-lg border p-2 " + tone}><dt>{label}</dt><dd className="text-xl font-bold tabular-nums">{value}</dd></div>
      ))}</dl>
      <dl className="grid gap-2 border-t border-slate-200 pt-2 sm:grid-cols-2">
        <div><dt>Débits sélectionnés</dt><dd className="font-bold tabular-nums">{euro.format(selection.debit / 100)}</dd></div>
        <div><dt>Crédits sélectionnés</dt><dd className="font-bold tabular-nums">{euro.format(selection.credit / 100)}</dd></div>
      </dl>
      <p role="status" className={reasons ? "font-semibold text-slate-900" : "sr-only"}>
        {reasons ? reasons + ". Vérifiez les lignes concernées avant de poursuivre." : "Les décisions de comparaison sont complètes."}
      </p>
    </> : error ? <p role="alert" className="font-semibold text-red-800">{error}</p>
      : inProgress ? <p role="status">Comparaison avec le journal en cours…</p>
        : <p role="status">Comparaison interrompue. Relancez l’analyse pour obtenir la sélection.</p>}
  </section>;
}
