import type { Category } from "@/types/database";
import type { ClassificationChoice } from "./bank-classification";
import type { ComparisonContext, Decision, Finding } from "./duplicate-comparison";
import type { AccountForReview, ReviewRow } from "./preview-model";
import type { Evidence, Operation, ParsedStatement } from "./types";
import { amountInCents, compareAccount, reviewTotals, reusableLabelKey, rowErrors } from "./preview-model";
import { creditorFromLabelKey } from "./bank-label-preference";
import { proposeBankClassification, selectableBankCategories, validBankClassification, type AttestedClassification, type ClassificationPreference } from "./bank-classification";

export type SourceFields = [string | null, string | null, number, "debit" | "credit", string, string | null];
export type ImportedOccurrence = { key: string; source: SourceFields; transactionId: string; cancelled: boolean };
export type BankImportLine = {
  key: string; source: SourceFields; position: number; mode: "removed" | "omit" | "existing" | "known" | "import";
  verified: boolean; cents: number | null; date: string | null; valueDate: string | null; direction: "debit" | "credit";
  label: string; category: string | null; precision: string | null;
  existing: string | null; distinct: boolean; candidates: string[];
};
export type BankImportPayload = {
  requestId: string; confirmed: true; sha256: string; accountType: "current" | "livret_a"; accountReference: string;
  start: string; end: string; opening: number | null; closing: number | null; reviewMode?: "selection"; debit: number | null; credit: number | null;
  checkpoints: { before: number; balance: number }[]; rows: BankImportLine[];
};
export type BankImportResult = { count: number; credit: number; debit: number; replayed: boolean };
export type ImportAction = (payload: BankImportPayload) => Promise<
  { ok: true; result: BankImportResult } | { ok: false; message: string }
>;

const coordinate = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 100000);
const sourcePosition = (origin: Evidence) => origin.page * 1000000 + coordinate(origin.top) * 2 + 1;

export function importSource(operation: Operation, creditor: string | null) {
  const { origin } = operation;
  const source: SourceFields = [operation.date, operation.valueDate, operation.cents, operation.direction, operation.label, creditor];
  return { key: "p:" + origin.page + ":" + coordinate(origin.top) + ":" + coordinate(origin.left), source, position: sourcePosition(origin) };
}

function reviewSources(rows: ReviewRow[]) {
  const sources = new Map(rows.flatMap((row) => row.source
    ? [[row.id, importSource(row.source, creditorFromLabelKey(row.suggestion?.key ?? null))] as const] : []));
  const manualAt = new Map<number, number>();
  for (const row of rows) {
    if (row.source || row.excluded) continue;
    const before = row.before ? sources.get(row.before) : undefined;
    const position = before ? before.position - 1 : 31000000;
    const slot = manualAt.get(position) ?? 0;
    manualAt.set(position, slot + 1);
    sources.set(row.id, {
      key: "m:" + position + ":" + slot + ":0",
      position,
      source: [row.date, row.valueDate || null, amountInCents(row.amount) ?? 0, row.direction, row.label, null],
    });
  }
  return sources;
}

export function classifyImportedOccurrences(rows: ReviewRow[], findings: Map<string, Finding>, context: ComparisonContext, selectionOnly = false) {
  const prior = new Map((context.importedOccurrences ?? []).map((entry) => [entry.key, entry]));
  const sources = reviewSources(rows);
  for (const row of rows) {
    const source = sources.get(row.id);
    if (!source) continue;
    const known = prior.get(source.key);
    if (!known) continue;
    if (JSON.stringify(known.source) !== JSON.stringify(source.source)) {
      findings.set(row.id, { state: "blocked", reason: "La lecture d’une occurrence déjà traitée a changé.", candidates: [] });
    } else if (selectionOnly || findings.get(row.id)?.state !== "blocked") {
      findings.set(row.id, { state: "certain", certainId: known.transactionId, previouslyImported: true, candidates: [],
        reason: known.cancelled ? "Occurrence déjà traitée puis annulée. Elle ne sera pas créée de nouveau." : "Occurrence déjà traitée pour ce PDF." });
    }
  }
  return findings;
}

