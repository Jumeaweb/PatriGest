import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/bank-import/") && /^\.[/][\w-]+$/u.test(specifier)) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { sgStatementParser } = await import("./sg-parser.ts");
const { dateFrom, extractReferences, parseCents, readHeader } = await import("./sg-fields.ts");
const { analyzeBankStatement } = await import("./analyze-bank-statement.ts");
hook.deregister();

function page(number, source, rows, { bank = "SOCIETE GENERALE", account = "00000000123", count = 2, period = "du 18/12/2030 au 17/01/2031", type = "COMPTE COURANT" } = {}) {
  const box = (text, left, top) => ({ text, left, right: left + (left < 0.4 ? 0.035 : 0.04), top, bottom: top + 0.009 });
  const heading = [
    box(bank, 0.04, 0.045), box(type + " N° " + account, 0.04, 0.08),
    box("Relevé N° 42 " + period, 0.04, 0.12), box("Page " + number + "/" + count, 0.85, 0.13),
    box("Date", 0.07, 0.25), box("Valeur", 0.14, 0.25), box("Nature de l'opération", 0.38, 0.25),
    box("Débit", 0.72, 0.25), box("Crédit", 0.88, 0.25),
  ];
  rows.forEach((row, index) => {
    row.forEach((text, column) => {
      if (text) heading.push(box(text, [0.07, 0.14, 0.21, 0.73, 0.89][column], 0.29 + index * 0.034));
    });
  });
  return { number, source, text: heading };
}

const start = ["", "", "Solde précédent au 18/12/2030", "", "1 234,56"];
const identical = ["13/01", "19/01/2031", "ACHAT FICTIF", "12,34"];
const continuation = ["", "", "RÉF : SYN-A1"];
const checkpoint = ["", "", "Solde intermédiaire au 13/01/2031", "", "1 222,22"];
const newOperation = ["17/01/2031", "18/01/2031", "REMBOURSEMENT FICTIF", "", "1,23"];
const total = ["", "", "Total des mouvements", "24,68", "1,23"];
const closing = ["", "", "Nouveau solde au 17/01/2031", "", "1 211,11"];
const parse = (pages) => sgStatementParser.parse(pages);
const codes = (result) => result.issues.map((issue) => issue.code);

test("SG mixte, période non civile, lignes multilignes, soldes et doublons légitimes", () => {
  const pages = [page(1, "native", [start, identical, continuation, checkpoint]),
    page(2, "ocr", [identical, newOperation, total, closing])];
  assert.ok(sgStatementParser.recognizes(pages));
  const result = parse(pages);
  assert.equal(result.institution, "SG");
  assert.equal(result.accountIdentifier, "00000000123");
  assert.equal(result.statementNumber, "42");
  assert.equal(result.expectedPages, 2);
  assert.deepEqual(result.period, { start: "2030-12-18", end: "2031-01-17" });
  assert.equal(result.operations.length, 3);
  assert.equal(new Set(result.operations.map(({ id }) => id)).size, 3);
  assert.equal(result.operations[0].date, "2031-01-13");
  assert.equal(result.operations[0].valueDate, "2031-01-19");
  assert.equal(result.operations[0].label, "ACHAT FICTIF RÉF : SYN-A1");
  assert.deepEqual(result.operations[0].references, ["SYN-A1"]);
  assert.equal(result.operations[0].simplifiedLabel, "ACHAT FICTIF");
  assert.equal(result.operations[1].origin.page, 2);
  assert.equal(result.operations[1].origin.source, "ocr");
  assert.equal(result.intermediate.length, 1);
  assert.deepEqual(result.totals, { printedDebit: 2468, printedCredit: 123, debit: 2468, credit: 123, closingDifference: 0 });
  assert.ok(!result.issues.some(({ severity }) => severity === "blocking"));
});

test("SG SMC numérisé et Livret A", () => {
  const pages = [page(1, "ocr", [
    ["", "", "Solde précédent au 18/12/2030", "", "0,00"],
    ["10/01/2031", "", "INTERETS FICTIFS", "", "3,45"],
    ["", "", "Total des mouvements", "", "3,45"],
    ["", "", "Nouveau solde au 17/01/2031", "", "3,45"],
  ], { bank: "SG SMC", type: "LIVRET A", count: 1 })];
  const result = parse(pages);
  assert.ok(sgStatementParser.recognizes(pages));
  assert.equal(result.institution, "SG_SMC");
  assert.equal(result.accountType, "livret_a");
  assert.equal(result.operations[0].valueDate, null);
  assert.ok(codes(result).includes("VALUE_DATE_UNCERTAIN"));
  assert.equal(result.totals.closingDifference, 0);
});

