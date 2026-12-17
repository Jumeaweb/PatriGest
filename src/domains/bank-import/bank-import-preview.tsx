"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import { classifyImportedOccurrences, prepareBankImport, type ImportAction } from "./atomic-bank-import";
import { BankImportConfirmation } from "./atomic-bank-import-confirmation";
import { BankImportTable } from "./bank-import-table";
import type { Category } from "@/types/database";
import { BankClassificationPanel, BankClassificationPreferences } from "./bank-classification-panel";
import { proposeBankClassification, selectableBankCategories, validBankClassification, type AttestedClassification, type ClassificationAction, type ClassificationChoice } from "./bank-classification";
import { useBankClassificationPreferences } from "./use-bank-classification-preferences";
import { BankLabelPreferencesDialog } from "./bank-label-preferences-dialog";
import { creditorFromLabelKey, creditorLabelKey, normalizeCreditorName, type BankPreferenceAction, type PreferenceRequest, type StoredBankLabelPreference } from "./bank-label-preference";
import { associatedRow, bankPdfFingerprint, canOmitFromImport, canRecognize, compareOperations, periodsOverlap, selectionSummary, type ComparisonAction, type ComparisonContext, type ComparisonOperation, type Decision, type Finding, type Period } from "./duplicate-comparison";
import { DuplicateComparisonPanel } from "./duplicate-comparison-panel";
import { DuplicateSelectionSummary, FileWarnings, type FileNotice } from "./duplicate-comparison-summary";
import { PdfPreview } from "./pdf-preview";
import { OcrRowReview, ocrReviewLabel } from "./ocr-row-review";
import { rememberLabel, suggestLabel, type LabelHistory, type LabelPreference, type LabelSuggestion } from "./label-suggestions";
import { amountInCents, bankAccountingStatus, bankImportIdentityError, compareAccount, editRow, isCorrected, maskedReference, pendingOcr, reviewTotals, reusableLabelKey, rowErrors, rowsFrom, similarLabelRows, type AccountForReview, type ReviewRow } from "./preview-model";
import type { AnalysisError, AnalysisProgress, Evidence, Operation, ParsedStatement } from "./types";

const euro = new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" });
const money = (value: number | null | undefined) => value == null ? "Non disponible" : euro.format(value / 100);
const date = (value: string | null | undefined) => value ? value.split("-").reverse().join("/") : "Non disponible";
const errors: Record<AnalysisError, string> = {
  CANCELLED: "Analyse annulée.", TOO_LARGE: "Le PDF dépasse 10 Mio.", TOO_MANY_PAGES: "Le PDF dépasse 30 pages.",
  INVALID_PDF: "Le fichier ne peut pas être lu comme PDF.", PASSWORD_PROTECTED: "Ce PDF est protégé par un mot de passe.",
  UNSUPPORTED_BROWSER: "Ce navigateur ne permet pas l’analyse locale.", UNRECOGNIZED: "Le format du relevé SG ou SG SMC n’a pas été reconnu.",
  READ_FAILED: "L’analyse a échoué. Vérifiez le fichier et réessayez.",
};
const progressText: Record<AnalysisProgress["stage"], string> = {
  loading: "Ouverture du PDF", extracting: "Lecture du texte", ocr: "Reconnaissance OCR", retrying: "Seconde lecture OCR", checking: "Contrôles du relevé",
};
const issues: Record<string, string> = {
  PAGE_COUNT_MISMATCH: "Le nombre de pages diffère du nombre imprimé.", PAGE_NUMBER_MISMATCH: "La pagination imprimée est incohérente.",
  PAGE_COUNT_UNAVAILABLE: "Le nombre de pages imprimé est absent.", ACCOUNT_MISMATCH: "Les pages présentent des identifiants de compte divergents.",
  ACCOUNT_UNAVAILABLE: "L’identifiant du compte n’a pas été lu.", PERIOD_MISMATCH: "Les périodes imprimées se contredisent.",
  PERIOD_UNAVAILABLE: "La période du relevé n’a pas été lue.", PERIOD_FROM_BALANCES: "La période est déduite des dates des soldes.",
  PRINTED_TOTAL_UNAVAILABLE: "Au moins un total imprimé reste à confirmer.", INVALID_PRINTED_TOTALS: "Les totaux imprimés sont ambigus.",
  BALANCE_UNAVAILABLE: "Un solde nécessaire au contrôle n’a pas été lu.", BALANCE_AMOUNT_UNCERTAIN: "Un montant de solde reste à confirmer.",
  UNRESOLVED_OPERATION_ROW: "Une ligne du PDF reste illisible ou ambiguë.", MULTIPLE_TOTALS: "Plusieurs totaux imprimés ont été détectés.",
  MULTIPLE_OPENING_BALANCES: "Plusieurs soldes d’ouverture ont été détectés.", NO_OPERATIONS_DETECTED: "Aucune opération détectée.",
  AMBIGUOUS_OPERATION_ATTACHMENT: "Le rattachement de certaines dates, montants ou lignes de libellé est ambigu. Vérifiez les lignes dans le PDF.",
  OCR_COMPARISON_UNAVAILABLE: "Les métadonnées des deux lectures ne permettent pas de les rapprocher.",
  OCR_SECOND_READ_UNAVAILABLE: "La seconde lecture OCR a échoué. Vérifiez la lecture disponible à partir du PDF.",
  OCR_FIRST_READ_UNRECOGNIZED: "La première lecture OCR n’a pas reconnu le relevé.",
  OCR_SOURCE: "Ligne lue par OCR.", VALUE_DATE_UNCERTAIN: "Date de valeur à confirmer.", LABEL_MISSING: "Libellé à vérifier.",
  OPERATION_DATE_UNCERTAIN: "Date d’opération à vérifier.", OPERATION_OUTSIDE_PERIOD: "Date lue hors période.",
};
const controlClass = "auth-input min-w-0 w-full";
const button = "button button-secondary";
const origins: Record<LabelSuggestion["origin"], string> = {
  preference: "Préférence mémorisée", history: "Historique du dossier",
  simplified: "Simplification du libellé bancaire", original: "Libellé bancaire original",
};
const noHistory: LabelHistory[] = [];
const noClassifications: AttestedClassification[] = [];
const noCategories: Category[] = [];

