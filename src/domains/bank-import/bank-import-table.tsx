"use client";

import type { Category } from "@/types/database";
import type { ClassificationChoice } from "./bank-classification";
import type { Decision, Finding } from "./duplicate-comparison";
import type { ReviewRow } from "./preview-model";
import { useState, type ReactNode } from "react";

type RowProps = {
  row: ReviewRow;
  index: number;
  finding?: Finding;
  decision?: Decision;
  error?: string;
  categories: Category[];
  classification: ClassificationChoice;
  details: ReactNode;
  canUse: (id: string) => boolean;
  onDecision: (decision: Decision | null) => void;
  onEdit: (change: Partial<ReviewRow>) => void;
  detailsLabel?: string;
  onCheck: (verified: boolean) => void;
  onClassify: (choice: ClassificationChoice) => void;
};

const field = "w-full min-w-0 rounded border border-slate-300 bg-white px-2 py-1 text-sm disabled:bg-slate-100";
const cell = "min-w-0 px-1.5 py-1.5 align-top";
const mobileLabel = "block text-xs font-medium text-slate-600 lg:sr-only";

export function BankImportTable({ rows }: { rows: RowProps[] }) {
  return (
    <table role="table" className="block w-full text-left text-sm lg:table">
      <caption className="sr-only">Opérations du relevé bancaire</caption>
      <thead role="rowgroup" className="sr-only lg:not-sr-only lg:table-header-group">
        <tr role="row" className="bg-slate-100">
          {["Date", "Libellé", "Dépenses", "Recettes", "Rubrique", "Validation"].map((heading, index) => (
            <th role="columnheader" scope="col" className={`px-1.5 py-2 ${index === 2 || index === 3 ? "text-right" : index === 5 ? "text-center" : ""}`} key={heading}>{heading}</th>
          ))}
        </tr>
      </thead>
      <tbody role="rowgroup" className="block divide-y divide-slate-200 lg:table-row-group">
        {rows.map((entry) => <OperationRow key={entry.row.id} {...entry} />)}
      </tbody>
    </table>
  );
}

function OperationRow({ row, index, finding, decision, error, categories, classification, details, detailsLabel,
  canUse, onDecision, onEdit, onCheck, onClassify }: RowProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const name = `Opération ${index + 1}`;
  const statusId = `selection-status-${row.id}`;
  const known = finding?.state === "certain";
  const recognized = decision?.kind === "existing";
  const potential = finding?.state === "potential";
  const candidates = potential ? finding.candidates.filter((candidate) => canUse(candidate.id)) : [];
  const selectedCandidate = recognized ? finding?.candidates.find((candidate) => candidate.id === decision.operationId) : undefined;
  const requiresPrecision = categories.some((category) => category.id === classification.categoryId && category.requires_precision);
  const readonly = known || recognized || row.excluded;
  const status = row.excluded ? "Ligne écartée de la lecture" : known ? finding.reason : error || (recognized ? "Opération existante reconnue" : undefined);
  const unavailable = !finding || readonly || Boolean(error) || potential && decision?.kind !== "distinct";
  return (
    <tr role="row" aria-label={name} className="grid grid-cols-2 items-start bg-white py-1 lg:table-row">
      <td role="cell" className={cell}>
        <label><span className={mobileLabel}>Date</span><input aria-label={`Date · ${name}`} className={field}
          type="date" value={row.date} disabled={readonly} onChange={(event) => onEdit({ date: event.target.value })} /></label>
      </td>
      <td role="cell" className={cell + " col-span-2 row-start-2 lg:min-w-56"}>
        <label><span className={mobileLabel}>Libellé</span><input aria-label={`Libellé · ${name}`} className={field}
          value={row.journalLabel} maxLength={300} disabled={readonly}
          onChange={(event) => onEdit({ journalLabel: event.target.value, ...(!row.source ? { label: event.target.value } : {}) })} /></label>
        {status && <p id={statusId} className={error && !known ? "mt-1 text-xs text-amber-900" : "mt-1 text-xs font-medium text-slate-600"}>{status}</p>}
        {potential && !row.excluded && !error && (
          <div className="mt-1 space-y-1 text-xs">
            {selectedCandidate ? <p>{selectedCandidate.label}</p> : decision?.kind !== "distinct" && <p className="font-semibold text-amber-900">Doublon possible</p>}
            {recognized || decision?.kind === "distinct" ? (
              <button type="button" className="text-blue-700 underline" onClick={() => onDecision(null)}>Revoir le choix</button>
            ) : (
              <div className="flex flex-wrap gap-2">
                {candidates.length === 1 && <button type="button" className="text-blue-700 underline" onClick={() => onDecision({ kind: "existing", operationId: candidates[0].id })}>Déjà enregistrée</button>}
                {candidates.length > 1 && (
                  <select className={field} aria-label={`Déjà enregistrée · ${name}`} value=""
                    onChange={(event) => { if (event.target.value) onDecision({ kind: "existing", operationId: event.target.value }); }}>
                    <option value="">Déjà enregistrée…</option>
                    {candidates.map((candidate) => <option value={candidate.id} key={candidate.id}>{candidate.label}</option>)}
                  </select>
                )}
                <button type="button" className="text-blue-700 underline" onClick={() => onDecision({ kind: "distinct" })}>Nouvelle opération distincte</button>
              </div>
            )}
          </div>
        )}
        {details && <details className="mt-1 text-xs text-slate-600" onToggle={(event) => setDetailsOpen(event.currentTarget.open)}><summary className="cursor-pointer">{detailsLabel ? "Détails · " + detailsLabel : "Détails"}</summary>{detailsOpen && <div className="mt-1 space-y-1">{details}</div>}</details>}
      </td>
      {(["debit", "credit"] as const).map((direction) => {
        const label = direction === "debit" ? "Dépenses" : "Recettes";
        return <td role="cell" key={direction} className={cell + " lg:w-28"}><label>
          <span className={mobileLabel}>{label}</span>
          <input aria-label={`${label} · ${name}`} className={field + " text-right tabular-nums"} inputMode="decimal"
            value={row.direction === direction ? row.amount : ""} disabled={readonly}
            onChange={(event) => onEdit({ amount: event.target.value, direction })} />
        </label></td>;
      })}
      <td role="cell" className={cell + " col-span-2 lg:w-56"}>
        <label><span className={mobileLabel}>Rubrique</span><select aria-label={`Rubrique · ${name}`} className={field}
          value={classification.categoryId} disabled={readonly}
          onChange={(event) => onClassify({ categoryId: event.target.value, precision: "" })}>
          <option value="">À classer</option>
          {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
        </select></label>
        {requiresPrecision && !readonly && <label className="mt-1 block text-xs">Précision obligatoire
          <input className={field} maxLength={160} value={classification.precision}
            onChange={(event) => onClassify({ ...classification, precision: event.target.value })} />
        </label>}
      </td>
      <td role="cell" className={cell + " col-start-2 row-start-1 justify-self-end text-right lg:text-center"}>
        {readonly ? <span className="text-xs font-medium text-slate-600">{row.excluded ? "Écartée" : "Traitée"}</span> : <label className="inline-flex items-center gap-1">
          <span className={mobileLabel}>Importer</span>
          <input type="checkbox" className="size-4" checked={row.verified} disabled={unavailable}
            aria-label={`Importer · ${name}`} aria-describedby={status ? statusId : undefined}
            onChange={(event) => onCheck(event.target.checked)} />
        </label>}
      </td>
    </tr>
  );
}
