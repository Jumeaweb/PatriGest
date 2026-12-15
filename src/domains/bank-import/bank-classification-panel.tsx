"use client";

import { useId, useState } from "react";
import type { Category } from "@/types/database";
import { matchesPreferenceSearch, preferenceSubmitClass } from "./preference-presentation";
import { classificationIssue, proposeBankClassification, selectableBankCategories, validBankClassification,
  type AttestedClassification, type ClassificationChoice, type ClassificationPreference, type ClassificationRequest } from "./bank-classification";

const button = "button button-secondary";

function ClassificationFields({ categories, value, change }: {
  categories: readonly Category[]; value: ClassificationChoice; change: (choice: ClassificationChoice) => void;
}) {
  const category = categories.find((entry) => entry.id === value.categoryId);
  return <div className="space-y-2">
    <label className="block">Rubrique officielle
      <select className="auth-input w-full" value={category?.id ?? ""} onChange={(event) => change({ categoryId: event.target.value, precision: "" })}>
        <option value="">À classer</option>
        {categories.map((entry) => <option key={entry.id} value={entry.id}>{entry.official_code} · {entry.name}</option>)}
      </select>
    </label>
    {category?.requires_precision && <label className="block">Précision obligatoire
      <input className="auth-input w-full" maxLength={160} value={value.precision}
        onChange={(event) => change({ ...value, precision: event.target.value })} />
    </label>}
  </div>;
}

export function BankClassificationPanel({ dossierId, creditorIcs, creditorName, direction, categories, entries, history, busy, editable, save, include, changed, choose, controlledChoice }: {
  dossierId: string; creditorIcs: string | null; creditorName?: string; direction: "debit" | "credit"; categories: readonly Category[];
  entries: ClassificationPreference[] | null; history: readonly AttestedClassification[]; busy: boolean; editable: boolean;
  save: (request: ClassificationRequest) => Promise<boolean>; include: boolean; changed: () => void; controlledChoice?: ClassificationChoice; choose?: (value: ClassificationChoice | null) => void;
}) {
  const available = selectableBankCategories(categories, direction);
  const { proposal, origin, alternatives, invalidPreference } = proposeBankClassification(dossierId, creditorIcs, available, entries ?? [], history);
  const [draft, setDraft] = useState<ClassificationChoice | null>(null);
  const [saved, setSaved] = useState(false);
  const value = controlledChoice ?? draft ?? proposal ?? { categoryId: "", precision: "" };
  const existing = creditorIcs ? entries?.find((entry) => entry.creditorIcs === creditorIcs) : undefined;
  const issue = classificationIssue(value, available);
  const valid = issue === null;
  const unchanged = existing && existing.categoryId === value.categoryId && existing.precision === value.precision.trim()
    && (existing.creditorName || !creditorName);
  const reasonId = useId();
  const reason = !editable ? "Vous disposez uniquement d’un accès en lecture aux préférences."
    : !creditorIcs ? "La mémorisation nécessite un identifiant créancier SEPA valide."
    : busy ? "Une requête de classification est en cours."
    : !entries ? "Les préférences doivent être chargées avant la mémorisation."
    : !include ? "Résolvez le doublon potentiel avant de mémoriser la classification."
    : issue ?? (unchanged ? "Cette classification est déjà mémorisée." : null);
  return <section aria-label="Classification comptable" className="space-y-2 rounded-lg border border-slate-200 bg-white p-3 text-sm">
    <h4 className="font-bold">Classification comptable</h4>
    <p>{valid ? draft ? "Choix pour cette prévisualisation" : origin : value.categoryId ? "Classification à préciser ou à corriger" : "Opération à classer"}</p>
    {invalidPreference && <p className="text-amber-900">La classification mémorisée est devenue incompatible. Vérifiez la rubrique et sa précision.</p>}
    {alternatives.length > 0 && <div>
      <p className="font-semibold">Historique du dossier divergent</p>
      <ul className="space-y-1">{alternatives.map((choice) => <li key={JSON.stringify(choice)}>
        <button type="button" className={button} onClick={() => { setDraft(choice); setSaved(false); changed(); choose?.(choice); }}>
          {available.find((entry) => entry.id === choice.categoryId)?.name}{choice.precision ? " · " + choice.precision : ""}
        </button>
      </li>)}</ul>
    </div>}
    <ClassificationFields categories={available} value={value} change={(choice) => { setDraft(choice); setSaved(false); changed(); choose?.(choice); }} />
    {draft && proposal && <button type="button" className={button} onClick={() => { setDraft(null); setSaved(false); choose?.(null); }}>Rétablir la proposition</button>}
    <button type="button" className={preferenceSubmitClass} disabled={Boolean(reason)}
      aria-describedby={reason ? reasonId : undefined}
      onClick={async () => {
        if (reason || !creditorIcs) return;
        if (existing && !window.confirm("Remplacer la classification mémorisée pour ce créancier ?")) return;
        const choice = { categoryId: value.categoryId, precision: value.precision.trim(), creditorName };
        setSaved(false);
        const ok = await save(existing ? { ...choice, kind: "update", id: existing.id, revision: existing.revision } : { ...choice, kind: "create", creditorIcs });
        if (ok) { setDraft(null); setSaved(true); choose?.(null); }
      }}>Mémoriser cette classification</button>
    {reason && <p id={reasonId} className="text-slate-700" aria-live="polite">{reason}</p>}
    {saved && <p role="status" className="font-semibold text-emerald-800">Classification mémorisée pour ce dossier.</p>}
  </section>;
}