test("pages manquantes, désordre et compte différent", () => {
  const pages = [page(2, "native", [start]), page(3, "ocr", [closing], { account: "00000000456" })];
  const result = parse([{ ...pages[0], number: 1 }]);
  assert.ok(codes(result).includes("PAGE_COUNT_MISMATCH"));
  assert.ok(codes(result).includes("PAGE_NUMBER_MISMATCH"));
  assert.ok(codes(parse(pages)).includes("ACCOUNT_MISMATCH"));
});

test("date impossible et erreur de montant OCR sans compensation artificielle", () => {
  const invalidDate = ["31/02/2031", "17/01/2031", "DEPENSE FICTIVE", "12,34"];
  const corrupted = ["17/01/2031", "17/01/2031", "DEPENSE FICTIVE", "1Z,34"];
  const result = parse([page(1, "ocr", [start, invalidDate, corrupted, checkpoint, total, closing], { count: 1 })]);
  assert.ok(codes(result).includes("OPERATION_DATE_UNCERTAIN"));
  assert.ok(codes(result).includes("UNRESOLVED_OPERATION_ROW"));
  assert.ok(codes(result).includes("DEBIT_TOTAL_MISMATCH"));
  assert.ok(codes(result).includes("CREDIT_TOTAL_MISMATCH"));
  assert.ok(codes(result).includes("CLOSING_BALANCE_MISMATCH"));
  assert.equal(result.operations.length, 1);
  assert.equal(result.totals.debit, 1234);
});

test("rejet d’une autre banque et contrôle des montants et dates", () => {
  assert.ok(!sgStatementParser.recognizes([page(1, "native", [start, newOperation], { bank: "BANQUE EXEMPLE" })]));
  assert.equal(parseCents("1\u202f234,56"), 123456);
  assert.equal(parseCents("-0,19"), -19);
  assert.equal(readHeader("N° 00000 00001 00000000002 03", true).accountIdentifier, "00000000010000000000203");
  assert.equal(readHeader("N° 00000 00001 00000000002 03").accountIdentifier, null);
  assert.equal(dateFrom("29/02/2031"), null);
  assert.equal(dateFrom("29/02/2032"), "2032-02-29");
});

test("consigne une incohérence intermédiaire même quand le solde de clôture est exact", () => {
  const invalid = ["", "", "Solde intermédiaire au 13/01/2031", "", "1 222,23"];
  const result = parse([page(1, "native", [start, identical, invalid, identical, newOperation, total, closing], { count: 1 })]);
  assert.equal(result.totals.closingDifference, 0);
  assert.ok(codes(result).includes("INTERMEDIATE_BALANCE_MISMATCH"));
});

test("solde intermédiaire imprimé en ligne, hors des colonnes de mouvements", () => {
  const part = page(1, "native", [start, identical, identical, newOperation, total, closing], { count: 1 });
  part.text.push({ text: "Solde au 13/01/2031", left: 0.39, right: 0.62, top: 0.386, bottom: 0.395 },
    { text: "1 209,88", left: 0.63, right: 0.68, top: 0.386, bottom: 0.395 });
  const result = parse([part]);
  assert.equal(result.intermediate[0].cents, 120988);
  assert.ok(!codes(result).includes("INTERMEDIATE_BALANCE_MISMATCH"));
  assert.deepEqual(result.operations.slice(0, 2).map(({ label }) => label), ["ACHAT FICTIF", "ACHAT FICTIF"]);
});

test("l’annulation avant lecture ne charge ni fichier ni moteur OCR", async (t) => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} });
  t.after(() => { delete globalThis.window; });
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: class {} });
  t.after(() => { delete globalThis.Worker; });
  const source = new Blob(["%PDF-1.7"]);
  const read = t.mock.method(source, "arrayBuffer");
  const signal = AbortSignal.abort();
  assert.deepEqual(await analyzeBankStatement(source, { signal }), { status: "error", code: "CANCELLED" });
  assert.equal(read.mock.callCount(), 0);
});

test("la consultation distingue une référence de ligne des références de mandat", () => {
  const label = "PRÉLÈVEMENT MANDAT : MANDAT-01 RÉF. : SOURCE-02 ICS FR12ZZZ123456";
  assert.deepEqual(extractReferences(label, false), ["SOURCE-02"]);
  assert.deepEqual(extractReferences(label), ["MANDAT-01", "SOURCE-02"]);
  assert.deepEqual(extractReferences("VIREMENT 043454", false), []);
});
