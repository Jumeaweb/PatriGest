import type { ImportedOccurrence } from "./atomic-bank-import";

export type ComparisonOperation = {
  id: string;
  date: string;
  valueDate?: string;
  cents: number;
  direction: "debit" | "credit";
  label: string;
  bankLabel?: string;
  counterparty?: string;
  // Only a bank-verified individual operation identifier. An ICS or a generic REF never qualifies.
  identity?: { namespace: string; value: string };
};

export type HistoricalOperation = ComparisonOperation & { cancelled: boolean; transfer?: boolean; capital?: boolean };
export type Period = { start: string; end: string };
export type Protection = {
  accountInactive: boolean;
  earliest: string;
  closingDate: string | null;
  reconciledThrough: string | null;
  closed: Period[];
  definitive: Period[];
};

export type ComparisonContext = {
  operations: HistoricalOperation[];
  protection: Protection;
  overlappingStatements: { start: string | null; end: string }[];
  knownFile: boolean;
  importedOccurrences?: ImportedOccurrence[];
};

export type ComparisonAction = (request: (Period & { sha256?: string }) | { fileOnly: true; sha256: string }) => Promise<
  { ok: true; context: ComparisonContext } | { ok: true; knownFile: boolean } | { ok: false; message: string }
>;
export type Decision =
  | { kind: "distinct"; omit?: boolean }
  | { kind: "existing"; operationId: string }
  | { kind: "omit" };
export type Finding = {
  state: "new" | "certain" | "potential" | "blocked";
  reason: string;
  candidates: HistoricalOperation[];
  certainId?: string;
  previouslyImported?: boolean;
};

function compatible(left: ComparisonOperation, right: ComparisonOperation) {
  return left.date === right.date && left.direction === right.direction && left.cents === right.cents;
}

function identity(operation: ComparisonOperation) {
  return operation.identity && JSON.stringify([operation.identity.namespace, operation.identity.value]);
}

function inPeriod(date: string, period: Period) {
  return date >= period.start && date <= period.end;
}

export function periodsOverlap(first: Period, second: Period) {
  return first.start <= second.end && second.start <= first.end;
}

export function protectionReason(date: string, period: Period, protection: Protection) {
  if (!date || !inPeriod(date, period)) return "Date d’opération manquante ou hors de la période analysée.";
  if (protection.accountInactive) return "Le dossier est archivé ou le compte est clôturé.";
  if (date < protection.earliest || protection.closingDate && date > protection.closingDate)
    return "La date est hors de la période d’activité du compte.";
  if (protection.closed.some((p) => inPeriod(date, p))) return "Cette date appartient à un exercice clôturé.";
  if (protection.definitive.some((p) => inPeriod(date, p))) return "Cette date appartient à un compte de gestion définitif.";
  if (protection.reconciledThrough && date <= protection.reconciledThrough)
    return "Cette date est couverte par un rapprochement validé. Une revue de son impact est nécessaire.";
  return null;
}

function countByIdentity(rows: ComparisonOperation[]) {
  const count = new Map<string, number>();
  for (const row of rows) {
    const key = identity(row);
    if (key) count.set(key, (count.get(key) ?? 0) + 1);
  }
  return count;
}

function financialKey(operation: ComparisonOperation) {
  return JSON.stringify([operation.date, operation.direction, operation.cents]);
}

function indexHistory(operations: HistoricalOperation[], getKey: (operation: HistoricalOperation) => string | undefined) {
  const index = new Map<string, HistoricalOperation[]>();
  for (const operation of operations) {
    const key = getKey(operation);
    if (!key) continue;
    const group = index.get(key);
    if (group) group.push(operation);
    else index.set(key, [operation]);
  }
  return index;
}

