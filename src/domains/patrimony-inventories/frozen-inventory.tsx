import Link from "next/link";
import { InventoryRectify } from "./inventory-validation";
import {
  type InventoryDraft, type InventorySnapshot, type InventoryVersion, formatInventoryAmount, formatInventoryDate,
  inventoryEstablishedOn, inventoryMeasureLabel, inventorySections, inventoryStates,
} from "./model";

export function FrozenInventory({ draft, version, history, owner, followUp }: {
  draft: InventoryDraft; version: InventoryVersion; history: InventoryVersion[]; owner: boolean; followUp: React.ReactNode;
}) {
  const snapshot = version.snapshot as unknown as InventorySnapshot;
  const latest = history[0];
  const current = latest?.id === version.id;
  const previous = history.filter((entry) => entry.version_number < version.version_number);
  const base = `/api/dossiers/${draft.protected_person_id}/inventaires/${version.id}`;
  return <div className="space-y-4">
    <section className="space-y-2 rounded-xl border border-slate-200 bg-white p-4">
      <h2 className="font-bold">Inventaire du {formatInventoryDate(snapshot.referenceDate)} · Version {version.version_number}</h2>
      <p className="text-sm">{current ? "Version en vigueur" : "Version antérieure"} · Validation interne le {inventoryEstablishedOn(version.validated_at)}</p>
      <p className="text-sm">{snapshot.person} · {inventoryMeasureLabel(snapshot.measure.type)} · {snapshot.holder}</p>
      {snapshot.reserve && <div className="rounded-lg border border-orange-300 bg-orange-50 p-3 text-orange-950">
        <p className="font-bold">Inventaire établi avec réserves</p><p className="break-words">{snapshot.reserve}</p>
      </div>}
      {snapshot.correctionReason && <p className="text-sm">Motif de rectification · {snapshot.correctionReason}</p>}
      <div className="flex flex-wrap items-start gap-2">
        <a className="button button-primary" href={`${base}/pdf`}>Télécharger le PDF</a>
        {!current && latest && <Link className="button button-secondary" href={`?version=${latest.id}`}>Consulter la version en vigueur</Link>}
        {owner && current && !draft.draft_open && <InventoryRectify draft={draft} />}
        {owner && current && draft.draft_open && <Link className="button button-secondary" href={`?brouillon=${draft.id}`}>Reprendre la rectification</Link>}
      </div>
      {previous.length > 0 && <section className="pt-2">
        <h3 className="font-bold">Versions précédentes</h3>
        <ul className="mt-2 space-y-3">
          {previous.map((entry) => <li key={entry.id} className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold">Version {entry.version_number} · {inventoryEstablishedOn(entry.validated_at)}</span>
            <Link href={`?version=${entry.id}`} className="button button-secondary" aria-label={`Consulter la version ${entry.version_number}`}>Consulter</Link>
            <a className="button button-secondary" aria-label={`Télécharger le PDF de la version ${entry.version_number}`}
              href={`/api/dossiers/${draft.protected_person_id}/inventaires/${entry.id}/pdf`}>Télécharger le PDF</a>
          </li>)}
        </ul>
      </section>}
    </section>
    {followUp}
    {inventorySections.map(({ id, label }) => <section key={id} className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="mb-2 font-bold">{label}</h3>
      {snapshot.lines.filter((line) => line.section === id).map((line) => <article key={line.id} className="border-t border-slate-200 py-2">
        <div className="flex flex-wrap justify-between gap-2">
          <strong className="break-all">{line.source_key.startsWith("coverage:") ? (line.value_state === "absent" ? "Absence déclarée" : "Présence à confirmer") : line.designation}</strong>
          {!line.source_key.startsWith("coverage:") && <span>{line.amount === null ? inventoryStates[line.value_state] : formatInventoryAmount(Math.round(line.amount*100))}</span>}
        </div>
        {!line.source_key.startsWith("coverage:") && <details className="text-sm">
          <summary className="cursor-pointer">Détails</summary>
          {line.valued_on && <p>Date de la valeur retenue · {formatInventoryDate(line.valued_on)}</p>}
          <p>Source · {line.provenance}{line.source_valued_on && ` · ${formatInventoryDate(line.source_valued_on)}`}
            {line.source_amount !== null && ` · ${formatInventoryAmount(Math.round(line.source_amount*100))}`}</p>
          {(line.right_nature || line.share_percent !== null) && <p>{line.right_nature}{line.share_percent !== null && ` · Quote-part ${line.share_percent} %`}</p>}
          {line.note && <p className="break-words">{line.note}</p>}
          {snapshot.documents.filter((doc) => doc.lineId === line.id).map((doc) => <p key={doc.id}>
            <a className="break-all underline" href={`${base}/justificatifs/${doc.id}`}>{doc.name} · v{doc.version}</a>
          </p>)}
        </details>}
      </article>)}
    </section>)}
    <section className="rounded-xl border border-slate-200 bg-white p-4">
      <h3 className="font-bold">{snapshot.totals.partial ? "Totaux partiels" : "Totaux"}</h3>
      <dl className="grid gap-2 sm:grid-cols-3">
        {([["Actifs connus",snapshot.totals.assets],["Dettes connues",snapshot.totals.debts],["Patrimoine net connu",snapshot.totals.net]] as const).map(([label, amount]) =>
          <div key={label}><dt>{label}</dt><dd className="font-bold">{formatInventoryAmount(amount)}</dd></div>)}
      </dl>
      {snapshot.reserve && <ul className="mt-2 text-sm">{snapshot.issues.map((issue) =>
        <li key={`${issue.lineId ?? ""}:${issue.label}`}>{issue.label}</li>)}</ul>}
    </section>
  </div>;
}
