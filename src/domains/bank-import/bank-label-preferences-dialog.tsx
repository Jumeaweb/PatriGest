"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { matchesPreferenceSearch, preferenceSubmitClass } from "./preference-presentation";
import type { PreferenceRequest, StoredBankLabelPreference } from "./bank-label-preference";

export function BankLabelPreferencesDialog({ entries, editable, busy, error, notice, close, refresh, mutate, classifications }: {
  entries: StoredBankLabelPreference[] | null; editable: boolean; busy: boolean; error: string; notice: string;
  classifications?: ReactNode;
  close: () => void; refresh: () => void; mutate: (request: PreferenceRequest) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<StoredBankLabelPreference | null>(null);
  const [label, setLabel] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const filter = query.trim().toLocaleLowerCase("fr");
  const visible = entries?.filter((entry) => matchesPreferenceSearch(query, entry.creditorName, entry.label, entry.creditorIcs));

  return <dialog ref={dialog} aria-label={classifications ? "Préférences d’import bancaire" : "Préférences de libellés bancaires"}
    onCancel={(event) => { event.preventDefault(); close(); }}
    className="m-auto max-h-[90dvh] w-[calc(100%-1rem)] max-w-2xl space-y-4 overflow-auto rounded-2xl bg-white p-4 text-slate-900 shadow-xl backdrop:bg-slate-950/60">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-xl font-bold">{classifications ? "Préférences d’import bancaire" : "Préférences de libellés bancaires"}</h2>
      <button type="button" className="button button-secondary" onClick={close}>Fermer</button>
    </div>
    {!editable && <p>Les préférences du dossier archivé sont consultables en lecture seule.</p>}
    {classifications && <h3 className="font-bold">Libellés mémorisés</h3>}
    <div className="flex flex-wrap items-end gap-2">
      <label className="grow">Rechercher un créancier, un libellé ou un identifiant SEPA
        <input className="auth-input w-full" type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <button type="button" className="button button-secondary" disabled={busy} onClick={() => { setEditing(null); refresh(); }}>Actualiser</button>
    </div>
    {busy && <p role="status">Requête en cours…</p>}
    {error && <p role="alert" className="text-red-800">{error}</p>}
    {notice && <p role="status" className="text-emerald-800">{notice}</p>}
    {visible?.length === 0 && <p>{filter ? "Aucun résultat." : "Aucune préférence mémorisée."}</p>}
    <ul className="space-y-2">{visible?.map((entry) => <li key={entry.id} className="space-y-2 rounded-xl border border-slate-200 p-3 break-words">
      <p><strong>Créancier</strong> · {entry.creditorName ?? "Nom non renseigné"}</p>
      <p className="text-sm text-slate-600">Identifiant créancier SEPA · {entry.creditorIcs}</p>
      <p><strong>Libellé de gestion</strong> · {entry.label}</p>
      {editable && (editing?.id === entry.id ? <form className="space-y-2" onSubmit={async (event) => {
        event.preventDefault();
        if (!label.trim() || busy) return;
        if (await mutate({ kind: "update", id: editing.id, revision: editing.revision, label: label.trim() })) setEditing(null);
      }}>
        <label>Nouveau libellé<input className="auth-input w-full" maxLength={160} required value={label}
          onChange={(event) => setLabel(event.target.value)} /></label>
        {!label.trim() && <p className="text-sm">Renseignez le libellé de gestion.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={preferenceSubmitClass} disabled={busy || !label.trim()}>Enregistrer</button>
          <button type="button" className="button button-secondary" onClick={() => setEditing(null)}>Annuler</button>
        </div>
      </form> : <div className="flex flex-wrap gap-2">
        <button type="button" className="button button-secondary" disabled={busy} onClick={() => { setEditing(entry); setLabel(entry.label); }}>Modifier</button>
        <button type="button" className="button button-secondary" disabled={busy} onClick={() => {
          if (window.confirm("Supprimer cette préférence pour les prochains relevés ?")) void mutate({ kind: "delete", id: entry.id, revision: entry.revision });
        }}>Supprimer</button>
      </div>)}
    </li>)}</ul>
    {classifications && <div className="border-t border-slate-200 pt-4">{classifications}</div>}
  </dialog>;
}
