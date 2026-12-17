import type { OcrResolution, Operation, ParsedStatement } from "./types";
import type { LabelSuggestion } from "./label-suggestions";

export type AccountForReview = { name: string; bank: string; type: "checking" | "livret_a"; reference: string | null };
export type ReviewRow = {
  id: string;
  source?: Operation;
  suggestion?: LabelSuggestion;
  date: string;
  valueDate: string;
  label: string;
  journalLabel: string;
  amount: string;
  direction: Operation["direction"];
  before?: string;
  excluded: boolean;
  verified: boolean;
  resolvedOcr?: OcrResolution[];
};

export function rowsFrom(statement: ParsedStatement, propose?: (source: Operation) => LabelSuggestion): ReviewRow[] {
  return statement.operations.map((source) => {
    const suggestion = propose?.(source);
    return {
      id: source.id, source, date: source.date ?? "", valueDate: source.valueDate ?? "",
      label: source.label, journalLabel: suggestion?.label ?? source.simplifiedLabel ?? "", suggestion,
      amount: formatAmount(source.cents), direction: source.direction, excluded: false, verified: false,
    };
  });
}

export function formatAmount(cents: number) {
  return (cents / 100).toFixed(2).replace(".", ",");
}

export function amountInCents(value: string) {
  const match = /^(\d{1,12})(?:[,.](\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

export function pendingOcr(row: ReviewRow): OcrResolution[] {
  const review = row.source?.ocr;
  if (!review) return [];
  const required: OcrResolution[] = review.kind !== "matched" ? ["presence"]
    : review.fields.filter((field) => field === "date" || field === "cents" || field === "direction");
  return required.filter((field) => !row.resolvedOcr?.includes(field));
}

export function editRow(row: ReviewRow, change: Partial<Omit<ReviewRow, "id" | "source" | "verified">>): ReviewRow {
  const resolved = new Set(change.resolvedOcr ?? row.resolvedOcr);
  const fields = pendingOcr(row);
  if (fields.includes("date") && change.date !== undefined && change.date !== row.date) resolved.add("date");
  if (fields.includes("cents") && change.amount !== undefined && amountInCents(change.amount) !== amountInCents(row.amount)) resolved.add("cents");
  if (fields.includes("direction") && change.direction !== undefined && change.direction !== row.direction) resolved.add("direction");
  return { ...row, ...change, ...(row.source?.ocr && { resolvedOcr: [...resolved] }), verified: false };
}

export function isCorrected(row: ReviewRow) {
  const s = row.source;
  return !s || row.date !== (s.date ?? "") || row.valueDate !== (s.valueDate ?? "")
    || row.label !== s.label
    || amountInCents(row.amount) !== s.cents || row.direction !== s.direction;
}

export function reusableLabelKey(row: ReviewRow) {
  return !row.excluded && row.source?.direction === row.direction && row.source.label === row.label
    ? row.suggestion?.key ?? null : null;
}

export function similarLabelRows(rows: ReviewRow[], selected: ReviewRow) {
  const key = reusableLabelKey(selected);
  return key ? rows.filter((row) => row.id !== selected.id && reusableLabelKey(row) === key
    && row.journalLabel === row.suggestion?.label && row.journalLabel !== selected.journalLabel) : [];
}

const normalizeReference = (value: string | null) => value?.replace(/[^a-z0-9]/gi, "").toUpperCase() ?? "";
export function maskedReference(value: string | null) {
  const normalized = normalizeReference(value);
  return normalized.length >= 5 ? "•••• " + normalized.slice(-4) : normalized ? "••••" : "Non identifié";
}

export function compareAccount(statement: ParsedStatement, account: AccountForReview) {
  const declared = account.bank.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const knownSg = /\b(?:sg|smc|societe generale|societe marseillaise de credit)\b/.test(declared);
  const a = normalizeReference(account.reference);
  const b = normalizeReference(statement.accountIdentifier);
  const canonical = (ref: string) => /^FR\d{2}[A-Z0-9]{23}$/.test(ref) ? ref.slice(4) : ref;
  const full = (ref: string) => /^[0-9]{10}[A-Z0-9]{11}[0-9]{2}$/.test(canonical(ref));
  const exact = Boolean(a && b && (a === b || full(a) && full(b) && canonical(a) === canonical(b)));
  return {
    mismatch: Boolean(statement.accountType && statement.accountType !== (account.type === "checking" ? "current" : "livret_a"))
      || full(a) && full(b) && !exact,
    uncertain: !knownSg || !statement.accountType || !exact,
    exact,
  };
}

export function bankImportIdentityError(statement: ParsedStatement, account: AccountForReview, checkMetadata = true) {
  if (checkMetadata && statement.issues.some(({ code }) => code === "ACCOUNT_MISMATCH" || code === "PERIOD_MISMATCH"))
    return "Les informations de compte ou de période se contredisent dans le relevé.";
  if (!statement.accountIdentifier || !statement.accountType)
    return "Le compte bancaire n’a pas pu être identifié dans le PDF.";
  if (!statement.period) return "La période du relevé n’a pas pu être identifiée.";
  if (!normalizeReference(account.reference))
    return "Aucune référence bancaire n’est enregistrée pour le compte sélectionné.";
  const match = compareAccount(statement, account);
  if (match.mismatch || !match.exact)
    return "La référence bancaire lue ne concorde pas exactement avec celle du compte sélectionné.";
  return null;
}

function validDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const value = new Date(date);
  return Number.isFinite(value.getTime()) && value.toISOString().slice(0, 10) === date;
}

export function rowErrors(row: ReviewRow, period: ParsedStatement["period"]) {
  const errors = [];
  if (!validDate(row.date)) errors.push("Date d’opération manquante ou invalide.");
  else if (period && (row.date < period.start || row.date > period.end)) errors.push("Date d’opération hors de la période du relevé.");
  if (row.valueDate && !validDate(row.valueDate)) errors.push("Date de valeur invalide.");
  if (!row.label.trim()) errors.push("Libellé bancaire manquant.");
  if (row.suggestion && !row.journalLabel.trim()) errors.push("Libellé de gestion manquant.");
  if (!(Number(amountInCents(row.amount)) > 0)) errors.push("Montant en euros invalide ou nul.");
  if (!row.excluded && pendingOcr(row).length) errors.push("Vérifiez les écarts OCR dans Détails.");
  return errors;
}

const replaced = new Set(["OPERATION_DATE_UNCERTAIN", "OPERATION_OUTSIDE_PERIOD", "DEBIT_TOTAL_MISMATCH",
  "CREDIT_TOTAL_MISMATCH", "CLOSING_BALANCE_MISMATCH", "INTERMEDIATE_BALANCE_MISMATCH", "UNSAFE_TOTAL"]);

export function reviewTotals(statement: ParsedStatement, rows: ReviewRow[], account: AccountForReview, acceptedWarnings: boolean) {
  const retained = rows.filter((row) => !row.excluded);
  let debit = 0;
  let credit = 0;
  let invalidAmount = false;
  for (const row of retained) {
    const value = amountInCents(row.amount);
    if (value === null || value <= 0) invalidAmount = true;
    else if (row.direction === "debit") debit += value;
    else credit += value;
  }
  invalidAmount ||= !Number.isSafeInteger(debit) || !Number.isSafeInteger(credit);
  const closing = invalidAmount || !statement.opening ? null : statement.opening.cents + credit - debit;
  const difference = (value: number | null, expected: number | null) => value === null || expected === null ? null : value - expected;
  const debitGap = difference(invalidAmount ? null : debit, statement.totals.printedDebit);
  const creditGap = difference(invalidAmount ? null : credit, statement.totals.printedCredit);
  const closingGap = difference(closing, statement.closing?.cents ?? null);
  const positions = new Map(statement.operations.map((op) => [op.id, op.origin]));
  const intermediate = statement.intermediate.map((balance) => {
    let computed = statement.opening?.cents ?? null;
    if (invalidAmount || retained.some((row) => !row.source && row.before !== "end" && !positions.has(row.before ?? ""))) computed = null;
    if (computed !== null) {
      for (const row of retained) {
        const position = row.source?.origin ?? positions.get(row.before ?? "");
        if (position && (position.page < balance.origin.page || position.page === balance.origin.page && position.top < balance.origin.top)) {
          computed += (amountInCents(row.amount) ?? 0) * (row.direction === "credit" ? 1 : -1);
        }
      }
    }
    return { balance, computed, gap: difference(computed, balance.cents) };
  });
  const accountCheck = compareAccount(statement, account);
  const structural = statement.issues.filter(({ code }) => !replaced.has(code));
  const blocking = accountCheck.mismatch || invalidAmount || closingGap === null
    || [debitGap, creditGap, closingGap].some((gap) => gap !== null && gap !== 0)
    || intermediate.some(({ gap }) => gap !== 0)
    || structural.some((issue) => issue.severity === "blocking")
    || retained.some((row) => rowErrors(row, statement.period).length > 0);
  const caution = accountCheck.uncertain || structural.some((issue) => issue.severity !== "blocking")
    || retained.some((row) => !row.valueDate) || statement.totals.printedDebit === null && debit !== 0
    || statement.totals.printedCredit === null && credit !== 0
    || !statement.period || rows.some((row) => row.excluded);
  const pendingAccounting = retained.some((row) => pendingOcr(row).some((field) => field !== "date"));
  return {
    pendingAccounting, retained: retained.length, debit, credit, invalidAmount, closing, debitGap, creditGap, closingGap, intermediate,
    blocking, caution, accountCheck, structural,
    ready: !blocking && (!caution || acceptedWarnings) && rows.length > 0 && rows.every((row) => row.verified),
  };
}

export function bankAccountingStatus(check: ReturnType<typeof reviewTotals>) {
  const gaps = [check.debitGap, check.creditGap, check.closingGap, ...check.intermediate.map(({ gap }) => gap)];
  const incomplete = check.invalidAmount || check.pendingAccounting || gaps.some((gap) => gap === null)
    || check.structural.some(({ code }) => /^(?:PAGE_|BALANCE_|UNRESOLVED_OPERATION_ROW|AMBIGUOUS_OPERATION_ATTACHMENT|INVALID_PRINTED_TOTALS|MULTIPLE_TOTALS|MULTIPLE_OPENING_BALANCES|NO_OPERATIONS_DETECTED)/u.test(code));
  return { differences: gaps.some((gap) => gap !== null && gap !== 0), incomplete };
}
