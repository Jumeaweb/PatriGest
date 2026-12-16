"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ImportAction, BankImportPayload, BankImportResult } from "./atomic-bank-import";
import { confirmBankImportDocument, ExpiredBankImportCandidate, inspectBankImportDocument,
  type DocumentChoice, type DocumentLookup } from "./bank-import-document-client";

type Draft = Omit<BankImportPayload, "confirmed" | "requestId">;
type Lookup = { key: string; data?: DocumentLookup; error?: string };
const currency = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const money = (cents: number) => currency.format(cents / 100);
const date = (value: string) => value.split("-").reverse().join("/");

export function BankImportConfirmation({ action, draft, documentOnlyDraft, reason, document, sha256, end,
  knownFile, selection, statementClosing, setWriting, afterImport, children }: {
  action: ImportAction; draft: Draft | null; documentOnlyDraft: Draft | null; reason: string | null;
  document?: { endpoint: string; file: File };
  sha256?: string; end?: string; knownFile: boolean;
  selection: { count: number; debit: number; credit: number }; statementClosing: number | null;
  setWriting: (writing: boolean) => void; afterImport: () => void; children: ReactNode;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<BankImportResult | null>(null);
  const [keepPdf, setKeepPdf] = useState(true);
  const [savedPdf, setSavedPdf] = useState(false);
  const [pick, setPick] = useState("");
  const [retry, setRetry] = useState(0);
  const [expired, setExpired] = useState(false);
  const [phase, setPhase] = useState("");
  const [lookup, setLookup] = useState<Lookup>();
  const receipt = useRef<{ signature: string; id: string } | null>(null);
  const pending = useRef(false);
  const endpoint = document?.endpoint;
  const canInspect = Boolean(draft || documentOnlyDraft && !knownFile);
  const lookupKey = JSON.stringify([endpoint, sha256, end, retry]);

  useEffect(() => {
    if (!canInspect || !keepPdf || !endpoint || !sha256 || !end) return;
    const controller = new AbortController();
    void inspectBankImportDocument(endpoint, { sha256, end }, controller.signal).then(
      (data) => { if (!controller.signal.aborted) setLookup({ key: lookupKey, data }); },
      (failure: unknown) => { if (!controller.signal.aborted) setLookup({ key: lookupKey,
        error: failure instanceof Error ? failure.message : "Recherche du relevé indisponible." }); },
    );
    return () => controller.abort();
  }, [canInspect, keepPdf, endpoint, sha256, end, lookupKey]);

  const search = lookup?.key === lookupKey ? lookup : undefined;
  const info = search?.data;
  const canOfferPdfOnly = Boolean(keepPdf && document && documentOnlyDraft && info && !info.bound && !knownFile);
  const activeDraft = draft ?? (canOfferPdfOnly ? documentOnlyDraft : null);
  const exact = info?.exact.find((version) => version.versionId === pick) ?? (info?.exact.length === 1 ? info.exact[0] : undefined);
  const candidate = info?.candidate;
  let choice: DocumentChoice | undefined;
  if (info?.bound) choice = { kind: "reuse", ...info.bound };
  else if (exact) choice = { kind: "reuse", statementId: exact.statementId, versionId: exact.versionId };
  else if (!knownFile && info && !info.exact.length && !candidate) choice = { kind: "new" };
  else if (!knownFile && candidate && !candidate.frozen && pick === "replace") choice = {
    kind: "replace", statementId: candidate.statementId, updatedAt: candidate.updatedAt,
  };
  const missingClosing = !knownFile && keepPdf && info && !info.bound && !info.exact.length && statementClosing === null;
  const canSubmit = Boolean(activeDraft && !busy && !expired && (!keepPdf || !document || choice && !missingClosing));
  const selected = draft?.rows.filter((row) => row.mode === "import") ?? [];

  async function submit() {
    if (!canSubmit || !activeDraft || result || pending.current) return;
    const retain = Boolean(keepPdf && document && choice);
    const signature = JSON.stringify([activeDraft, retain ? choice : null, !draft]);
    if (receipt.current?.signature !== signature) receipt.current = { signature, id: crypto.randomUUID() };
    pending.current = true;
    setBusy(true); setWriting(true); setError("");
    const payload = { ...activeDraft, requestId: receipt.current.id, confirmed: true } as const;
    try {
      if (retain && document && choice) {
        const saved = await confirmBankImportDocument({ ...document, payload, choice, documentOnly: !draft, progress: setPhase });
        setResult(saved); setSavedPdf(true); afterImport();
        router.refresh();
      } else {
        const confirmation = await action(payload);
        if (confirmation.ok) { setResult(confirmation.result); afterImport(); }
        else setError(confirmation.message);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Réponse indisponible. Réessayez sans modifier la sélection.");
      setExpired(failure instanceof ExpiredBankImportCandidate);
    } finally {
      pending.current = false;
      setBusy(false); setWriting(false); setPhase("");
    }
  }

  return <>
    {document && <div className="mb-2 space-y-1 text-sm">
      <label className="inline-flex items-center gap-2 font-semibold"><input type="checkbox" checked={keepPdf}
        disabled={busy || Boolean(result)} onChange={(event) => {
          setKeepPdf(event.target.checked); setError(""); setExpired(false);
        }} />Enregistrer également le relevé PDF</label>
      {keepPdf && !result && search?.error && <p role="alert">{search.error}{" "}
        <button type="button" className="underline" disabled={busy} onClick={() => setRetry(retry + 1)}>Relancer la recherche</button></p>}
      {canInspect && keepPdf && !result && !search && sha256 && end && <p role="status">Recherche du relevé…</p>}
      {knownFile && canInspect && keepPdf && info && !info.bound && !info.exact.length && <p role="alert">La version PDF déjà enregistrée n’a pas pu être sélectionnée. Relancez l’analyse.</p>}
      {missingClosing && !result && <p className="text-amber-900">Solde de clôture illisible. Décochez la conservation du PDF pour importer les lignes validées.</p>}
      {keepPdf && !result && !info?.bound && info && info.exact.length > 1 && <label className="block">
        Version identique à utiliser
        <select className="ml-2 rounded border p-1" value={pick} disabled={busy} onChange={(event) => setPick(event.target.value)}>
          <option value="">Choisir une version</option>
          {info.exact.map((version) => <option key={version.versionId} value={version.versionId}>
            {date(version.endDate)} · Version {version.number} · {version.name}
          </option>)}
        </select>
      </label>}
      {!knownFile && keepPdf && !result && info && !info.bound && !info.exact.length && candidate && !missingClosing && (
        <div className="text-amber-900">
          {candidate.frozen ? <p>Le relevé est protégé. Décochez la conservation du PDF pour importer les lignes admissibles.</p> :
            <label className="inline-flex items-center gap-2"><input type="checkbox" checked={pick === "replace"} disabled={busy}
              onChange={(event) => setPick(event.target.checked ? "replace" : "")} />
              {candidate.name ? "Le PDF est différent. Ajouter une nouvelle version au relevé du " : "Associer ce PDF au relevé du "}{date(candidate.endDate)}.
            </label>}
        </div>
      )}
    </div>}
    <fieldset className="min-w-0" disabled={Boolean(result)}>{children}</fieldset>
    <section aria-label="Confirmation d’import" className="sticky bottom-0 z-10 mt-2 border-t border-slate-200 bg-slate-50 py-2 text-sm">
      {result ? <p role="status" className="font-semibold text-emerald-900">
        {result.count === 0 ? "PDF associé. Aucune opération créée." : <>
          {result.count} {result.count === 1 ? "opération enregistrée" : "opérations enregistrées"} · Dépenses {money(result.debit)} · Recettes {money(result.credit)}.
          {savedPdf && " PDF associé."}</>}
      </p> : <>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold">{selection.count} {selection.count === 1 ? "opération sélectionnée" : "opérations sélectionnées"} · Dépenses {money(selection.debit)} · Recettes {money(selection.credit)}</p>
          {(draft || !documentOnlyDraft || canOfferPdfOnly) && <button type="button" className="button button-primary" disabled={!canSubmit} onClick={() => void submit()}>
            {busy ? "Importation en cours…" : selected.length === 1 ? "Importer l’opération validée"
              : selected.length > 1 ? `Importer les ${selected.length} opérations validées`
              : canOfferPdfOnly ? "Enregistrer le PDF seul" : "Importer"}
          </button>}
        </div>
        {!draft && reason && <p className="mt-1 text-slate-600">{reason}</p>}
        {phase && <p role="status">{phase}</p>}
        {error && <p role="alert" className="font-semibold text-red-800">{error}</p>}
        {expired && <button type="button" className="underline" onClick={() => {
          receipt.current = null; setExpired(false); setError(""); setRetry(retry + 1);
        }}>Préparer un nouveau dépôt</button>}
      </>}
    </section>
  </>;
}
