"use client";

import { useId, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { finishInventory } from "./actions";
import { inventoryIssueTarget } from "./inventory-issue-target";
import {
  type InventoryDocument, type InventoryDraft, type InventoryEvidence, type InventoryLine, type InventoryReview,
  formatInventoryDate, inventoryMeasureLabel, inventorySections, inventoryUsesArticle503,
} from "./model";

const subscribeToHydration = () => () => {};
const clientReady = () => true;
const serverPending = () => false;
function useHydrated() {
  return useSyncExternalStore(subscribeToHydration, clientReady, serverPending);
}

export type PrepareInventory = (action: "measure" | "formalities" | "right" | "link" | "unlink", input: Record<string, unknown>) => Promise<boolean>;

export function InventoryLineEvidence({ line, documents, links, editable, prepare }: {
  line: InventoryLine; documents: InventoryDocument[]; links: InventoryEvidence[]; editable: boolean; prepare: PrepareInventory;
}) {
  const selector = useId();
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const numberOfLinks = links.length;
  const candidates = documents.filter((d) => !links.some((l) => d.document_id === (l.bank_version_id ?? l.proof_version_id)));
  async function associate() {
    const document = candidates.find((candidate) => `${candidate.kind}:${candidate.document_id}` === picked);
    if (!document) return;
    setBusy(true);
    try {
      if (await prepare("link", { lineId: line.id, kind: document.kind, documentId: document.document_id })) setPicked("");
    } finally { setBusy(false); }
  }
  return <div className="mt-2 space-y-2 border-t border-slate-200 pt-2">
    {editable ? <label className="block">Nature du droit, si applicable<input name="rightNature" className="auth-input" maxLength={120}
      defaultValue={line.right_nature ?? ""}
      onBlur={(event) => {
        const nature = event.target.value.trim();
        if (nature !== (line.right_nature ?? "")) void prepare("right", { lineId: line.id, nature });
      }} /></label> : line.right_nature && <p>Nature du droit · {line.right_nature}</p>}
    <p className="font-semibold">Justificatifs liés ({numberOfLinks})</p>
    {links.map((link) => {
      const match = documents.find((doc) => doc.document_id === (link.bank_version_id ?? link.proof_version_id));
      return <div key={link.id} className="flex flex-wrap items-center gap-2">
        <span className="break-all">{match ? `${match.name} · v${match.version_number}` : "Version indisponible"}</span>
        {editable && <button className="button button-secondary" type="button" onClick={() => void prepare("unlink", { lineId: line.id, evidenceId: link.id })}>Dissocier</button>}
      </div>;
    })}
    {editable && (candidates.length > 0 ? <div className="flex flex-wrap items-end gap-2">
      <label htmlFor={selector} className="min-w-0 max-w-full flex-1">Version privée déjà enregistrée
        <select id={selector} className="auth-input" value={picked} onChange={(event) => setPicked(event.target.value)}>
          <option value="">Choisir un fichier…</option>
          {candidates.map((document) => <option key={`${document.kind}:${document.document_id}`} value={`${document.kind}:${document.document_id}`}>
            {document.name} · v{document.version_number}
          </option>)}
        </select>
      </label>
      <button className="button button-secondary" disabled={!picked || busy} type="button" onClick={() => void associate()}>Associer</button>
    </div> : <p className="text-slate-600">Aucune autre version vérifiée à associer.</p>)}
  </div>;
}

const formalFields = [
  ["officer","Officier public ou ministériel"],
  ["witness1","Premier témoin majeur"],
  ["witness2","Second témoin majeur"],
  ["counsel","Avocat présent, le cas échéant"],
  ["deputy","Subrogé présent, si désigné"],
  ["otherAttendees","Autres personnes présentes"],
  ["prescriptions","Prescriptions particulières de la mesure"],
] as const;

export function InventoryReviewPanel({ draft, review, editable, prepare }: {
  draft: InventoryDraft; review: InventoryReview; editable: boolean; prepare: PrepareInventory;
}) {
  const hydrated = useHydrated();
  const measure = review.measures.find((m) => m.id === draft.measure_id);
  const official = inventoryUsesArticle503(measure?.type);
  const dirty = useRef(false);
  const savedFields = useRef(JSON.stringify(draft.formalities));
  function saveFormalities(form: HTMLFormElement) {
    if (!dirty.current) return;
    dirty.current = false;
    const fields = { ...draft.formalities, ...Object.fromEntries(new FormData(form)) };
    const key = JSON.stringify(fields);
    if (key === savedFields.current) return;
    savedFields.current = key;
    void prepare("formalities", { fields }).then((ok) => { if (!ok && savedFields.current === key) { savedFields.current = ""; dirty.current = true; } });
  }
  return <section id="mesure-inventaire" tabIndex={-1} className="mt-3 space-y-2 text-sm">
    {measure && <p><strong>Mesure applicable</strong> · {inventoryMeasureLabel(measure.type)}{measure.reference && ` · ${measure.reference}`}</p>}
    {editable && (!measure || review.measures.length > 1) &&
      (review.measures.length ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        const measureId = String(new FormData(event.currentTarget).get("measureId") ?? "");
        if (measureId) void prepare("measure", { measureId });
      }}>
        <label className="block min-w-0 max-w-lg flex-1 font-semibold">Mesure applicable à confirmer
          <select key={draft.measure_id ?? "none"} name="measureId" disabled={!hydrated} className="auth-input mt-1" defaultValue={measure?.id ?? ""} required>
            <option value="">Choisir une mesure du dossier…</option>
            {review.measures.map((m) => <option key={m.id} value={m.id}>
              {inventoryMeasureLabel(m.type)} · {m.start ? formatInventoryDate(m.start) : "date de début inconnue"}{m.reference && ` · ${m.reference}`}
            </option>)}
          </select>
        </label>
        <button className="button button-secondary" disabled={!hydrated}>Confirmer la mesure</button>
      </form> : <p className="text-amber-900">Aucune mesure du dossier ne couvre cette date.{" "}<a className="focus-ring font-semibold underline" data-inventory-measure-link href={`/dossiers/${draft.protected_person_id}#mesure-protection`}>Ouvrir la mesure du dossier</a></p>)}
    <details id="formalites-inventaire" className="mt-2">
      <summary className="focus-ring w-fit cursor-pointer font-semibold">Formalités et prescriptions</summary>
      {official
        ? <p className="my-2 text-slate-700">Articles 503 du Code civil et 1253 du CPC. Indiquez les personnes présentes. Si l’inventaire est réalisé sans officier public ou ministériel, renseignez deux témoins majeurs indépendants. Les personnes présentes signeront le document.</p>
        : <p className="my-2 text-slate-700">Renseignez les prescriptions particulières prévues par la décision ou le mandat si elles s’appliquent.</p>}
      <form onChange={() => { dirty.current = true; }} className="grid gap-3 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); saveFormalities(event.currentTarget); }}
        onBlur={(event) => { if (editable && !event.currentTarget.contains(event.relatedTarget as Node | null)) saveFormalities(event.currentTarget); }}>
        {official && <>
          <label>Présence de la personne protégée<select disabled={!editable} className="auth-input" name="protectedAttendance" defaultValue={draft.formalities.protectedAttendance ?? ""}>
            <option value="">À préciser</option><option value="present">Présente</option><option value="not_present">Absente selon les conditions applicables</option>
          </select></label>
          <label>Budget prévisionnel<select disabled={!editable} className="auth-input" name="budget" defaultValue={draft.formalities.budget ?? ""}>
            <option value="">À préparer</option><option value="prepared">Préparé pour être joint</option>
          </select></label>
        </>}
        {formalFields.filter(([name]) => official || name === "prescriptions" || name === "otherAttendees").map(([name,label]) =>
          <label key={name}>{label}<input disabled={!editable} className="auth-input" name={name} maxLength={500}
            defaultValue={draft.formalities[name] ?? ""} /></label>)}
      </form>
    </details>
  </section>;
}

