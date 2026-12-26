"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { changeInventory, finishInventory, openInventory, prepareInventoryValidation } from "./actions";
import { InventoryFinalize, InventoryLineEvidence, InventoryReviewPanel, type PrepareInventory } from "./inventory-validation";
import { InventoryEuroInput } from "./inventory-euro-input";
import {
  type InventoryDocument, type InventoryDraft, type InventoryEvidence, type InventoryLine, type InventoryReview, type InventorySection,
  formatInventoryAmount, formatInventoryAmountInput, formatInventoryDate, getInventoryTotals,
  inventoryCategories, inventorySections, inventoryStates, isInventoryValueAdjusted, parseInventoryAmount,
} from "./model";

export function InventoryCreateForm({ dossierId, suggestedDate, today }: { dossierId: string; suggestedDate: string; today: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const referenceDate = String(new FormData(event.currentTarget).get("date"));
    setBusy(true);
    setError("");
    try {
      const result = await openInventory(dossierId, referenceDate);
      if ("data" in result) router.push(`?brouillon=${result.data}`);
      else setError(result.error);
    } catch {
      setError("Impossible d’ouvrir le brouillon. Réessayez.");
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={submit} className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
    <h2 className="font-bold">Nouvel inventaire</h2>
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-sm font-semibold">Date de référence
        <input name="date" type="date" required max={today} defaultValue={suggestedDate} className="auth-input mt-1 block" />
      </label>
      <button className="button button-primary" disabled={busy}>{busy ? "Ouverture…" : "Continuer"}</button>
    </div>
    {error && <p role="alert" className="auth-message auth-message-error">{error}</p>}
  </form>;
}

function readValue(form: FormData) {
  const amount = parseInventoryAmount(form.get("amount"));
  const state = form.get("state");
  return {
    amount,
    valuedOn: amount === null ? null : String(form.get("valuedOn") ?? "") || null,
    valueState: amount !== null ? "known" : state === "absent" || state === "not_applicable" ? state : "unknown",
  };
}

function InventoryLineRow({
  line, date, editable, busy, save, prepare, documents, links,
}: {
  line: InventoryLine; date: string; editable: boolean; busy: boolean;
  save: (action: "edit" | "presence", input: unknown) => Promise<boolean>;
  prepare: PrepareInventory; documents: InventoryDocument[]; links: InventoryEvidence[];
}) {
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const [amount, setAmount] = useState(formatInventoryAmountInput(line.amount));
  const [valueDate, setValueDate] = useState(line.valued_on ?? date);
  const dateChosen = useRef(false);
  const [state, setState] = useState(line.value_state);
  const [failed, setFailed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const coverage = line.source_key.startsWith("coverage:");
  const adjusted = isInventoryValueAdjusted(line);
  const oldEstimate = line.amount !== null && line.valued_on && line.valued_on < date;

  async function submit(form: HTMLFormElement) {
    if (timer.current) clearTimeout(timer.current);
    if (!dirty.current || !form.checkValidity()) return;
    const values = new FormData(form);
    const value = readValue(values);
    if (value.amount === undefined) return;
    dirty.current = false;
    const share = String(values.get("sharePercent") ?? "");
    const ok = await save("edit", {
      ...value, lineId: line.id, note: String(values.get("note") ?? ""),
      sharePercent: share ? Number(share) : null,
    });
    if (!ok) dirty.current = true;
    setFailed(!ok);
  }

  if (coverage) {
    const absent = line.value_state === "absent";
    const debt = line.section === "debts";
    return <div id={`ligne-${line.id}`} tabIndex={-1} className="mb-3 flex flex-wrap items-center gap-2 border-t border-slate-200 py-3 text-sm">
      <span className={absent ? "text-slate-700" : "font-semibold text-amber-900"}>
        {absent ? (debt ? "Aucune dette déclarée" : "Aucun bien déclaré") : (debt ? "Présence de dettes à confirmer" : "Présence de biens à confirmer")}
      </span>
      {editable && <button type="button" className="button button-secondary" disabled={busy}
        onClick={() => void save("edit", {
          lineId: line.id, amount: null, valuedOn: null, valueState: absent ? "unknown" : "absent",
          note: line.note ?? "", sharePercent: null,
        })}>
        {absent ? "Retirer la déclaration" : "Déclarer l’absence"}
      </button>}
    </div>;
  }

  return <form id={`ligne-${line.id}`} tabIndex={-1} data-inventory-line
    className="border-t border-slate-200 py-3"
    onChange={(event) => {
      dirty.current = true;
      const form = event.currentTarget;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => { void submit(form); }, 450);
    }}
    onBlur={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) void submit(event.currentTarget);
    }}
    onSubmit={(event) => { event.preventDefault(); void submit(event.currentTarget); }}
  >
    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_10rem] sm:items-start">
      <div className="min-w-0">
        <p className="break-words font-semibold">{line.designation}</p>
        <div className="flex flex-wrap gap-x-3 text-xs">
          {line.presence_uncertain && (line.presence_confirmed_at
            ? <span className="text-slate-600">Présence confirmée à la date de référence</span>
            : <span className="text-amber-900">Présence du bien à confirmer</span>)}
          {adjusted && <span className="font-semibold text-slate-700">Valeur corrigée dans le brouillon</span>}
          {oldEstimate && <span className={line.confirmed_at ? "text-slate-600" : "text-amber-900"}>
            {adjusted
              ? (line.confirmed_at ? "Date retenue confirmée" : "Date retenue à confirmer")
              : `Valeur du ${formatInventoryDate(line.valued_on!)} · ${line.confirmed_at ? "Confirmée" : "À confirmer"}`}
          </span>}
          {line.value_state === "unknown" && <span className="text-amber-900">Valeur inconnue</span>}
          {(line.value_state === "absent" || line.value_state === "not_applicable") && <span>{inventoryStates[line.value_state]}</span>}
        </div>
        {editable && line.presence_uncertain && !line.presence_confirmed_at &&
          <button type="button" className="button button-secondary mt-2" disabled={busy}
            onClick={() => void save("presence", { lineId: line.id })}>Confirmer la présence à cette date</button>}
      </div>
      {editable ? <InventoryEuroInput aria-label={`Valeur en euros · ${line.designation}`}
        signed={line.section === "accounts"} value={amount} placeholder="Inconnue"
        onChange={(event) => {
          const value = event.currentTarget.value;
          const parsed = parseInventoryAmount(value);
          if (!dateChosen.current && !adjusted && parsed != null && parsed !== line.source_amount) setValueDate(date);
          setAmount(value);
          setState(value ? "known" : "unknown");
        }}
        onBlur={() => {
          const parsed = parseInventoryAmount(amount);
          if (parsed !== undefined) setAmount(formatInventoryAmountInput(parsed));
        }} />
        : <p className="font-semibold sm:text-right">{line.amount === null ? inventoryStates[line.value_state] : formatInventoryAmount(Math.round(line.amount * 100))}</p>}
    </div>
    <details className="mt-1 text-sm" onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
      <summary className="focus-ring w-fit cursor-pointer font-semibold">Détails</summary>
      <p className="mt-2 text-slate-600">{adjusted && "Source patrimoniale · "}{line.provenance}
        {line.source_amount !== null && <> · {formatInventoryAmount(Math.round(line.source_amount * 100))}</>}
        {line.source_valued_on && <> au {formatInventoryDate(line.source_valued_on)}</>}
      </p>
      {adjusted && line.valued_on && <p className="mt-1 text-slate-700">Date retenue dans le brouillon · {formatInventoryDate(line.valued_on)}</p>}
      {!editable && line.share_percent !== null && <p className="mt-1">Quote-part {line.share_percent} %</p>}
      {editable ? <div className="mt-2 grid gap-2 sm:grid-cols-3">
        <label>État de la valeur<select className="auth-input" name="state" value={state}
          onChange={(event) => {
            const next = event.target.value as InventoryLine["value_state"];
            if (next !== "known") setAmount("");
            setState(next);
          }}>
          {Object.entries(inventoryStates).filter(([key]) => key !== "known" || amount !== "").map(([key, label]) =>
            <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>Date de la valeur retenue<input className="auth-input" type="date" name="valuedOn" max={date}
          required={amount !== ""} value={valueDate}
          onChange={(event) => { dateChosen.current = true; setValueDate(event.currentTarget.value); }} /></label>
        <label>Quote-part en %<input className="auth-input" type="number" step="0.01" min="0.01" max="100"
          name="sharePercent" defaultValue={line.share_percent ?? ""} placeholder="100" /></label>
        <label className="sm:col-span-3">Observation ou justification
          <input className="auth-input" name="note" maxLength={1500} defaultValue={line.note ?? ""} />
        </label>
      </div> : line.note && <p className="mt-1 break-words">{line.note}</p>}
      <div data-inventory-evidence tabIndex={-1} onChange={(event) => event.stopPropagation()}>
        {detailsOpen && <InventoryLineEvidence line={line} documents={documents} links={links} editable={editable} prepare={prepare} />}
      </div>
    </details>
    {failed && <button className="button button-secondary mt-2">Réessayer pour cette ligne</button>}
  </form>;
}

function AddInventoryLine({ section, date, save }: {
  section: InventorySection; date: string; save: (action: "add", input: unknown) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = readValue(data);
    if (value.amount === undefined) return;
    setBusy(true);
    try {
      if (await save("add", {
        ...value, section, designation: data.get("designation"), category: data.get("category"),
        keep, acquiredOn: data.get("acquiredOn") || null,
      })) {
        setOpen(false);
        setKeep(false);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <button type="button" className="button button-secondary" onClick={() => setOpen(true)}>
    {section === "debts" ? "Ajouter une dette" : section === "accounts" ? "Ajouter un compte" : "Ajouter un bien"}
  </button>;

  return <form onSubmit={submit} className="mt-2 grid gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
    {section === "other" && <label>Catégorie<select name="category" className="auth-input" defaultValue="other">
      {Object.entries(inventoryCategories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select></label>}
    <label>Désignation<input name="designation" className="auth-input" required maxLength={200} /></label>
    <label>Valeur estimée en euros<InventoryEuroInput signed={section === "accounts"} /></label>
    <label>Date d’estimation<input name="valuedOn" className="auth-input" type="date" max={date} defaultValue={date} /></label>
    {section === "other" && <>
      <label className="flex items-center gap-2"><input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} />
        Conserver dans le patrimoine</label>
      {keep && <label>Date d’acquisition, si connue<input type="date" name="acquiredOn" max={date} className="auth-input" /></label>}
    </>}
    <div className="flex flex-wrap gap-2 sm:col-span-2">
      <button className="button button-primary" disabled={busy}>Ajouter</button>
      <button type="button" className="button button-secondary" disabled={busy} onClick={() => { setOpen(false); setKeep(false); }}>Annuler</button>
    </div>
  </form>;
}

export function InventoryEditor({ draft, lines, editable, canValidate, review, documents, links, previousReserve }: {
  draft: InventoryDraft; lines: InventoryLine[]; editable: boolean; canValidate: boolean;
  review: InventoryReview; documents: InventoryDocument[]; links: InventoryEvidence[]; previousReserve: string;
}) {
  const router = useRouter();
  const queue = useRef(Promise.resolve());
  const revision = useRef(draft.revision);
  const [refreshKey, setRefreshKey] = useState(0);
  const [pending, setPending] = useState(0);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const totals = getInventoryTotals(lines);
  const unconfirmed = lines.filter((line) => line.amount !== null && line.valued_on && line.valued_on < draft.reference_date && !line.confirmed_at);

  function enqueue(work: () => ReturnType<typeof changeInventory>, reloadFields = false) {
    setPending((count) => count + 1);
    const request = queue.current.then(async () => {
      try {
        const result = await work();
        if ("error" in result) {
          setError(result.error);
          return false;
        }
        revision.current = result.data;
        if (reloadFields) setRefreshKey(result.data);
        setError("");
        setStatus("Brouillon enregistré");
        router.refresh();
        return true;
      } catch {
        setError("Enregistrement interrompu. Réessayez sans fermer la page.");
        return false;
      } finally {
        setPending((count) => count - 1);
      }
    });
    queue.current = request.then(() => undefined);
    return request;
  }

  function save(action: "edit" | "add" | "refresh" | "confirm" | "presence", input: unknown = {}) {
    return enqueue(() => changeInventory(draft.protected_person_id, draft.id, revision.current, action, input), action === "refresh");
  }
  const prepare: PrepareInventory = (action, input) => enqueue(() =>
    prepareInventoryValidation(draft.protected_person_id, draft.id, revision.current, { ...input, action }));

  async function finish(reason: string) {
    const invalidField = document.querySelector<HTMLElement>("form[data-inventory-line] :invalid");
    if (invalidField) {
      const details = invalidField.closest("details");
      if (details) details.open = true;
      invalidField.focus();
      setError("Corrigez la saisie de la ligne avant de valider.");
      return;
    }
    setPending((count) => count + 1);
    try {
      await queue.current;
      const result = await finishInventory(draft.protected_person_id, draft.id, revision.current, "validate", reason);
      if ("error" in result) setError(result.error);
      else { router.push(`?version=${result.data}`); router.refresh(); }
    } catch { setError("Impossible de valider l’inventaire. Réessayez."); }
    finally { setPending((count) => count - 1); }
  }

  return <div className="space-y-4">
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="font-bold">Brouillon du {formatInventoryDate(draft.reference_date)}</p>
      <InventoryReviewPanel draft={draft} review={review} editable={editable} prepare={prepare} />
      {editable && <p role="status" className="text-sm text-slate-700">{pending ? "Enregistrement…" : status}</p>}
      {error && <p role="alert" className="auth-message auth-message-error mt-2">{error}</p>}
      {unconfirmed.length > 0 && <div id="confirmation-estimations" tabIndex={-1} className="mt-3 flex flex-wrap items-center gap-2 text-sm text-amber-900">
        <span>{unconfirmed.length} valeur(s) antérieure(s) à confirmer.</span>
        {editable && <button type="button" className="button button-secondary" disabled={pending > 0} onClick={() => void save("confirm")}>Confirmer ces valeurs</button>}
      </div>}
      {editable && <button type="button" className="button button-secondary mt-2" disabled={pending > 0}
        onClick={() => void save("refresh")}>Actualiser depuis le patrimoine</button>}
    </div>
    {inventorySections.map(({ id, label }) => <section key={id} id={`rubrique-${id}`} tabIndex={-1} className="rounded-xl border border-slate-200 bg-white p-4">
      <h2 className="mb-2 font-bold">{label}</h2>
      {lines.filter((line) => line.section === id).map((line) =>
        <InventoryLineRow key={`${line.id}:${draft.revision >= refreshKey ? refreshKey : 0}`}
          line={line} date={draft.reference_date} editable={editable} busy={pending > 0} save={save}
          prepare={prepare} documents={documents} links={links.filter((link) => link.line_id === line.id)} />)}
      {editable && <AddInventoryLine section={id} date={draft.reference_date} save={save} />}
    </section>)}
    <div className="rounded-xl border border-slate-200 bg-white p-4">
      <p className="font-bold">{totals.partial ? "Totaux partiels" : "Totaux"}</p>
      <dl className="mt-2 grid gap-2 sm:grid-cols-3">
        {[["Actifs connus", totals.assets], ["Dettes connues", totals.debts], ["Patrimoine net connu", totals.net]].map(([label, total]) =>
          <div key={label}><dt className="text-sm">{label}</dt><dd className="font-bold">{formatInventoryAmount(Number(total))}</dd></div>)}
      </dl>
      {totals.partial && <p className="mt-2 text-sm text-amber-900">Certaines valeurs ou présences restent à vérifier.</p>}
    </div>
    {canValidate && <InventoryFinalize draft={draft} review={review} lines={lines} previousReserve={previousReserve} busy={pending > 0} finish={finish} />}
  </div>;
}
