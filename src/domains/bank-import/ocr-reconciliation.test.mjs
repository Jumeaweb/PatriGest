import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/bank-import/") && /^\.[/][\w-]+$/u.test(specifier)) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const { reconcileOcrReadings } = await import("./ocr-reconciliation.ts");
const { bankAccountingStatus, bankImportIdentityError, editRow, pendingOcr, reviewTotals, rowsFrom } = await import("./preview-model.ts");
const { importSource, prepareBankImport } = await import("./atomic-bank-import.ts");
hook.deregister();

const account = { bank: "SG", type: "checking", reference: "00000000001", name: "Fictif" };
const origin = (top, page = 1, source = "ocr") => ({ page, source, top, bottom: top + .01, left: .07, right: .95 });
const op = (id, top, extra = {}) => ({
  id, origin: origin(top), date: "2030-12-09", valueDate: "2030-12-10", label: "Créancier fictif",
  simplifiedLabel: "Créancier fictif", direction: "debit", cents: 100, references: [], review: [], ...extra,
});
const statement = (operations, extra = {}) => ({
  institution: "SG", accountType: "current", accountIdentifier: account.reference,
  period: { start: "2030-12-01", end: "2030-12-31" },
  opening: { cents: 500000 }, closing: { cents: 227006 }, intermediate: [], issues: [],
  totals: { printedDebit: 272994, printedCredit: 0 }, operations, ...extra,
});
const merge = (a, b) => reconcileOcrReadings(statement(a), statement(b));

test("un rapprochement stable conserve les opérations identiques et n’apparie jamais entre pages", () => {
  const first = [op("a", .2), op("b", .225), op("c", .3)];
  const other = [op("a", .226), op("b", .201), op("c", .3, { origin: origin(.3, 2) })];
  const rows = merge(first, other).operations;
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.slice(0, 2), first.slice(0, 2));
  assert.deepEqual(rows.slice(2).map((r) => r.ocr.kind), ["single", "single"]);
  assert.notEqual(importSource(rows[0], null).key, importSource(rows[1], null).key);
});

test("une ligne lue uniquement lors de la seconde passe est présentée à sa position pour revue", () => {
  const a = op("a", .2);
  const c = op("c", .5);
  const b = op("a", .35, { cents: 8739, direction: "credit" });
  const result = merge([a, c], [c, b, a]);
  assert.deepEqual(result.operations.map(({ cents }) => cents), [100, 8739, 100]);
  assert.equal(new Set(result.operations.map(({ id }) => id)).size, 3);
  assert.deepEqual(pendingOcr(rowsFrom(result)[1]), ["presence"]);
});

test("une correspondance équidistante reste ambiguë et ne fusionne aucune occurrence", () => {
  const result = merge([op("a", .299), op("b", .305)], [op("c", .302)]);
  assert.equal(result.operations.length, 3);
  assert.ok(result.operations.every((row) => row.ocr.kind === "ambiguous"));
  assert.deepEqual(pendingOcr(rowsFrom(result)[0]), ["presence"]);
});

test("les montants fictifs divergents restent inchangés jusqu’au choix, puis les soldes sont recalculés", () => {
  const a = op("a", .2, { cents: 268881 });
  const b = op("b", .4, { cents: 14118, date: "2030-12-08", direction: "credit" });
  const result = merge([a, b], [
    op("a", .202, { cents: 258881 }),
    op("b", .401, { cents: 14113 }),
  ]);
  const [first, second] = rowsFrom(result);
  assert.equal(first.amount, "2688,81");
  assert.deepEqual(pendingOcr(first), ["cents"]);
  assert.deepEqual(pendingOcr(second), ["date", "cents", "direction"]);
  const changedLabel = editRow(second, { journalLabel: "Ma préférence" });
  assert.deepEqual(pendingOcr(changedLabel), ["date", "cents", "direction"]);
  assert.equal(bankAccountingStatus(reviewTotals(result, [first, second], account, false)).incomplete, true);
  const reviewed = [
    editRow(first, { amount: "2588,81" }),
    editRow(changedLabel, { amount: "141,13", direction: "debit", date: "2030-12-09" }),
  ];
  assert.ok(reviewed.every((row) => pendingOcr(row).length === 0 && !row.verified));
  assert.equal(reviewed[1].journalLabel, "Ma préférence");
  assert.equal(reviewed[1].valueDate, "2030-12-10");
  assert.deepEqual(importSource(reviewed[0].source, null), importSource(a, null));
  const totals = reviewTotals(result, reviewed, account, false);
  assert.equal(totals.debit, 272994);
  assert.equal(totals.closing, 227006);
  assert.deepEqual(bankAccountingStatus(totals), { incomplete: false, differences: false });
});

test("un écart OCR interdit l’import de cette ligne et laisse une autre ligne importable", () => {
  const a = op("a", .2);
  const b = op("b", .5);
  const result = merge([a, b], [a, op("b", .5, { cents: 399 })]);
  const rows = rowsFrom(result);
  rows[0].verified = true;
  const args = { statement: result, account, rows, accepted: false, sha256: "a".repeat(64),
    findings: new Map(rows.map(({ id }) => [id, { state: "new", candidates: [] }])), decisions: new Map(),
    choices: new Map(), categories: [], dossierId: "fictif", preferences: [], history: [], context: { importedOccurrences: [] },
  };
  assert.deepEqual(prepareBankImport(args, false, true).payload.rows.map(({ mode }) => mode), ["import", "omit"]);
  rows[1].verified = true;
  assert.equal(prepareBankImport(args, false, true).payload, null);
  rows[1] = { ...editRow(rows[1], { resolvedOcr: ["cents"] }), verified: true };
  assert.deepEqual(prepareBankImport(args, false, true).payload.rows.map(({ mode }) => mode), ["import", "import"]);
});