export function prepareBankImport({ statement, account, rows, accepted, sha256, findings, decisions, choices, categories, dossierId,
  preferences, history, context }: {
  statement: ParsedStatement; account: AccountForReview; rows: ReviewRow[]; accepted: boolean; sha256: string | undefined;
  findings: Map<string, Finding>; decisions: Map<string, Decision>; choices: Map<string, ClassificationChoice>; categories: Category[];
  dossierId: string; preferences: ClassificationPreference[]; history: AttestedClassification[]; context: ComparisonContext | null;
}, documentOnly = false, selectionOnly = false) {
  const refused = (reason: string) => ({ reason, payload: null, unclassified: 0 });
  if (selectionOnly && statement.issues.some(({ code }) => code === "ACCOUNT_MISMATCH" || code === "PERIOD_MISMATCH"))
    return refused("Les informations de compte ou de période se contredisent dans le relevé.");
  if (!statement.accountIdentifier || !statement.accountType)
    return refused("Le compte bancaire n’a pas pu être identifié dans le PDF.");
  if (!statement.period) return refused("La période du relevé n’a pas pu être identifiée.");
  const accountMatch = compareAccount(statement, account);
  if (accountMatch.mismatch || !accountMatch.exact)
    return refused("La référence bancaire lue ne concorde pas exactement avec celle du compte sélectionné.");
  if (!sha256) return refused("L’empreinte du PDF est indisponible. Relancez l’analyse.");
  if (!context) return refused("La comparaison avec le journal n’a pas pu être terminée.");
  if (!selectionOnly && (!statement.opening || !statement.closing))
    return refused("Confirmez un relevé avec deux soldes lisibles.");
  const priorKeys = new Set((context.importedOccurrences ?? []).map((entry) => entry.key));
  const sources = reviewSources(rows);
  const sourceKeys = new Set([...sources.values()].map(({ key }) => key));
  const allPreviouslyImported = rows.length > 0 && rows.length === sourceKeys.size && sourceKeys.size === priorKeys.size
    && [...sourceKeys].every((key) => priorKeys.has(key))
    && rows.every((row) => {
      const finding = findings.get(row.id);
      const decision = decisions.get(row.id);
      return !row.excluded && finding?.state === "certain" && finding.previouslyImported
        && decision?.kind !== "omit" && !(decision?.kind === "distinct" && decision.omit);
    });
  // A fully processed statement has no rows to confirm again. Its bank checks still apply.
  const reviewRows = allPreviouslyImported ? rows.map((row) => ({ ...row, verified: true })) : rows;
  if (!selectionOnly && !reviewTotals(statement, reviewRows, account, accepted).ready)
    return refused("Terminez la vérification des lignes et des contrôles bancaires.");
  if (allPreviouslyImported && !documentOnly)
    return refused("Toutes les opérations de ce relevé ont déjà été traitées. Aucune opération à importer.");
  const lines: BankImportLine[] = [];
  let unclassified = 0;
  for (const row of rows) {
    const finding = findings.get(row.id);
    if (!finding || !selectionOnly && finding.state === "blocked") return refused("Une opération est bloquée ou la comparaison manque.");
    const decision = decisions.get(row.id);
    const inputCents = amountInCents(row.amount);
    const anchor = sources.get(row.id);
    if (!anchor) continue;
    const { key, source, position } = anchor;
    if (!selectionOnly && finding.state === "potential" && !row.excluded && (!decision || decision.kind === "omit"))
      return refused("Résolvez tous les doublons potentiels avant l’import.");
    if (selectionOnly && priorKeys.has(key) && !finding.previouslyImported)
      return refused("La lecture d’une occurrence déjà traitée a changé. Relancez l’analyse.");
    const mode = priorKeys.has(key) ? "known" : row.excluded ? "removed" : decision?.kind === "existing" ? "existing"
      : selectionOnly && !row.verified || decision?.kind === "omit" || decision?.kind === "distinct" && decision.omit ? "omit" : "import";
    if (selectionOnly && (mode === "import" || mode === "existing") && (finding.state === "blocked" || finding.state === "certain"
      || finding.state === "potential" && decision?.kind !== "distinct" && decision?.kind !== "existing"
      || !row.verified && mode === "import"
      || rowErrors({ ...row, label: row.label || row.journalLabel }, statement.period).length > 0))
      return refused("Une ligne sélectionnée doit être corrigée ou son doublon vérifié.");
    const ignored = selectionOnly && (mode === "omit" || mode === "removed" || mode === "known");
    const available = selectableBankCategories(categories, row.direction);
    const choice = choices.get(row.id) ?? proposeBankClassification(dossierId, creditorFromLabelKey(reusableLabelKey(row)),
      available, preferences, history).proposal;
    if (mode === "import") {
      if (!row.journalLabel.trim()) return refused("Renseignez le libellé de gestion de chaque opération à importer.");
      if (choice?.categoryId && !validBankClassification(choice, available)) return refused("Complétez la précision ou corrigez la rubrique.");
      if (!choice?.categoryId) unclassified++;
    }
    lines.push({
      key, position, source, mode, verified: selectionOnly ? !ignored : row.verified || allPreviouslyImported,
      cents: ignored ? null : inputCents, date: ignored ? null : row.date || null, valueDate: ignored ? null : row.valueDate || null,
      direction: row.direction, label: ignored ? "" : row.journalLabel.trim(), category: ignored ? null : choice?.categoryId || null,
      precision: ignored ? null : choice?.precision.trim() || null, distinct: !ignored && decision?.kind === "distinct",
      existing: !ignored && decision?.kind === "existing" ? decision.operationId : null,
      candidates: ignored ? [] : finding.candidates.map((candidate) => candidate.id).sort(),
    });
  }
  const keys = new Set(lines.map((line) => line.key));
  if (keys.size !== lines.length || [...priorKeys].some((key) => !keys.has(key)))
    return refused("Les occurrences diffèrent de la lecture précédente et doivent être vérifiées.");
  if (documentOnly) {
    if (!lines.some((line) => line.mode === "known") || lines.some((line) => line.mode !== "known" && line.mode !== "removed"))
      return refused("Le PDF seul exige que toutes les opérations de ce relevé soient déjà traitées.");
  } else if (!lines.some((line) => line.mode === "import")) return refused("Aucune opération nouvelle n’est sélectionnée.");
  return {
    reason: null, unclassified,
    payload: {
      sha256, accountType: statement.accountType, accountReference: statement.accountIdentifier,
      start: statement.period.start, end: statement.period.end, opening: statement.opening?.cents ?? null, closing: statement.closing?.cents ?? null,
      ...(selectionOnly ? { reviewMode: "selection" as const } : {}),
      debit: statement.totals.printedDebit, credit: statement.totals.printedCredit,
      checkpoints: statement.intermediate.map((item) => ({ before: sourcePosition(item.origin), balance: item.cents }))
        .sort((a, b) => a.before - b.before),
      rows: lines.sort((a, b) => a.position - b.position || a.key.localeCompare(b.key)),
    } satisfies Omit<BankImportPayload, "requestId" | "confirmed">,
  };
}