export function InventoryFinalize({ draft, review, lines, previousReserve, busy, finish }: {
  draft: InventoryDraft; review: InventoryReview; lines: InventoryLine[]; previousReserve: string; busy: boolean; finish: (reason: string) => Promise<void>;
}) {
  const hydrated = useHydrated();
  const blocking = review.issues.some((issue) => issue.blocking);
  const reserved = review.issues.some((issue) => !issue.blocking);
  const [reason, setReason] = useState(previousReserve);
  const count = review.issues.length;
  return <section className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
    <h2 className="font-bold">Valider l’inventaire</h2>
    {draft.correction_reason && <p className="text-sm">Motif de rectification · {draft.correction_reason}</p>}
    <p aria-live="polite" className="text-sm font-semibold text-amber-900">
      {count > 0 ? `${count} point${count === 1 ? "" : "s"} restant à vérifier` : null}
    </p>
    {count > 0 && <ul className="space-y-1 text-sm">
      {review.issues.map((issue) => {
        const line = lines.find((entry) => entry.id === issue.lineId);
        const label = line?.source_key.startsWith("coverage:")
          ? inventorySections.find((section) => section.id === line.section)?.label
          : line?.designation;
        const target = inventoryIssueTarget(issue);
        const id = target.id ?? "mesure-inventaire";
        return <li key={`${issue.lineId ?? ""}:${issue.label}`}>
          <a className="focus-ring underline! decoration-2 underline-offset-2" href={`#${id}`} onClick={(event) => {
            const region = document.getElementById(id);
            if (!region) return;
            event.preventDefault();
            const details = region instanceof HTMLDetailsElement ? region : target.details ? region.querySelector("details") : null;
            if (details) details.open = true;
            const reveal = () => {
              const field = region.querySelector<HTMLElement>(target.field);
              const fallback = target.fallback ? region.querySelector<HTMLElement>(target.fallback) : null;
              const element = field ?? fallback ?? region;
              element.focus({ preventScroll: true });
              element.scrollIntoView({ block: "center" });
            };
            if (target.fallback) requestAnimationFrame(() => requestAnimationFrame(reveal));
            else reveal();
          }}>{label && <>{label} · </>}{issue.label}</a>
          {issue.blocking && <strong> · Bloquant</strong>}
        </li>;
      })}
    </ul>}
    <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void finish(reserved ? reason.trim() : ""); }}>
      {reserved && !blocking && <label className="block text-sm">Motif des réserves
        {previousReserve && <span className="block text-slate-600">Motif de la version précédente. Relisez-le avant de valider.</span>}
        <textarea value={reason} onChange={(event) => setReason(event.target.value)} required maxLength={1500}
          className="auth-input mt-1 min-h-20 py-2" />
      </label>}
      <button className="button button-primary" disabled={!hydrated || blocking || busy || (reserved && !reason.trim())}>
        {reserved && !blocking ? "Valider l’inventaire avec réserves" : "Valider l’inventaire"}
      </button>
    </form>
  </section>;
}

export function InventoryRectify({ draft }: { draft: InventoryDraft }) {
  const hydrated = useHydrated();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return <details>
    <summary className="button button-secondary cursor-pointer">Rectifier l’inventaire</summary>
    <form className="mt-2 space-y-2" onSubmit={async (event) => {
      event.preventDefault();
      const reason = String(new FormData(event.currentTarget).get("reason") ?? "");
      setBusy(true); setError("");
      try {
        const result = await finishInventory(draft.protected_person_id, draft.id, draft.revision, "rectify", reason);
        if ("error" in result) setError(result.error);
        else { router.push(`?brouillon=${draft.id}`); router.refresh(); }
      } catch { setError("Impossible d’ouvrir la rectification. Réessayez."); }
      finally { setBusy(false); }
    }}>
      <label className="block text-sm">Motif de rectification<textarea name="reason" required maxLength={1500} className="auth-input mt-1 min-h-20 py-2" /></label>
      <button className="button button-secondary" disabled={!hydrated || busy}>Ouvrir la rectification</button>
      {error && <p role="alert" className="auth-message auth-message-error">{error}</p>}
    </form>
  </details>;
}