function Summary({ statement, account, rows, accepted, accept }: {
  statement: ParsedStatement; account: AccountForReview; rows: ReviewRow[]; accepted: boolean; accept: (value: boolean) => void;
}) {
  const result = reviewTotals(statement, rows, account, accepted);
  const fields = [
    ["Banque", statement.institution === "SG_SMC" ? "SG SMC" : "SG"],
    ["Type de compte", statement.accountType === "current" ? "Compte courant" : statement.accountType === "livret_a" ? "Livret A" : "Non identifié"],
    ["Identifiant lu", maskedReference(statement.accountIdentifier)],
    ["Compte choisi", account.name + " · " + account.bank + " · " + maskedReference(account.reference)],
    ["Numéro de relevé", statement.statementNumber ?? "Non identifié"],
    ["Période", statement.period ? date(statement.period.start) + " – " + date(statement.period.end) : "Non disponible"],
    ["Pages lues / attendues", statement.pages.length + " / " + (statement.expectedPages ?? "?")],
    ["OCR", statement.pages.filter((p) => p.source === "ocr").length + " page(s)"],
    ["Solde précédent", money(statement.opening?.cents) + " · " + date(statement.opening?.date)],
    ["Nouveau solde imprimé", money(statement.closing?.cents) + " · " + date(statement.closing?.date)],
    ["Lignes initialement détectées", statement.operations.length],
    ["Opérations retenues pour les contrôles bancaires", result.retained],
  ];
  const comparison = [
    ["Débits", result.invalidAmount ? null : result.debit, statement.totals.printedDebit, result.debitGap],
    ["Crédits", result.invalidAmount ? null : result.credit, statement.totals.printedCredit, result.creditGap],
    ["Clôture", result.closing, statement.closing?.cents ?? null, result.closingGap],
    ...result.intermediate.map(({ balance, computed, gap }) => ["Intermédiaire · " + date(balance.date), computed, balance.cents, gap] as const),
  ] as const;
  return <section aria-label="Contrôles du relevé" className="space-y-3 rounded-xl border border-slate-200 bg-white p-3">
    <dl className="grid gap-2 text-sm sm:grid-cols-2 lg:grid-cols-4">{fields.map(([title, value]) => <div key={title} className="min-w-0 break-words"><dt className="text-xs font-semibold text-slate-600">{title}</dt><dd>{value}</dd></div>)}</dl>
    <div className="grid gap-2 text-sm sm:grid-cols-3">{comparison.map(([title, calculated, printed, gap], i) => <div key={i} className="rounded-lg border border-slate-200 p-2">
      <strong>{title}</strong><p>Recalculé {money(calculated)}</p><p>Imprimé {money(printed)}</p>
      <p className={gap ? "font-bold text-red-800" : "text-slate-600"}>Écart {gap !== null && gap > 0 ? "+" : ""}{money(gap)}</p>
    </div>)}</div>
    {result.accountCheck.mismatch ? <p className="font-semibold text-red-800">Le type ou l’identifiant du relevé contredit le compte choisi.</p>
      : result.accountCheck.uncertain ? <p className="text-amber-900">Le rapprochement de l’identité du compte reste à confirmer.</p>
      : <p className="text-emerald-800">Le type et la référence du compte correspondent aux données disponibles.</p>}
    {result.structural.length > 0 && <ul className="space-y-1 text-sm">{result.structural.map((issue, i) => <li key={i} className={issue.severity === "blocking" ? "text-red-800" : "text-amber-900"}>
      {issue.severity === "blocking" ? "Bloquant · " : "À vérifier · "}{issues[issue.code] ?? "Information à vérifier sur le PDF."}{issue.page ? " (page " + issue.page + ")" : ""}
    </li>)}</ul>}
    {result.caution && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={accepted} onChange={(event) => accept(event.target.checked)} />
      J’ai vérifié le compte et les avertissements sur le document original.</label>}
    <p role="status" className={result.ready ? "font-bold text-emerald-800" : "font-semibold text-slate-700"}>
      {result.ready ? "Prévisualisation vérifiée" : result.blocking ? "Prévisualisation bloquée par les contrôles." : "Vérifiez les lignes et les avertissements."}
    </p>
    <p className="text-xs text-slate-600">Des totaux concordants ne garantissent pas l’exactitude de chaque ligne.</p>
  </section>;
}