export function compareOperations(rows: ComparisonOperation[], period: Period, context: ComparisonContext): Map<string, Finding> {
  const importedOccurrences = countByIdentity(rows);
  const byIdentity = indexHistory(context.operations, identity);
  const byFinancialFields = indexHistory(context.operations, financialKey);
  const findings = new Map<string, Finding>();
  for (const row of rows) {
    const key = identity(row);
    const sameIdentity = (key && byIdentity.get(key)) || [];
    const amountMatches = (byFinancialFields.get(financialKey(row)) ?? []).filter((operation) => {
      // Only distinct, attestable identities in the same namespace can disprove a candidate.
      return !row.identity || !operation.identity || row.identity.namespace !== operation.identity.namespace
        || row.identity.value === operation.identity.value;
    });
    const candidates = [...new Map([...sameIdentity, ...amountMatches].map((operation) => [operation.id, operation])).values()];
    const blocked = protectionReason(row.date, period, context.protection);
    if (blocked || !Number.isSafeInteger(row.cents) || row.cents <= 0) {
      findings.set(row.id, { state: "blocked", reason: blocked ?? "Le montant de l’opération doit être corrigé.", candidates });
    } else if (sameIdentity.some((operation) => !compatible(row, operation) || operation.cancelled)) {
      findings.set(row.id, { state: "blocked", reason: "L’identifiant bancaire attesté correspond à une opération annulée ou à des données financières différentes.", candidates });
    } else if (key && importedOccurrences.get(key) === 1 && sameIdentity.length === 1) {
      findings.set(row.id, { state: "certain", reason: "Identifiant individuel attesté, date, sens et montant concordants.", candidates, certainId: sameIdentity[0].id });
    } else if (candidates.length) {
      findings.set(row.id, { state: "potential", reason: "Date d’opération, sens et montant concordants. Vérifiez chaque occurrence.", candidates });
    } else {
      findings.set(row.id, { state: "new", reason: "Aucune correspondance détectée dans le périmètre analysé.", candidates });
    }
  }
  return findings;
}

export function associatedRow(rowId: string, operationId: string, findings: ReadonlyMap<string, Finding>, decisions: ReadonlyMap<string, Decision>) {
  for (const [id, other] of findings) {
    if (id !== rowId && other.certainId === operationId) return id;
  }
  for (const [id, decision] of decisions) {
    if (id !== rowId && decision.kind === "existing" && decision.operationId === operationId) return id;
  }
}

export function canRecognize(rowId: string, operationId: string, findings: ReadonlyMap<string, Finding>, decisions: ReadonlyMap<string, Decision>) {
  const finding = findings.get(rowId);
  return finding?.state === "potential" && finding.candidates.some((candidate) => candidate.id === operationId && !candidate.cancelled)
    && associatedRow(rowId, operationId, findings, decisions) === undefined;
}

export function canOmitFromImport(finding: Finding, decision: Decision | undefined) {
  return finding.state === "new" || finding.state === "potential" && decision?.kind === "distinct";
}

export function isOmittedFromImport(finding: Finding, decision: Decision | undefined) {
  return canOmitFromImport(finding, decision) && (decision?.kind === "omit" || decision?.kind === "distinct" && decision.omit === true);
}

export function selectionSummary(rows: { id: string; excluded: boolean; manual?: boolean; cents: number; direction: "debit" | "credit" }[],
  findings: ReadonlyMap<string, Finding>, decisions: ReadonlyMap<string, Decision>) {
  const result = { count: 0, debit: 0, credit: 0, pending: 0, blocked: 0, alreadyRecorded: 0, notImported: 0, extractionRemoved: 0, manualRemoved: 0 };
  for (const row of rows) {
    const finding = findings.get(row.id);
    // Source exclusions remain independent from the comparison. A lock always prevails.
    if (finding?.state === "blocked") { result.blocked++; continue; }
    if (row.excluded) { result[row.manual ? "manualRemoved" : "extractionRemoved"]++; continue; }
    if (!finding) { result.pending++; continue; }
    const decision = decisions.get(row.id);
    if (finding.state === "certain"
      || decision?.kind === "existing" && canRecognize(row.id, decision.operationId, findings, decisions)) {
      result.alreadyRecorded++;
      continue;
    }
    if (finding.state === "potential" && decision?.kind !== "distinct") { result.pending++; continue; }
    if (isOmittedFromImport(finding, decision)) {
      result.notImported++;
      continue;
    }
    result.count++;
    result[row.direction] += row.cents;
  }
  return result;
}

export async function bankPdfFingerprint(file: Pick<Blob, "arrayBuffer">, seen: Set<string>) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const repeated = seen.has(sha256);
  seen.add(sha256);
  return { sha256, repeated };
}
