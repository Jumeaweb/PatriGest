"use client";

import { sgStatementParser } from "./sg-parser";
import type { AnalysisError, AnalysisProgress, AnalysisResult, LocatedText, Operation, ParsedStatement, StatementPage } from "./types";
import type { PDFPageProxy, TextItem } from "pdfjs-dist/types/src/display/api";
import type { Page, Worker as OcrWorker } from "tesseract.js";

const assets = "/bank-import-assets/";
const parsers = [sgStatementParser];

export const bankImportLimits = {
  bytes: 10 * 1024 * 1024,
  pages: 30,
  pixels: 12_000_000,
  maximumSide: 4096,
};

type AnalysisOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: AnalysisProgress) => void;
};

class ReadFailure extends Error {
  readonly code: AnalysisError;

  constructor(code: AnalysisError) {
    super(code);
    this.code = code;
  }
}

function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted) throw new ReadFailure("CANCELLED");
}

function withCancellation<T>(read: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new ReadFailure("CANCELLED"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    read.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function position(item: TextItem, viewport: ReturnType<PDFPageProxy["getViewport"]>): LocatedText {
  const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
  return {
    text: item.str, left: x / viewport.width, right: (x + item.width) / viewport.width,
    top: (y - Math.max(item.height, 1)) / viewport.height, bottom: y / viewport.height, line: y / viewport.height,
  };
}

function wordBoxes(data: Page, width: number, height: number): LocatedText[] {
  return (data.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) =>
    paragraph.lines.flatMap((line) => line.words.map(({ text, bbox }) => ({
      text, left: bbox.x0 / width, right: bbox.x1 / width,
      top: bbox.y0 / height, bottom: bbox.y1 / height, line: (bbox.y0 + bbox.y1) / 2 / height,
    })))));
}

function operationFingerprint(operation: Operation) {
  return JSON.stringify([operation.date, operation.valueDate, operation.cents, operation.direction, operation.label, operation.references]);
}

function markDivergences(statement: ParsedStatement, other: ParsedStatement) {
  const lines = (page: number, parsed: ParsedStatement) =>
    parsed.operations.filter((operation) => operation.origin.page === page).map(operationFingerprint);
  for (const { number, source } of statement.pages) {
    if (source !== "ocr" || JSON.stringify(lines(number, statement)) === JSON.stringify(lines(number, other))) continue;
    statement.issues.push({ severity: "confirmation", code: "OCR_DIVERGENCE", page: number });
    for (const operation of statement.operations.filter((row) => row.origin.page === number)) operation.review.push("OCR_DIVERGENCE");
  }
}

export function preferOcrRetry(initial: ParsedStatement, retry: ParsedStatement) {
  function quality(statement: ParsedStatement) {
    const issues = statement.issues.map(({ code }) => code);
    const count = (codes: string[]) => issues.filter((code) => codes.includes(code)).length;
    const { printedDebit, printedCredit, debit, credit, closingDifference } = statement.totals;
    const matches = Number(printedDebit !== null && printedDebit === debit)
      + Number(printedCredit !== null && printedCredit === credit);
    const mismatches = count(["DEBIT_TOTAL_MISMATCH", "CREDIT_TOTAL_MISMATCH", "CLOSING_BALANCE_MISMATCH", "INTERMEDIATE_BALANCE_MISMATCH"]);
    return [
      -count(["PAGE_COUNT_MISMATCH", "PAGE_NUMBER_MISMATCH", "ACCOUNT_MISMATCH", "PERIOD_MISMATCH"]),
      Number(Boolean(statement.period && statement.accountIdentifier && statement.accountType)),
      Number(statement.operations.length > 0),
      Number(closingDifference === 0),
      matches - mismatches,
      -count(["UNRESOLVED_OPERATION_ROW", "OPERATION_DATE_UNCERTAIN", "OPERATION_OUTSIDE_PERIOD",
        "AMBIGUOUS_OPERATION_ATTACHMENT", "UNSAFE_TOTAL", "INVALID_PRINTED_TOTALS"]),
      new Set(statement.operations.map(({ origin }) => origin.page)).size,
      -count(["VALUE_DATE_UNCERTAIN", "LABEL_MISSING", "BALANCE_AMOUNT_UNCERTAIN",
        "BALANCE_UNAVAILABLE", "PRINTED_TOTAL_UNAVAILABLE"]),
    ];
  }
  const first = quality(initial);
  const second = quality(retry);
  const difference = second.findIndex((value, index) => value !== first[index]);
  return difference !== -1 && second[difference] > first[difference];
}

function compareReads(initial: ParsedStatement, retry: ParsedStatement): AnalysisResult {
  markDivergences(initial, retry);
  markDivergences(retry, initial);
  if (preferOcrRetry(initial, retry)) {
    retry.issues.push({ severity: "warning", code: "OCR_RETRY_PROPOSED" });
    return { status: "needs_review", statement: retry, alternative: initial };
  }
  initial.issues.push({ severity: "warning", code: "OCR_RETRY_AVAILABLE" });
  return { status: "needs_review", statement: initial, alternative: retry };
}