test("les pages natives sont reprises une seule fois", () => {
  const native = op("a", .2, { origin: origin(.2, 1, "native") });
  const mixed = merge([native], [native]);
  assert.deepEqual(mixed.operations, [native]);
});

test("SG et SG_SMC rapprochent les deux lectures sans changer l’identité de la lecture principale", () => {
  const sg = statement([op("a", .2)]);
  const smc = statement([op("a", .201, { date: "2030-12-08", cents: 109 }), op("b", .4)], { institution: "SG_SMC" });
  for (const [preferred, other] of [[sg, smc], [smc, sg]]) {
    const merged = reconcileOcrReadings(preferred, other);
    assert.ok(merged);
    assert.equal(merged.institution, preferred.institution);
    assert.equal(merged.accountIdentifier, preferred.accountIdentifier);
    assert.equal(merged.period, preferred.period);
    const rows = rowsFrom(merged);
    assert.equal(rows.length, 2);
    assert.deepEqual(pendingOcr(rows[0]), ["date", "cents"]);
    assert.deepEqual(pendingOcr(rows[1]), ["presence"]);
    assert.equal(bankImportIdentityError(merged, account), null);
    assert.ok(bankImportIdentityError(merged, { ...account, reference: "00000000002" }));
  }
});

function prepareReviewedRows(result, selectionOnly, documentOnly) {
  const rows = rowsFrom(result).map((row) => ({ ...row, verified: true, resolvedOcr: ["presence"] }));
  return prepareBankImport({
    statement: result, account, rows, accepted: true, sha256: "a".repeat(64),
    findings: new Map(rows.map(({ id }) => [id, { state: "new", candidates: [] }])), decisions: new Map(),
    choices: new Map(), categories: [], dossierId: "fictif", preferences: [], history: [], context: { importedOccurrences: [] },
  }, documentOnly, selectionOnly);
}

test("les métadonnées divergentes laissent les lignes visibles et bloquent toute écriture", () => {
  const sg = statement([op("a", .2)]);
  for (const [changes, code] of [
    [{ accountIdentifier: "00000000002" }, "ACCOUNT_MISMATCH"],
    [{ period: { ...sg.period, start: "2030-12-02" } }, "PERIOD_MISMATCH"],
    [{ period: { ...sg.period, end: "2030-12-30" } }, "PERIOD_MISMATCH"],
    [{ accountType: "livret_a" }, "ACCOUNT_MISMATCH"],
    [{ issues: [{ code: "ACCOUNT_MISMATCH" }] }, "ACCOUNT_MISMATCH"],
    [{ issues: [{ code: "PERIOD_MISMATCH" }] }, "PERIOD_MISMATCH"],
  ]) {
    const other = statement([op("a", .201), op("b", .4)], changes);
    const merged = reconcileOcrReadings(sg, other);
    const rows = rowsFrom(merged);
    assert.equal(rows.length, 2);
    assert.deepEqual(pendingOcr(rows[1]), ["presence"]);
    assert.ok(merged.issues.some((issue) => issue.code === code && issue.severity === "blocking"));
    for (const [selectionOnly, documentOnly] of [[false, false], [true, false], [true, true]]) {
      const prepared = prepareReviewedRows(merged, selectionOnly, documentOnly);
      assert.equal(prepared.payload, null);
      assert.match(prepared.reason, /se contredisent/);
    }
  }
});

test("l’en-tête incomplet de la seconde passe ne masque pas ses lignes ni l’identité complète du relevé", () => {
  const sg = statement([op("a", .2)]);
  const other = statement([op("a", .201, { date: "2030-12-08", cents: 109 }), op("b", .4)], {
    accountIdentifier: null, accountType: null, period: null,
  });
  const result = reconcileOcrReadings(sg, other);
  const rows = rowsFrom(result);
  assert.deepEqual(rows.map(pendingOcr), [["date", "cents"], ["presence"]]);
  assert.equal(result.accountIdentifier, sg.accountIdentifier);
  assert.equal(result.period, sg.period);
  assert.equal(bankImportIdentityError(result, account), null);
});

test("la lecture secondaire ne remplace jamais une identité manquante sur la lecture principale", () => {
  const other = statement([op("b", .4)]);
  for (const [missing, reason] of [[{ accountIdentifier: null }, /compte bancaire/], [{ period: null }, /période/]]) {
    const result = reconcileOcrReadings(statement([op("a", .2)], missing), other);
    assert.equal(result.operations.length, 2);
    const prepared = prepareReviewedRows(result, true, false);
    assert.equal(prepared.payload, null);
    assert.match(prepared.reason, reason);
  }
});

test("un IBAN complet et son RIB exact ne constituent pas une contradiction", () => {
  const reference = "12345678901234567890123";
  const a = statement([op("a", .2)], { accountIdentifier: reference });
  const b = statement([op("a", .201)], { accountIdentifier: "FR00" + reference });
  const result = reconcileOcrReadings(a, b);
  assert.deepEqual(result.issues, []);
  assert.equal(bankImportIdentityError(result, { ...account, reference }), null);
});
