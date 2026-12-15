import { useId } from "react";
import { canOmitFromImport, isOmittedFromImport, type ComparisonOperation, type Decision, type Finding } from "./duplicate-comparison";

const styles = {
  new: ["Nouvelle opération", "border-emerald-300 bg-emerald-50 text-emerald-950"],
  certain: ["Correspondance bancaire certaine", "border-blue-300 bg-blue-50 text-blue-950"],
  potential: ["Doublon potentiel", "border-orange-300 bg-orange-50 text-orange-950"],
  blocked: ["Conflit ou période verrouillée", "border-red-300 bg-red-50 text-red-950"],
} as const;
const disabledButton = "button button-secondary disabled:cursor-not-allowed disabled:border-slate-300 disabled:bg-slate-100 disabled:text-slate-500 disabled:opacity-70";
const displayDate = (date: string) => date.split("-").reverse().join("/");
const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });

export function DuplicateComparisonPanel({ row, finding, decision, excluded, associatedPosition, recognizable, decide }: {
  row: ComparisonOperation;
  finding: Finding;
  decision: Decision | undefined;
  excluded: boolean;
  associatedPosition: (operationId: string) => number | undefined;
  recognizable: (operationId: string) => boolean;
  decide: (decision: Decision | undefined) => void;
}) {
  const associationId = useId();
  const canDecide = finding.state === "potential" && !excluded;
  const manual = canDecide ? decision : undefined;
  const canOmit = !excluded && canOmitFromImport(finding, decision);
  const omitted = !excluded && isOmittedFromImport(finding, decision);
  const [title, tone] = omitted ? ["Non retenue pour l’import", "border-slate-300 bg-slate-100 text-slate-800"]
    : manual?.kind === "existing" ? ["Opération existante reconnue", styles.certain[1]]
    : manual?.kind === "distinct" ? ["Opération distincte confirmée", styles.new[1]]
      : excluded && finding.state !== "blocked" ? ["Opération exclue manuellement", "border-slate-300 bg-slate-100 text-slate-800"]
        : finding.previouslyImported ? ["Occurrence déjà traitée", styles.certain[1]] : styles[finding.state];
  const visible = finding.candidates.filter((candidate) => !finding.certainId || candidate.id === finding.certainId);
  return <section aria-label="Comparaison avec le journal" className={"space-y-2 rounded-lg border p-3 text-sm " + tone}>
    <p className="font-bold">{title}</p>
    {omitted ? <p>Cette opération reste incluse dans les contrôles bancaires.</p>
      : manual?.kind === "existing" ? <p>Vous avez reconnu une ligne du journal. Cette opération est écartée du futur import.</p>
      : manual?.kind === "distinct" ? <p>Vous avez retenu cette opération pour le futur import.</p>
        : <p>{finding.reason}</p>}
    {finding.state === "certain" && !finding.previouslyImported && !excluded && <p>Cette ligne est écartée du futur import d’après son identifiant bancaire attesté.</p>}
    {canDecide && !manual && <p className="font-semibold">Décision en attente</p>}
    {visible.length > 0 && <details open={finding.state === "potential"}>
      <summary className="font-semibold">{visible.length} {visible.length === 1 ? "opération du journal" : "opérations du journal"}</summary>
      <ul className="mt-2 space-y-2">{visible.map((candidate, index) => {
        const position = associatedPosition(candidate.id);
        const chosen = manual?.kind === "existing" && manual.operationId === candidate.id;
        const descriptionId = associationId + "-" + index;
        return <li key={candidate.id} className="space-y-1 break-words rounded-lg border border-current p-2">
        <p><strong>{candidate.label}</strong> · {candidate.cancelled ? "Annulée" : "Active"}
          {candidate.transfer ? " · Virement interne" : ""}{candidate.capital ? " · Mouvement de capital" : ""}</p>
        <p>{displayDate(candidate.date)} · {candidate.direction === "debit" ? "Débit" : "Crédit"} {euro.format(candidate.cents / 100)}</p>
        {candidate.valueDate && <p>Date de valeur {displayDate(candidate.valueDate)}</p>}
        {candidate.bankLabel && <p>Libellé bancaire {candidate.bankLabel}</p>}
        {candidate.counterparty && <p>Tiers {candidate.counterparty}</p>}
        {candidate.identity && <p>Référence bancaire attestée {candidate.identity.value}</p>}
        {row.label !== candidate.label && <p>Le libellé de gestion diffère.</p>}
        {row.valueDate && <p>{!candidate.valueDate ? "Date de valeur historique indisponible."
          : row.valueDate !== candidate.valueDate ? "La date de valeur diffère." : "Date de valeur concordante."}</p>}
        {candidate.cancelled && <p>Cette opération annulée ne peut pas être reconnue comme active.</p>}
        {chosen && <p className="font-semibold">Opération reconnue par votre décision</p>}
        {canDecide && !candidate.cancelled && <>
          <button type="button" className={disabledButton}
            disabled={!recognizable(candidate.id) || chosen} aria-describedby={position === undefined ? undefined : descriptionId}
            onClick={() => decide({ kind: "existing", operationId: candidate.id })}>Déjà enregistrée — ne pas importer</button>
          {position !== undefined && <p id={descriptionId} className="font-semibold">Déjà associée à l’opération {position} du relevé.</p>}
        </>}
      </li>;
      })}</ul>
    </details>}
    {canDecide && <div className="flex flex-wrap gap-2">
      <button type="button" className={disabledButton} disabled={manual?.kind === "distinct"}
        onClick={() => decide({ kind: "distinct" })}>Nouvelle opération — à importer</button>
      {manual && !omitted && <button type="button" className="button button-secondary" onClick={() => decide(undefined)}>Annuler ma décision</button>}
    </div>}
    {canOmit && <button type="button" className="button button-secondary" onClick={() => {
      if (decision?.kind === "distinct") decide({ kind: "distinct", omit: !omitted });
      else decide(omitted ? undefined : { kind: "omit" });
    }}>{omitted ? "Annuler la non-sélection" : "Ne pas importer cette opération"}</button>}
  </section>;
}