export function BankClassificationPreferences({ entries, categories, editable, busy, save, refresh }: {
  entries: ClassificationPreference[] | null; categories: readonly Category[]; editable: boolean; busy: boolean;
  save: (request: ClassificationRequest) => Promise<boolean>; refresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<ClassificationPreference | null>(null);
  const [draft, setDraft] = useState<ClassificationChoice>({ categoryId: "", precision: "" });
  const available = selectableBankCategories(categories, "debit");
  const categoryName = (id: string) => categories.find((entry) => entry.id === id)?.name ?? "Rubrique indisponible";
  const visible = entries?.filter((entry) => matchesPreferenceSearch(query, entry.creditorName, entry.creditorIcs,
    categoryName(entry.categoryId), entry.precision));
  const editIssue = classificationIssue(draft, available);
  return <section aria-label="Classifications mémorisées" className="space-y-3">
    <h3 className="font-bold">Classifications mémorisées</h3>
    <label className="block">Rechercher un créancier, une rubrique, une précision ou un identifiant SEPA
      <input type="search" className="auth-input w-full" value={query} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <button type="button" className={button} disabled={busy} onClick={() => { setEditing(null); refresh(); }}>Actualiser les classifications</button>
    {busy && <p role="status">Requête en cours…</p>}
    {visible?.length === 0 && <p>Aucune classification correspondante.</p>}
    <ul className="space-y-2">{visible?.map((entry) => <li key={entry.id} className="space-y-2 break-words rounded-xl border border-slate-200 p-3">
      <p><strong>Créancier</strong> · {entry.creditorName ?? "Nom non renseigné"}</p>
      <p>Identifiant créancier SEPA · {entry.creditorIcs}</p>
      <p><strong>Rubrique</strong> · {categoryName(entry.categoryId)}</p>
      {entry.precision && <p><strong>Précision</strong> · {entry.precision}</p>}
      {!validBankClassification(entry, available) && <p className="text-amber-900">Préférence incompatible avec les rubriques actuelles.</p>}
      {editable && (editing?.id === entry.id ? <form className="space-y-2" onSubmit={async (event) => {
        event.preventDefault();
        if (busy || editIssue || !window.confirm("Remplacer cette classification mémorisée ?")) return;
        if (await save({ kind: "update", id: editing.id, revision: editing.revision, ...draft })) setEditing(null);
      }}>
        <ClassificationFields value={draft} categories={available} change={setDraft} />
        {editIssue && <p className="text-sm">{editIssue}</p>}
        <button type="submit" className={preferenceSubmitClass} disabled={Boolean(editIssue) || busy}>Enregistrer la classification</button>
        <button type="button" className={button} onClick={() => setEditing(null)}>Annuler</button>
      </form> : <div className="flex flex-wrap gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => { setEditing(entry); setDraft({ categoryId: entry.categoryId, precision: entry.precision }); }}>Modifier la classification</button>
        <button type="button" className={button} disabled={busy} onClick={() => {
          if (window.confirm("Supprimer cette classification mémorisée ?")) void save({ kind: "delete", id: entry.id, revision: entry.revision });
        }}>Supprimer la classification</button>
      </div>)}
    </li>)}</ul>
  </section>;
}
