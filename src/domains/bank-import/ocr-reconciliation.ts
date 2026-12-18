import { normalizeReference, sameBankReference } from "./bank-reference";
import { fold } from "./geometry";
import type { OcrField, OcrReading, Operation, ParsedStatement, ReviewIssue } from "./types";

const comparedFields: OcrField[] = ["date", "valueDate", "cents", "direction", "label"];
const normalized = (label: string) => fold(label).replace(/[^a-z0-9]+/g, " ").trim();

function asReading({ date, valueDate, cents, direction, label, origin }: Operation): OcrReading {
  return { date, valueDate, cents, direction, label, origin };
}

function rowDistance(a: Operation, b: Operation) {
  if (a.origin.page !== b.origin.page) return null;
  const vertical = Math.abs(a.origin.top - b.origin.top);
  const start = Math.abs(a.origin.left - b.origin.left);
  // A column shift can change the sense of an amount. Match by row start as well
  // as the amount column so that this discrepancy can be exposed for review.
  const end = Math.abs(a.origin.right - b.origin.right);
  const sameReference = a.references.some((reference) => b.references.includes(reference));
  const label = normalized(a.label);
  const sameLabel = Boolean(label && label === normalized(b.label));
  if (vertical > 0.015 || start > 0.055 && end > 0.055 && !sameReference && !sameLabel) return null;
  return vertical + Math.min(start, end) * 0.12 - Number(sameReference) * 0.004 - Number(sameLabel) * 0.002;
}

type Candidate = { index: number; score: number };

function candidatesFor(from: Operation[], to: Operation[]) {
  const byPage = new Map<number, number[]>();
  to.forEach(({ origin }, index) => {
    const indices = byPage.get(origin.page) ?? [];
    indices.push(index);
    byPage.set(origin.page, indices);
  });
  return from.map((a) => (byPage.get(a.origin.page) ?? []).flatMap((index): Candidate[] => {
    const score = rowDistance(a, to[index]);
    return score === null ? [] : [{ index, score }];
  }).sort((a, b) => a.score - b.score));
}

function clearChoice([first, second]: Candidate[]) {
  return first && (!second || second.score - first.score >= 0.003) ? first.index : undefined;
}

function identityIssues(preferred: ParsedStatement, other: ParsedStatement): ReviewIssue[] {
  const { accountType, period } = preferred;
  const primaryReference = normalizeReference(preferred.accountIdentifier);
  const otherReference = normalizeReference(other.accountIdentifier);
  const accountMismatch = Boolean(accountType && other.accountType && accountType !== other.accountType)
    || Boolean(primaryReference && otherReference && !sameBankReference(primaryReference, otherReference));
  const periodMismatch = period && other.period && (period.start !== other.period.start || period.end !== other.period.end);
  const issues = [...preferred.issues];
  for (const [code, mismatch] of [["ACCOUNT_MISMATCH", accountMismatch], ["PERIOD_MISMATCH", periodMismatch]] as const) {
    if (!issues.some((issue) => issue.code === code) && (mismatch || other.issues.some((issue) => issue.code === code))) {
      issues.push({ severity: "blocking", code });
    }
  }
  return issues;
}

// Both readings come from the same PDF analysis. Header discrepancies block
// import via identityIssues, while the combined rows stay available for review.
export function reconcileOcrReadings(preferred: ParsedStatement, other: ParsedStatement): ParsedStatement {
  const base = preferred.operations.filter(({ origin }) => origin.source === "ocr");
  const extra = other.operations.filter(({ origin }) => origin.source === "ocr");
  const fromBase = candidatesFor(base, extra);
  const fromExtra = candidatesFor(extra, base);
  const matches = new Map(fromBase.flatMap((candidates, i): [number, number][] => {
    const j = clearChoice(candidates);
    return j !== undefined && clearChoice(fromExtra[j]) === i ? [[i, j]] : [];
  }));
  // Reject crossed assignments rather than guessing which near-identical row moved.
  const crossed = new Set<number>();
  const orderedMatches = [...matches].sort(([i], [j]) => base[i].origin.page - base[j].origin.page
    || base[i].origin.top - base[j].origin.top);
  orderedMatches.forEach(([i, j], k) => {
    for (const [nextI, nextJ] of orderedMatches.slice(k + 1)) {
      if (base[i].origin.page !== base[nextI].origin.page) break;
      if (extra[j].origin.top >= extra[nextJ].origin.top) {
        crossed.add(i);
        crossed.add(nextI);
      }
    }
  });
  for (const i of crossed) matches.delete(i);
  const paired = new Set(matches.values());

  const unmatched = (row: Operation, candidates: Candidate[], counterparts: Operation[], reading: "preferred" | "other"): Operation => ({
    ...row,
    ocr: { kind: candidates.length ? "ambiguous" : "single", reading, fields: [],
      alternatives: candidates.map(({ index }) => asReading(counterparts[index])) },
  });
  const primaryRows = base.map((row, i): Operation => {
    const j = matches.get(i);
    if (j === undefined) return unmatched(row, fromBase[i], extra, "preferred");
    const alt = extra[j];
    const fields = comparedFields.filter((field) => field === "label" ? normalized(row.label) !== normalized(alt.label) : row[field] !== alt[field]);
    return fields.length ? { ...row, ocr: { kind: "matched", reading: "preferred", fields, alternatives: [asReading(alt)] } } : row;
  });
  const extraRows = extra.flatMap((row, j) => paired.has(j) ? [] : [
    unmatched({ ...row, id: "ocr-other-" + row.id }, fromExtra[j], base, "other"),
  ]);
  const operations = [...preferred.operations.filter(({ origin }) => origin.source === "native"), ...primaryRows, ...extraRows]
    .sort((a, b) => a.origin.page - b.origin.page || a.origin.top - b.origin.top);
  let debit = 0;
  let credit = 0;
  for (const row of operations) {
    if (row.direction === "debit") debit += row.cents;
    else credit += row.cents;
  }
  const closingDifference = preferred.opening && preferred.closing
    ? preferred.opening.cents + credit - debit - preferred.closing.cents : null;
  return { ...preferred, operations, issues: identityIssues(preferred, other), totals: { ...preferred.totals, debit, credit, closingDifference } };
}