function OperationEditor({ row, position, statement, select, update, verify, memorize, applySimilar, similarCount, isRemembered, missingCreditorName, durable, busy, showClassificationHint }: {
  row: ReviewRow; position: number; statement: ParsedStatement; select: (source: Evidence) => void;
  update: (change: Partial<ReviewRow>) => void; verify: (value: boolean) => void;
  showClassificationHint: boolean;
  memorize: () => void; applySimilar: () => void; similarCount: number; isRemembered: boolean; missingCreditorName: boolean; durable: boolean; busy: boolean;
}) {
  const validation = rowErrors(row, statement.period);
  const controls = [
    ["Date d’opération", "date", "date"], ["Date de valeur", "valueDate", "date"],
  ] as const;
  return <fieldset aria-label={"Opération " + position} className={"min-w-0 space-y-3 rounded-xl border p-3 " + (row.excluded ? "border-slate-300 bg-slate-100" : "border-slate-200 bg-white")}>
    <legend className="px-1 text-sm font-bold">Opération {position} · {row.excluded ? row.source ? "Ligne erronée retirée" : "Ajout manuel retiré" : !row.source ? "Ajout manuel" : isCorrected(row) ? "Corrigée" : "Extraite"}</legend>
    {row.source && <button className={button} type="button" onClick={() => select(row.source!.origin)}>Voir la zone source · page {row.source.origin.page}</button>}
    {row.source?.ocr && <details className="text-sm"><summary>{ocrReviewLabel(row)}</summary>
      <OcrRowReview row={row} editable={!row.excluded} select={select} update={update} />
    </details>}
    {!row.excluded && <div className="grid gap-2 sm:grid-cols-2 text-sm">
      {controls.map(([title, key, type]) => <label key={key} className="min-w-0">{title}
        <input aria-label={title} className={controlClass} value={row[key]} type={type} onChange={(event) => update({ [key]: event.target.value })} />
      </label>)}
      {!row.source && <label>Libellé bancaire<input className={controlClass} value={row.label} onChange={(event) => update({ label: event.target.value })} /></label>}
      <label className="sm:col-span-2">Libellé de gestion<input className={controlClass} value={row.journalLabel}
        placeholder={!row.source ? "Libellé bancaire si laissé vide" : undefined} onChange={(event) => update({ journalLabel: event.target.value })} /></label>
      <label>Sens<select className={controlClass} value={row.direction} onChange={(event) => update({ direction: event.target.value as ReviewRow["direction"] })}>
        <option value="debit">Débit</option><option value="credit">Crédit</option></select></label>
      <label>{row.direction === "debit" ? "Débit (€)" : "Crédit (€)"}<input inputMode="decimal" className={controlClass} value={row.amount}
        onChange={(event) => update({ amount: event.target.value })} /></label>
      <p className="text-xs text-slate-600">{row.direction === "debit" ? "Crédit" : "Débit"} · —</p>
      {!row.source && statement.intermediate.length > 0 && <label className="sm:col-span-2">Position sur le relevé<select className={controlClass} value={row.before ?? ""}
        onChange={(event) => update({ before: event.target.value || undefined })}>
        <option value="">Position non confirmée</option>
        {statement.operations.map((original, i) => <option key={original.id} value={original.id}>Avant l’opération extraite {i + 1} · page {original.origin.page}</option>)}
        <option value="end">Après le dernier solde intermédiaire</option>
      </select></label>}
    </div>}
    {row.suggestion && <div className="space-y-1 break-words text-sm text-slate-700">
      <p><strong>Proposition</strong> {row.suggestion.label} · {origins[row.suggestion.origin]}</p>
      <div role="status">
        {isRemembered ? <p className="rounded-md border border-emerald-300 bg-emerald-50 px-2 py-1 font-semibold text-emerald-900">
          {durable ? "Libellé mémorisé dans ce dossier" : "Libellé mémorisé temporairement pour ce dossier"}
        </p> : row.journalLabel !== row.suggestion.label && <p className="font-semibold">Personnalisation ponctuelle</p>}
      </div>
      <p>Créancier ou bénéficiaire {row.suggestion.counterparty ?? "non identifié"}</p>
      {row.suggestion.ambiguous && <p className="text-amber-900">Correspondances divergentes. Vérifiez le libellé proposé.</p>}
      {showClassificationHint && row.suggestion.classification && <p>Rubrique suggérée par l’historique {row.suggestion.classification.label}
        {row.suggestion.classification.precision ? " · " + row.suggestion.classification.precision : ""} · à confirmer</p>}
      {!row.excluded && <div className="flex flex-wrap gap-2">
        {row.journalLabel !== row.suggestion.label && <button type="button" className={button} onClick={() => update({ journalLabel: row.suggestion!.label })}>Rétablir la proposition</button>}
        {reusableLabelKey(row) && row.journalLabel.trim() && <>
          {durable && !creditorFromLabelKey(reusableLabelKey(row)) && <p className="text-sm">Mémorisation disponible pour les prélèvements avec identifiant créancier SEPA vérifié.</p>}
          {(!isRemembered || missingCreditorName) && (!durable || creditorFromLabelKey(reusableLabelKey(row))) && <button type="button" className={button} disabled={busy} onClick={memorize}>Mémoriser ce libellé pour les prochaines opérations similaires</button>}
          {similarCount > 0 && <button type="button" className={button} onClick={applySimilar}>Appliquer aux autres lignes similaires ({similarCount})</button>}
        </>}
      </div>}
    </div>}
    {row.source && <details className="break-words text-sm"><summary>Consulter le libellé bancaire original</summary>
      <p className="mt-1 whitespace-pre-wrap">{row.source.label}</p>
      {row.source.references.length > 0 && <p>Références disponibles {row.source.references.join(" · ")}</p>}
      {isCorrected(row) && <p>{date(row.source.date)} · {date(row.source.valueDate)} · {row.source.direction === "debit" ? "Débit" : "Crédit"} {money(row.source.cents)}</p>}
      {!row.excluded && <label className="mt-2 block">Corriger le libellé lu<input className={controlClass} value={row.label}
        onChange={(event) => update({ label: event.target.value })} /></label>}
    </details>}
    {!row.excluded && validation.length > 0 && <ul className="text-sm text-red-800">{validation.map((message) => <li key={message}>{message}</li>)}</ul>}
    {row.source?.review.length ? <p className="text-xs text-amber-900">{row.source.review.map((code) => issues[code] ?? "Vérifier la lecture.").join(" ")}</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={row.verified} disabled={!row.excluded && validation.length > 0}
        onChange={(event) => verify(event.target.checked)} />{row.excluded ? "Retrait vérifié" : "Ligne vérifiée"}</label>
      {row.source ? <button className={button} type="button" onClick={() => update({ excluded: !row.excluded })}>
        {row.excluded ? "Restaurer la ligne" : "Retirer une ligne erronée"}
      </button> : <button className={button} type="button" onClick={() => update({ excluded: !row.excluded })}>
        {row.excluded ? "Rétablir l’ajout manuel" : "Retirer l’ajout manuel"}
      </button>}
    </div>
    {row.source && !row.excluded && <p className="text-xs text-slate-600">Réservé aux erreurs d’extraction. Le retrait recalcule les totaux et les soldes du relevé.</p>}
  </fieldset>;
}

function BankImportPreview({ account, onClose, dossierId, preferences, getPreferencesForAnalysis, history, onRemember, durable, busy, errorMessage, retry, comparisonAction, reviewedFiles, classification, importAction, documentEndpoint }: {
  account: AccountForReview; onClose: () => void; dossierId: string; preferences: readonly LabelPreference[];
  getPreferencesForAnalysis: () => Promise<readonly LabelPreference[]>;
  history: LabelHistory[]; onRemember: (key: string, value: string, creditorName?: string) => void;
  durable: boolean; busy: boolean; errorMessage: string; retry: () => void;
  importAction?: ImportAction;
  documentEndpoint?: string;
  comparisonAction?: ComparisonAction; reviewedFiles: RefObject<Map<string, Period>>;
  classification?: ReturnType<typeof useBankClassificationPreferences> & { categories: Category[]; history: AttestedClassification[] };
}) {
  const [file, setFile] = useState<File | null>(null);
  const [statement, setStatement] = useState<ParsedStatement | null>(null);
  const [alternative, setAlternative] = useState<ParsedStatement | null>(null);
  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [progress, setProgress] = useState<AnalysisProgress | null>(null);
  const [error, setError] = useState<AnalysisError | null>(null);
  const [page, setPage] = useState(1);
  const [showPdf, setShowPdf] = useState(false);
  const [source, setSource] = useState<Evidence | null>(null);
  const [dirty, setDirty] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [context, setContext] = useState<ComparisonContext | null>(null);
  const [comparisonError, setComparisonError] = useState("");
  const [fileNotices, setFileNotices] = useState<FileNotice[]>([]);
  const [decisions, setDecisions] = useState(new Map<string, Decision>());
  const [classificationChoices, setClassificationChoices] = useState(new Map<string, ClassificationChoice>());
  const [fingerprintSha, setFingerprintSha] = useState<string>();
  const [writing, setWriting] = useState(false);
  const active = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const canDiscard = () => !dirty || window.confirm(
    "Abandonner les corrections et les vérifications de cette prévisualisation ?"
    + (preferences.length ? (durable ? " Les préférences enregistrées restent disponibles dans le dossier." : " Les préférences mémorisées restent disponibles tant que le journal reste ouvert.") : ""),
  );
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { active.current?.abort(); active.current = null; element?.close(); };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  function propose(op: Operation) {
    return suggestLabel(op.label, op.direction, dossierId, preferences, history);
  }
  function clearResult() {
    setContext(null); setComparisonError(""); setFileNotices([]); setDecisions(new Map());
    setClassificationChoices(new Map()); setFingerprintSha(undefined);
    setStatement(null); setAlternative(null); setRows([]); setSource(null); setPage(1); setShowPdf(false); setError(null); setAccepted(false); setDirty(false);
  }
  async function analyze(selectedFile = file) {
    if (!selectedFile || active.current || !canDiscard()) return;
    clearResult();
    setFile(selectedFile);
    const controller = new AbortController();
    active.current = controller;
    setProgress({ stage: "loading" });
    try {
      const { analyzeBankStatement } = await import("./analyze-bank-statement");
      const result = await analyzeBankStatement(selectedFile, { signal: controller.signal, onProgress: (next) => {
        if (active.current === controller) setProgress(next);
      } });
      if (active.current !== controller || controller.signal.aborted) return;
      if (result.status === "error") setError(result.code);
      else {
        const parsed = result.statement;
        const loadedPreferences = await getPreferencesForAnalysis();
        if (active.current !== controller || controller.signal.aborted) return;
        setStatement(parsed);
        setAlternative(result.alternative ?? null);
        setRows(rowsFrom(parsed, (op) => suggestLabel(op.label, op.direction, dossierId, loadedPreferences, history)));
        if (comparisonAction) await compareWithJournal(selectedFile, parsed, controller);
      }
    } catch { if (active.current === controller && !controller.signal.aborted) setError("READ_FAILED"); }
    finally { if (active.current === controller) { active.current = null; setProgress(null); } }
  }
  async function compareWithJournal(pdf: File, parsed: ParsedStatement, controller: AbortController) {
    if (!comparisonAction) return;
    const period = parsed.period;
    const identityError = importAction ? bankImportIdentityError(parsed, account) : null;
    const notices: FileNotice[] = [];
    let fingerprint: Awaited<ReturnType<typeof bankPdfFingerprint>> | undefined;
    try {
      fingerprint = await bankPdfFingerprint(pdf, new Set(reviewedFiles.current.keys()));
    } catch { /* The preview can compare the journal without a hash. */ }
    const stillCurrent = () => active.current === controller && !controller.signal.aborted;
    if (!stillCurrent()) return;
    if (fingerprint) {
      setFingerprintSha(fingerprint.sha256);
      if (fingerprint.repeated) notices.push({ kind: "analyzed" });
      if (period) {
        if ([...reviewedFiles.current].some(([hash, previous]) => hash !== fingerprint.sha256 && periodsOverlap(previous, period)))
          notices.push({ kind: "analyzed-overlap" });
        reviewedFiles.current.set(fingerprint.sha256, period);
      }
    }

    async function inspectFingerprint() {
      if (!fingerprint || !comparisonAction) return;
      try {
        const result = await comparisonAction({ fileOnly: true, sha256: fingerprint.sha256 });
        if (result.ok && "knownFile" in result && result.knownFile) notices.push({ kind: "registered" });
      } catch { /* No match is presented when the lookup fails. */ }
    }

    if (!period || identityError || compareAccount(parsed, account).mismatch || !fingerprint && importAction) {
      if (identityError) setComparisonError(identityError);
      else if (!period || compareAccount(parsed, account).mismatch)
        setComparisonError("La comparaison exige une période lisible et un relevé compatible avec le compte choisi.");
      else setComparisonError("L’empreinte du PDF n’a pas pu être vérifiée. Relancez l’analyse.");
      await inspectFingerprint();
      if (stillCurrent()) setFileNotices(notices);
      return;
    }

    try {
      const result = await comparisonAction({ ...period, ...(fingerprint ? { sha256: fingerprint.sha256 } : {}) });
      if (!stillCurrent()) return;
      if (result.ok && "context" in result) {
        setContext(result.context);
        if (result.context.knownFile) notices.push({ kind: "registered" });
        for (const saved of result.context.overlappingStatements)
          notices.push(saved.start
            ? { kind: "registered-overlap", detail: "Du " + date(saved.start) + " au " + date(saved.end) }
            : { kind: "registered-unknown-start", detail: "Clôture le " + date(saved.end) });
      } else {
        setComparisonError(!result.ok ? result.message : "La comparaison avec le journal n’a pas pu être terminée.");
        await inspectFingerprint();
      }
    } catch {
      if (!stillCurrent()) return;
      setComparisonError("La comparaison avec le journal a échoué. Relancez l’analyse pour réessayer.");
      await inspectFingerprint();
    }
    if (stillCurrent()) setFileNotices(notices);
  }
  function select(evidence: Evidence) { setPage(evidence.page); setSource(evidence); }
  function close() { if (canDiscard()) onClose(); }
  function update(id: string, change: Partial<ReviewRow>) {
    if (["date", "valueDate", "direction", "amount", "label", "excluded"].some((key) => key in change)) {
      if (importAction) setDecisions((current) => { const next = new Map(current); next.delete(id); return next; });
      else setDecisions(new Map());
      setClassificationChoices((current) => { const next = new Map(current); next.delete(id); return next; });
    }
    setRows((current) => current.map((row) => row.id === id ? editRow(row, change) : row));
    setDirty(true); setAccepted(false);
  }
  function memorize(row: ReviewRow) {
    const key = reusableLabelKey(row);
    if (!key || !row.journalLabel.trim()) return;
    onRemember(key, row.journalLabel, creditorFromLabelKey(key) ? normalizeCreditorName(row.suggestion?.counterparty) : undefined);
  }
  function applySimilar(row: ReviewRow) {
    const group = similarLabelRows(rows, row);
    if (!group.length || !row.journalLabel.trim() ||
        !window.confirm("Appliquer ce libellé aux " + group.length + " autres lignes similaires non personnalisées ?")) return;
    const ids = new Set(group.map((item) => item.id));
    setRows((current) => current.map((item) => ids.has(item.id)
      ? editRow(item, { journalLabel: row.journalLabel }) : item));
    setDirty(true);
    setAccepted(false);
  }
  function verify(id: string, value: boolean) {
    setRows((current) => current.map((row) => row.id === id ? { ...row, verified: value && (row.excluded || pendingOcr(row).length === 0) } : row));
    setDirty(true);
  }
  const comparisonRows = rows.map((row): ComparisonOperation & { excluded: boolean; manual: boolean } => ({
    id: row.id, date: row.date, valueDate: row.valueDate || undefined, cents: amountInCents(row.amount) ?? 0,
    direction: row.direction, label: row.journalLabel || row.label, bankLabel: row.source?.label,
    counterparty: row.suggestion?.counterparty ?? undefined, excluded: row.excluded, manual: !row.source,
  }));
  const compared = context && statement?.period ? compareOperations(comparisonRows, statement.period, context) : new Map<string, Finding>();
  const findings = context && importAction ? classifyImportedOccurrences(rows, compared, context, true) : compared;
  const selection = selectionSummary(comparisonRows, findings, decisions);
  const rowPositions = new Map(rows.map((row, index) => [row.id, index + 1]));
  const review = importAction && statement ? { statement, account, rows, accepted, sha256: fingerprintSha,
    findings, decisions, choices: classificationChoices, categories: classification?.categories ?? noCategories,
    dossierId, preferences: classification?.entries ?? [], history: classification?.history ?? noClassifications, context } : null;
  const prepared = review ? prepareBankImport(review, false, true) : null;
  const documentOnlyDraft = review && documentEndpoint && !prepared?.payload ? prepareBankImport(review, true, true).payload : null;

  function chooseClassification(id: string, value: ClassificationChoice | null) {
    setClassificationChoices((current) => {
      const next = new Map(current);
      if (value) next.set(id, value); else next.delete(id);
      return next;
    });
    verify(id, false);
  }
  function chooseDuplicate(id: string, value: Decision | null) {
    setDecisions((current) => {
      const next = new Map(current);
      if (!value) next.delete(id);
      else if (value.kind !== "existing" || canRecognize(id, value.operationId, findings, current)) next.set(id, value);
      return next;
    });
    verify(id, false);
  }

  const bankCheck = statement && importAction ? reviewTotals(statement, rows, account, false) : null;
  const accounting = bankCheck && bankAccountingStatus(bankCheck);
  const knownFile = fileNotices.some(({ kind }) => kind === "registered");
  const checked = rows.filter((row) => row.verified && !row.excluded);
  const checkedTotals = { count: checked.length, debit: 0, credit: 0 };
  for (const row of checked) checkedTotals[row.direction] += amountInCents(row.amount) ?? 0;

  return <dialog ref={dialog} aria-labelledby="bank-import-title" onCancel={(event) => { event.preventDefault(); if (!writing) close(); }}
    className="m-auto max-h-[95dvh] w-[calc(100%-1rem)] max-w-[90rem] overflow-auto rounded-2xl bg-slate-50 p-3 text-slate-900 shadow-xl backdrop:bg-slate-950/60 sm:p-5">
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div><h2 id="bank-import-title" className="text-xl font-bold">Importer un relevé PDF</h2>{!importAction && <p className="text-sm text-slate-600">Prévisualisation locale · aucune opération enregistrée</p>}
        {!importAction && <p className="text-sm text-slate-600">{durable ? "Les libellés mémorisés explicitement sont enregistrés pour ce dossier." : "Les préférences de libellé sont temporaires. Elles restent en mémoire tant que ce journal reste ouvert."}</p>}</div>
      <button className={button} type="button" disabled={writing} onClick={close}>Fermer</button>
    </div>
    {errorMessage && <div className="mb-3"><p role="alert" className="text-red-800">{errorMessage}</p>
      <button type="button" className={button} disabled={busy} onClick={retry}>Actualiser les préférences</button></div>}
    <fieldset className="min-w-0" disabled={writing}>
    <div className="mb-4 flex flex-wrap items-end gap-2 rounded-xl border border-slate-200 bg-white p-3">
      <label className="min-w-0 max-w-full text-sm font-semibold">Relevé PDF
        <input ref={fileInput} className="mt-1 block max-w-full text-sm" type="file" accept=".pdf,application/pdf" disabled={Boolean(progress)} onChange={(event) => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (selected && importAction) void analyze(selected);
           else if (selected && canDiscard()) { clearResult(); setFile(selected); }
        }} />
      </label>
      {(!importAction || error || comparisonError) && <button className="button button-primary" type="button" disabled={!file || busy || Boolean(progress)} onClick={() => void analyze()}>{progress ? "Analyse en cours…" : statement || error ? "Relancer l’analyse" : "Analyser"}</button>}
      {progress && <button className={button} type="button" disabled={error === "CANCELLED"} onClick={() => { active.current?.abort(); clearResult(); setError("CANCELLED"); }}>Annuler l’analyse</button>}
      {file && <p className="basis-full break-all text-sm">{file.name} · {(file.size / 1048576).toLocaleString("fr-FR", { maximumFractionDigits: 2 })} Mio</p>}
      {progress && <p role="status" className="basis-full text-sm">{progressText[progress.stage]}{progress.page ? " · page " + progress.page + " / " + progress.pages : ""}</p>}
      {error && <p role="alert" className="basis-full text-sm text-red-800">{errors[error]}</p>}
    </div>
    {classification?.error && <div className="mb-3"><p role="alert" className="text-red-800">{classification.error}</p>
      <button type="button" className={button} onClick={classification.refresh}>Actualiser les classifications</button></div>}
    {!importAction && <FileWarnings notices={fileNotices} />}
    {statement && file && importAction && prepared && <>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">{account.name}{statement.period && ` · Du ${date(statement.period.start)} au ${date(statement.period.end)}`}</p>
          {bankCheck && <p className="text-sm text-slate-700" aria-live="polite">
            {bankCheck.retained} {bankCheck.retained === 1 ? "opération" : "opérations"} {rows.some((row) => row.excluded || !row.source)
              ? bankCheck.retained === 1 ? "retenue" : "retenues"
              : bankCheck.retained === 1 ? "détectée" : "détectées"}
            {" · Dépenses : "}{money(bankCheck.invalidAmount ? null : bankCheck.debit)}
            {" · Recettes : "}{money(bankCheck.invalidAmount ? null : bankCheck.credit)}
          </p>}
        </div>
        <button type="button" className={button} aria-expanded={showPdf} onClick={() => setShowPdf(!showPdf)}>{showPdf ? "Masquer le PDF" : "Voir le PDF"}</button>
      </div>
      {accounting && <p role="status" className={accounting.differences || accounting.incomplete
        ? "mb-2 rounded bg-amber-50 px-2 py-1 text-sm text-amber-900"
        : "mb-2 rounded bg-emerald-50 px-2 py-1 text-sm text-emerald-900"}>
        {accounting.differences ? "Écarts constatés dans les totaux ou les soldes."
          : accounting.incomplete ? "Contrôles des totaux et des soldes incomplets ou impossibles."
          : "Totaux et soldes concordants."}
        {accounting.differences && accounting.incomplete && " Certains contrôles restent incomplets."}
      </p>}
      {knownFile && <p role="status" className="mb-2 rounded bg-blue-50 px-2 py-1 text-sm text-blue-900">
        Ce PDF est déjà enregistré dans les relevés bancaires de ce compte.
      </p>}
      {comparisonError && <p role="alert" className="mb-2 text-sm text-red-800">{comparisonError}</p>}
      {showPdf && <div className="mb-2"><PdfPreview file={file} page={page} pages={statement.pages.length}
        changePage={(next) => { setPage(next); setSource(null); }} source={source} /></div>}
      <BankImportConfirmation action={importAction} draft={prepared.payload}
        reason={context && prepared.reason !== "Aucune opération nouvelle n’est sélectionnée." ? prepared.reason : null} documentOnlyDraft={documentOnlyDraft}
        document={documentEndpoint ? { endpoint: documentEndpoint, file } : undefined} sha256={fingerprintSha} end={statement.period?.end}
        knownFile={knownFile} selection={checkedTotals} statementClosing={statement.closing?.cents ?? null} setWriting={setWriting} afterImport={() => setDirty(false)}>
        <BankImportTable rows={rows.map((row, index) => {
          const key = reusableLabelKey(row);
          const creditorIcs = creditorFromLabelKey(key);
          const available = selectableBankCategories(classification?.categories ?? noCategories, row.direction);
          const classificationChoice = classificationChoices.get(row.id) ?? proposeBankClassification(dossierId, creditorIcs,
            available, classification?.entries ?? [], classification?.history ?? noClassifications).proposal ?? { categoryId: "", precision: "" };
          const finding = findings.get(row.id);
          const decision = decisions.get(row.id);
          const invalidLine = rowErrors({ ...row, label: row.label || row.journalLabel }, statement.period)[0]
            || (row.journalLabel.trim().length > 300 ? "Libellé de gestion trop long." : undefined)
            || (finding?.state === "blocked" ? finding.reason : undefined);
          const error = invalidLine || (decision?.kind !== "existing" && classificationChoice.categoryId
            && !validBankClassification(classificationChoice, available) ? "Complétez la précision ou choisissez une autre rubrique." : undefined);
          const remembered = preferences.some((entry) => entry.dossierId === dossierId && entry.key === key && entry.label === row.journalLabel);
          const details = <>
            <OcrRowReview row={row} editable={!row.excluded && finding?.state !== "certain" && decision?.kind !== "existing"}
              select={(evidence) => { select(evidence); setShowPdf(true); }} update={(change) => update(row.id, change)} />
            {row.source && <>
              <p className="break-words">{row.source.label}</p>
              {row.source.references.length > 0 && <p className="break-words">Références disponibles {row.source.references.join(", ")}</p>}
              <button type="button" className="text-blue-700 underline" onClick={() => { select(row.source!.origin); setShowPdf(true); }}>Voir la source · page {row.source.origin.page}</button>
            </>}
            {!row.excluded && finding?.state !== "certain" && decision?.kind !== "existing" && <label className="block">Date de valeur
              <input aria-label={`Date de valeur · Opération ${index + 1}`} type="date" className="ml-1 rounded border p-1"
                value={row.valueDate} onChange={(event) => update(row.id, { valueDate: event.target.value })} />
            </label>}
            {finding?.state !== "certain" && decision?.kind !== "existing" && <button type="button" className="block text-blue-700 underline"
              onClick={() => update(row.id, { excluded: !row.excluded })}>{row.excluded ? "Rétablir la ligne dans la lecture" : "Écarter cette ligne de la lecture"}</button>}
            {row.suggestion && <p>{origins[row.suggestion.origin]}</p>}
            {key && row.journalLabel.trim() && !remembered && (!durable || creditorIcs) && <button type="button" className="block text-blue-700 underline"
              disabled={busy} onClick={() => memorize(row)}>Mémoriser ce libellé</button>}
            {similarLabelRows(rows, row).length > 0 && <button type="button" className="block text-blue-700 underline"
              onClick={() => applySimilar(row)}>Appliquer ce libellé aux lignes similaires</button>}
            {classification && creditorIcs && finding?.state !== "certain" && decision?.kind !== "existing" && <BankClassificationPanel
              dossierId={dossierId} creditorIcs={creditorIcs} creditorName={normalizeCreditorName(row.suggestion?.counterparty)}
              direction={row.direction} categories={classification.categories} entries={classification.entries} history={classification.history}
              busy={classification.busy} editable={classification.editable} save={classification.send}
              include={finding?.state === "new" || decision?.kind === "distinct"} changed={() => setDirty(true)}
              controlledChoice={classificationChoice} choose={(value) => chooseClassification(row.id, value)} />}
          </>;
          return {
            row, index, finding, decision, error, categories: available, classification: classificationChoice, details, detailsLabel: ocrReviewLabel(row),
            canUse: (id) => canRecognize(row.id, id, findings, decisions),
            onDecision: (value) => chooseDuplicate(row.id, value),
            onEdit: (change) => update(row.id, change),
            onCheck: (verified) => {
              if (verified) setClassificationChoices((current) => new Map(current).set(row.id, classificationChoice));
              verify(row.id, verified);
            },
            onClassify: (value) => chooseClassification(row.id, value),
          };
        })} />
        <details className="my-1 text-xs">
          <summary className="cursor-pointer">Autres actions</summary>
          <div className="mt-1 flex flex-wrap gap-2">
            <button type="button" className={button} onClick={() => { setRows((list) => [...list, {
              id: "manual-" + ++sequence.current, date: "", valueDate: "", label: "", journalLabel: "",
              amount: "", direction: "debit", excluded: false, verified: false,
            }]); setDirty(true); }}>Ajouter une ligne lue sur le PDF</button>
            <button type="button" className={button} disabled={!dirty} onClick={() => {
              if (canDiscard()) { setRows(rowsFrom(statement, propose)); setDecisions(new Map()); setClassificationChoices(new Map()); setDirty(false); }
            }}>Réinitialiser les corrections</button>
          </div>
          {alternative && <details className="mt-1"><summary>Consulter l’autre lecture OCR</summary>
            <ul>{alternative.operations.map((op) => <li key={op.id} className="break-words">
              {date(op.date)} · {op.label} · {money(op.cents)}{" "}
              <button type="button" className="text-blue-700 underline" onClick={() => { select(op.origin); setShowPdf(true); }}>Voir sur le PDF</button>
            </li>)}</ul>
          </details>}
        </details>
      </BankImportConfirmation>
    </>}
    {statement && file && !importAction && <>
      <Summary statement={statement} account={account} rows={rows} accepted={accepted} accept={(value) => { setAccepted(value); setDirty(true); }} />
      {comparisonAction && <DuplicateSelectionSummary writable={Boolean(importAction)} selection={selection} statementCount={statement.operations.length}
        retainedCount={rows.filter((row) => !row.excluded).length} manualCount={rows.length - statement.operations.length} ready={Boolean(context)} inProgress={Boolean(progress)} error={comparisonError} />}
      <div className="mt-4 grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <PdfPreview file={file} page={page} pages={statement.pages.length} changePage={(next) => { setPage(next); setSource(null); }} source={source} />
        <section aria-label="Opérations extraites" className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center gap-2"><h3 className="mr-auto font-bold">Opérations</h3>
            <button type="button" className={button} onClick={() => {
              setRows((list) => [...list, { id: "manual-" + ++sequence.current, date: "", valueDate: "", label: "", journalLabel: "",
                amount: "", direction: "debit", excluded: false, verified: false }]); setDirty(true); setAccepted(false);
            }}>Ajouter une opération</button>
            <button type="button" className={button} disabled={!dirty} onClick={() => {
              if (canDiscard()) { setRows(rowsFrom(statement, propose)); setDecisions(new Map()); setClassificationChoices(new Map()); setAccepted(false); setDirty(false); }
            }}>Réinitialiser les corrections</button>
          </div>
          {alternative && <details className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm"><summary>Consulter l’autre lecture OCR</summary>
            <ol className="mt-2 space-y-2">{alternative.operations.map((op) => <li key={op.id} className="break-words">
              {date(op.date)} · {date(op.valueDate)} · {op.label} · {op.direction === "debit" ? "Débit" : "Crédit"} {money(op.cents)}
              <button type="button" className={button} onClick={() => select(op.origin)}>Voir la source · page {op.origin.page}</button>
            </li>)}</ol>
          </details>}
          {rows.map((row, i) => {
            const finding = findings.get(row.id);
            const decision = decisions.get(row.id);
            const creditorIcs = creditorFromLabelKey(reusableLabelKey(row));
            const creditorName = creditorIcs ? normalizeCreditorName(row.suggestion?.counterparty) : undefined;
            const eligible = !row.excluded && (finding?.state === "new" || finding?.state === "potential" && decision?.kind !== "existing");
            return <div key={row.id} className="space-y-2">
              <OperationEditor row={row} position={i + 1} statement={statement} select={select}
                update={(change) => update(row.id, change)} verify={(value) => verify(row.id, value)}
            memorize={() => memorize(row)} applySimilar={() => applySimilar(row)} similarCount={similarLabelRows(rows, row).length}
            durable={durable} busy={busy} showClassificationHint={!classification}
            missingCreditorName={Boolean(durable && creditorName && preferences.some((entry) => entry.key === reusableLabelKey(row) && !entry.creditorName))}
            isRemembered={preferences.some((entry) => entry.dossierId === dossierId && entry.key === reusableLabelKey(row)
              && entry.label.replace(/\s+/gu, " ").trim() === row.journalLabel.replace(/\s+/gu, " ").trim())} />
              {finding && (!row.excluded || finding.state === "blocked") && <DuplicateComparisonPanel row={comparisonRows[i]} finding={finding} decision={decisions.get(row.id)}
                excluded={row.excluded} recognizable={(id) => canRecognize(row.id, id, findings, decisions)}
                associatedPosition={(id) => {
                  const other = associatedRow(row.id, id, findings, decisions);
                  return other === undefined ? undefined : rowPositions.get(other);
                }}
                decide={(decision) => {
                  setDecisions((current) => {
                    const next = new Map(current);
                    if (!decision) next.delete(row.id);
                    else if (decision.kind === "omit") {
                      if (finding.state === "new") next.set(row.id, decision);
                    } else if (decision.kind === "distinct") {
                      if (finding.state === "potential" && (!decision.omit || canOmitFromImport(finding, current.get(row.id))))
                        next.set(row.id, decision);
                    } else if (canRecognize(row.id, decision.operationId, findings, current)) next.set(row.id, decision);
                    return next;
                  });
                  setDirty(true);
                }} />}
              {classification && eligible && <BankClassificationPanel key={JSON.stringify([row.date, row.valueDate, row.amount, row.direction, row.label])}
                dossierId={dossierId} creditorIcs={creditorIcs} creditorName={creditorName} direction={row.direction}
                categories={classification.categories} entries={classification.entries} history={classification.history}
                busy={classification.busy} editable={classification.editable} save={classification.send} changed={() => setDirty(true)}
                choose={(value) => setClassificationChoices((current) => {
                  const next = new Map(current); if (value) next.set(row.id, value); else next.delete(row.id); return next;
                })}
                include={finding.state === "new" || decision?.kind === "distinct"} />}
            </div>;
          })}
        </section>
      </div>
    </>}
    </fieldset>
  </dialog>;
}

