export type PointBox = { left: number; top: number; right: number; bottom: number };
export type LocatedText = PointBox & { text: string; line?: number };
export type ReadSource = "native" | "ocr";
export type StatementPage = { number: number; source: ReadSource; text: LocatedText[] };
export type ReviewIssue = {
  severity: "blocking" | "warning" | "confirmation";
  code: string;
  page?: number;
  lineId?: string;
};
export type Evidence = PointBox & { page: number; source: ReadSource };
export type OcrField = "date" | "valueDate" | "cents" | "direction" | "label";
export type OcrResolution = "date" | "cents" | "direction" | "presence";
export type OcrReading = Pick<Operation, OcrField | "origin">;
export type OcrReview = {
  kind: "matched" | "single" | "ambiguous";
  reading: "preferred" | "other";
  fields: OcrField[];
  alternatives: OcrReading[];
};
export type Operation = {
  id: string;
  date: string | null;
  valueDate: string | null;
  label: string;
  simplifiedLabel: string | null;
  cents: number;
  direction: "debit" | "credit";
  references: string[];
  origin: Evidence;
  review: string[];
  ocr?: OcrReview;
};
export type StatementBalance = {
  date: string | null;
  cents: number;
  origin: Evidence;
};
export type ParsedStatement = {
  institution: "SG" | "SG_SMC";
  accountType: "current" | "livret_a" | null;
  accountIdentifier: string | null;
  statementNumber: string | null;
  period: { start: string; end: string } | null;
  expectedPages: number | null;
  pages: Pick<StatementPage, "number" | "source">[];
  opening: StatementBalance | null;
  closing: StatementBalance | null;
  intermediate: StatementBalance[];
  totals: {
    printedDebit: number | null;
    printedCredit: number | null;
    debit: number;
    credit: number;
    closingDifference: number | null;
  };
  operations: Operation[];
  issues: ReviewIssue[];
};
export type BankStatementParser = {
  hasUsableText(page: StatementPage): boolean;
  recognizes(pages: StatementPage[]): boolean;
  parse(pages: StatementPage[]): ParsedStatement;
};
export type AnalysisError =
  | "TOO_LARGE" | "TOO_MANY_PAGES" | "INVALID_PDF" | "PASSWORD_PROTECTED"
  | "UNSUPPORTED_BROWSER" | "UNRECOGNIZED" | "READ_FAILED" | "CANCELLED";
export type AnalysisResult =
  | { status: "needs_review"; statement: ParsedStatement; alternative?: ParsedStatement }
  | { status: "error"; code: AnalysisError };
export type AnalysisProgress = {
  stage: "loading" | "extracting" | "ocr" | "retrying" | "checking";
  page?: number;
  pages?: number;
};