export async function analyzeBankStatement(file: Blob, options: AnalysisOptions = {}): Promise<AnalysisResult> {
  const { signal, onProgress } = options;
  let disposePdf: (() => Promise<void>) | undefined;
  let ocr: OcrWorker | undefined;
  let disposedOcr = false;
  const stopOcr = async () => {
    if (!ocr || disposedOcr) return;
    disposedOcr = true;
    await ocr.terminate();
  };
  if (typeof window === "undefined" || typeof Worker === "undefined") return { status: "error", code: "UNSUPPORTED_BROWSER" };
  if (file.size > bankImportLimits.bytes) return { status: "error", code: "TOO_LARGE" };
  try {
    ensureActive(signal);
    onProgress?.({ stage: "loading" });
    const data = new Uint8Array(await withCancellation(file.arrayBuffer(), signal));
    if (!new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")) return { status: "error", code: "INVALID_PDF" };
    const pdf = await withCancellation(import("pdfjs-dist"), signal);
    pdf.GlobalWorkerOptions.workerSrc = assets + "pdf/pdf.worker.mjs";
    const task = pdf.getDocument({
      data, enableXfa: false, stopAtErrors: true, maxImageSize: 24_000_000, verbosity: 0,
      cMapUrl: assets + "pdf/cmaps/", standardFontDataUrl: assets + "pdf/standard_fonts/",
      wasmUrl: assets + "pdf/wasm/", iccUrl: assets + "pdf/iccs/", useSystemFonts: true,
    });
    disposePdf = () => task.destroy();
    let requestedPassword = false;
    task.onPassword = () => {
      requestedPassword = true;
      void task.destroy().catch(() => undefined);
    };
    const document = await withCancellation(task.promise.catch((error: unknown) => {
      if (requestedPassword) throw new ReadFailure("PASSWORD_PROTECTED");
      throw error;
    }), signal);
    if (document.numPages > bankImportLimits.pages) return { status: "error", code: "TOO_MANY_PAGES" };

    async function recognize(page: PDFPageProxy, scale: number, mode: "6" | "11") {
      const base = page.getViewport({ scale: 1 });
      if (!(base.width > 0) || !(base.height > 0)) throw new ReadFailure("INVALID_PDF");
      const safeScale = Math.min(scale, bankImportLimits.maximumSide / Math.max(base.width, base.height),
        Math.sqrt(bankImportLimits.pixels / (base.width * base.height)));
      const viewport = page.getViewport({ scale: safeScale });
      const canvas = window.document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      try {
        const context = canvas.getContext("2d");
        if (!context) throw new ReadFailure("UNSUPPORTED_BROWSER");
        await withCancellation(page.render({ canvas, canvasContext: context, viewport }).promise, signal);
        ensureActive(signal);
        if (!ocr) {
          const tesseract = await withCancellation(import("tesseract.js"), signal);
          const creation = tesseract.createWorker("fra", 1, {
            workerPath: assets + "ocr/worker.min.js", workerBlobURL: false, cacheMethod: "none",
            corePath: assets + "ocr/core", langPath: assets + "ocr/lang",
          });
          ocr = await withCancellation(creation.then(async (worker) => {
            if (signal?.aborted) await worker.terminate();
            return worker;
          }), signal);
        }
        if (!ocr) throw new ReadFailure("READ_FAILED");
        await withCancellation(ocr.setParameters({ tessedit_pageseg_mode: mode } as Parameters<OcrWorker["setParameters"]>[0]), signal);
        const result = await withCancellation(ocr.recognize(canvas, { rotateAuto: true }, { blocks: true, text: false }), signal);
        return wordBoxes(result.data, canvas.width, canvas.height);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }

    const pages: StatementPage[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      ensureActive(signal);
      onProgress?.({ stage: "extracting", page: number, pages: document.numPages });
      const page = await withCancellation(document.getPage(number), signal);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const content = await withCancellation(page.getTextContent(), signal);
        const native: StatementPage = { number, source: "native", text: content.items.filter((item): item is TextItem => "str" in item)
          .filter((item) => item.str.trim()).map((item) => position(item, viewport)) };
        if (parsers.some((candidate) => candidate.hasUsableText(native))) pages.push(native);
        else {
          onProgress?.({ stage: "ocr", page: number, pages: document.numPages });
          pages.push({ number, source: "ocr", text: await recognize(page, 2.7, "11") });
        }
      } finally {
        page.cleanup();
      }
    }

    ensureActive(signal);
    onProgress?.({ stage: "checking", pages: document.numPages });
    const parser = parsers.find((candidate) => candidate.recognizes(pages));
    const statement = parser?.parse(pages);
    const retryNeeded = pages.some(({ source }) => source === "ocr")
      && (!statement || statement.issues.some(({ severity, code }) => severity === "blocking" || code === "NO_OPERATIONS_DETECTED"));
    if (!retryNeeded && statement) return { status: "needs_review", statement };

    if (retryNeeded) {
      const alternate: StatementPage[] = [];
      for (const reading of pages) {
        ensureActive(signal);
        if (reading.source === "native") {
          alternate.push(reading);
          continue;
        }
        onProgress?.({ stage: "retrying", page: reading.number, pages: document.numPages });
        const page = await withCancellation(document.getPage(reading.number), signal);
        try {
          alternate.push({ ...reading, text: await recognize(page, 3.2, "6") });
        } finally {
          page.cleanup();
        }
      }
      const compatible = parsers.find((candidate) => candidate.recognizes(alternate));
      if (compatible) {
        const retry = compatible.parse(alternate);
        if (statement) return compareReads(statement, retry);
        retry.issues.push({ severity: "confirmation", code: "OCR_FIRST_READ_UNRECOGNIZED" });
        return { status: "needs_review", statement: retry };
      }
    }
    return statement ? { status: "needs_review", statement } : { status: "error", code: "UNRECOGNIZED" };
  } catch (error) {
    if (signal?.aborted) return { status: "error", code: "CANCELLED" };
    if (error instanceof ReadFailure) return { status: "error", code: error.code };
    if (error instanceof Error && error.name === "PasswordException") return { status: "error", code: "PASSWORD_PROTECTED" };
    if (error instanceof Error && error.name === "InvalidPDFException") return { status: "error", code: "INVALID_PDF" };
    return { status: "error", code: "READ_FAILED" };
  } finally {
    await Promise.allSettled([stopOcr(), disposePdf?.()]);
  }
}