type EntryProps = {
  importAction?: ImportAction;
  documentEndpoint?: string;
  classificationAction?: ClassificationAction; classificationCategories?: Category[]; classificationHistory?: AttestedClassification[];
  account: AccountForReview; dossierId: string; history?: LabelHistory[];
  preferenceAction?: BankPreferenceAction; canEditPreferences?: boolean; allowPreview?: boolean; comparisonAction?: ComparisonAction;
};

export function BankImportEntry(props: EntryProps) {
  return <BankImportSession key={props.dossierId} {...props} />;
}

function BankImportSession({ account, dossierId, history = noHistory, preferenceAction, canEditPreferences = true, allowPreview = true, comparisonAction, importAction, documentEndpoint, classificationAction, classificationCategories = noCategories, classificationHistory = noClassifications }: EntryProps) {
  const classifications = useBankClassificationPreferences(classificationAction, canEditPreferences);
  const [panel, setPanel] = useState<"preview" | "preferences" | null>(null);
  const [temporary, setTemporary] = useState<readonly LabelPreference[]>([]);
  const [stored, setStored] = useState<StoredBankLabelPreference[] | null>(null);
  const latestStored = useRef<StoredBankLabelPreference[] | null>(null);
  const pendingList = useRef<Promise<boolean> | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [notice, setNotice] = useState("");
  const requestInFlight = useRef(false);
  const reviewedFiles = useRef(new Map<string, Period>());
  const projectLabels = (entries: StoredBankLabelPreference[] | null) => (entries ?? []).map((entry) => ({
    dossierId, key: creditorLabelKey(entry.creditorIcs), label: entry.label, creditorName: entry.creditorName,
  }));
  const preferences = preferenceAction ? projectLabels(stored) : temporary;

  function updateStored(entries: StoredBankLabelPreference[] | null) {
    latestStored.current = entries;
    setStored(entries);
  }

  function refreshLabels() {
    if (!preferenceAction || pendingList.current) return;
    const request = send({ kind: "list" });
    pendingList.current = request;
    void request.then(() => { pendingList.current = null; });
  }

  async function getPreferencesForAnalysis() {
    if (!preferenceAction) return temporary;
    await pendingList.current;
    return projectLabels(latestStored.current);
  }

  async function send(request: PreferenceRequest) {
    if (!preferenceAction || requestInFlight.current) return false;
    requestInFlight.current = true;
    setBusy(true);
    setMessage("");
    setNotice("");
    try {
      const result = await preferenceAction(request);
      if (!result.ok) {
        setMessage(result.message);
        return false;
      }
      if (request.kind === "list") updateStored(result.preferences ?? []);
      if (request.kind === "delete") {
        updateStored(latestStored.current?.filter((entry) => entry.id !== request.id) ?? null);
        setNotice("Préférence supprimée.");
      }
      if (result.saved) {
        const saved = result.saved;
        updateStored([...(latestStored.current ?? []).filter((entry) => entry.id !== saved.id), saved]);
        setNotice("Préférence enregistrée.");
      }
      return true;
    } catch {
      setMessage("Impossible de confirmer la requête. Actualisez les préférences avant de réessayer.");
      return false;
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  function open(next: "preview" | "preferences") {
    setPanel(next);
    refreshLabels();
    if (classificationAction) classifications.refresh();
  }

  function remember(key: string, value: string, creditorName?: string) {
    if (!preferenceAction) {
      setTemporary((current) => rememberLabel(current, dossierId, key, value));
      return;
    }
    const creditorIcs = creditorFromLabelKey(key);
    if (!creditorIcs || !stored || !canEditPreferences) return;
    const label = value.replace(/\s+/gu, " ").trim();
    const previous = stored.find((entry) => entry.creditorIcs === creditorIcs);
    if (previous?.label === label && (previous.creditorName || !creditorName)) return;
    if (previous && !window.confirm(previous.label === label
      ? "Ajouter le nom du créancier à ce libellé mémorisé ?" : "Remplacer le libellé déjà mémorisé pour ce créancier ?")) return;
    void send(previous ? { kind: "update", id: previous.id, revision: previous.revision, label, creditorName }
      : { kind: "create", creditorIcs, label, creditorName });
  }

  return <div className="mt-3 flex flex-wrap gap-2">
    {allowPreview && <button type="button" className={button} onClick={() => open("preview")}>Importer un relevé PDF</button>}
    {(preferenceAction || classificationAction) && <button type="button" className={button} onClick={() => open("preferences")}>
      {classificationAction ? "Préférences d’import bancaire" : "Préférences de libellés bancaires"}
    </button>}
    {panel === "preview" && <BankImportPreview account={account} dossierId={dossierId} history={history} preferences={preferences} getPreferencesForAnalysis={getPreferencesForAnalysis}
      comparisonAction={comparisonAction} reviewedFiles={reviewedFiles} importAction={importAction} documentEndpoint={documentEndpoint}
      classification={classificationAction ? { ...classifications, categories: classificationCategories, history: classificationHistory } : undefined}
      onRemember={remember} durable={Boolean(preferenceAction)} busy={busy} errorMessage={message} retry={refreshLabels}
      onClose={() => setPanel(null)} />}
    {panel === "preferences" && <BankLabelPreferencesDialog entries={stored} editable={canEditPreferences} busy={busy} error={message}
      notice={notice} close={() => setPanel(null)} refresh={refreshLabels} mutate={send}
      classifications={classificationAction && <>
        {classifications.error && <p role="alert" className="text-red-800">{classifications.error}</p>}
        {classifications.notice && <p role="status">{classifications.notice}</p>}
        <BankClassificationPreferences entries={classifications.entries} categories={classificationCategories}
          editable={canEditPreferences} busy={classifications.busy} save={classifications.send} refresh={classifications.refresh} />
      </>} />}
  </div>;
}
