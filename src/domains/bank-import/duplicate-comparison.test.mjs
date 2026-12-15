import assert from "node:assert/strict";
import test from "node:test";
import { associatedRow, bankPdfFingerprint, canRecognize, compareOperations, periodsOverlap, selectionSummary } from "./duplicate-comparison.ts";
import { reviewTotals } from "./preview-model.ts";

const period = { start: "2035-02-01", end: "2035-02-28" };
const protection = { accountInactive: false, earliest: "2034-01-01", closingDate: null, reconciledThrough: null, closed: [], definitive: [] };
const row = { id: "pdf-1", date: "2035-02-05", valueDate: "2035-02-06", cents: 252030, direction: "debit", label: "Atelier SEPA", counterparty: "Atelier" };
const history = { ...row, id: "ledger-1", valueDate: "2035-02-07", label: "Entretien déjà saisi", cancelled: false };
const compare = (rows, operations = [], constraints = {}) => compareOperations(rows, period, {
  operations, protection: { ...protection, ...constraints }, overlappingStatements: [], knownFile: false,
});
const attest = (value) => ({ namespace: "banque-fictive/id-individuel", value });

test("les nouvelles opérations ne sont pas filtrées par ressemblance de nom", () => {
  for (const candidate of [{ ...history, cents: 252029 }, { ...history, direction: "credit" }, { ...history, date: "2035-02-04" }])
    assert.equal(compare([row], [candidate]).get(row.id).state, "new");
});

test("l’historique manuel reste potentiel malgré des libellés et des dates de valeur différents", () => {
  const match = compare([row], [history]).get(row.id);
  assert.equal(match.state, "potential");
  assert.deepEqual(match.candidates, [history]);
});

test("une preuve individuelle unique et des champs concordants autorisent l’exclusion certaine", () => {
  const strong = { ...row, identity: attest("REF-1") };
  const existing = { ...history, identity: attest("REF-1") };
  assert.equal(compare([strong], [existing]).get(row.id).state, "certain");
  assert.equal(compare([strong], [{ ...existing, cents: 1 }]).get(row.id).state, "blocked");
  assert.equal(compare([strong], [{ ...existing, identity: attest("REF-2") }]).get(row.id).state, "new");
  assert.equal(compare([strong], [existing, { ...existing, id: "other" }]).get(row.id).state, "potential");
  assert.equal(compare([strong, { ...strong, id: "other-pdf" }], [existing]).get(row.id).state, "potential");
});

test("deux prélèvements légitimes à 2 520,30 € sont préservés en l’absence de correspondance", () => {
  const rows = [row, { ...row, id: "pdf-2" }];
  const summary = selectionSummary(rows, compare(rows), new Map());
  assert.equal(summary.count, 2);
  assert.equal(summary.debit, 504060);
});

test("une opération historique ne peut absorber qu’une occurrence importée", () => {
  const rows = [row, { ...row, id: "pdf-2" }];
  const findings = compare(rows, [history]);
  const decisions = new Map([[row.id, { kind: "existing", operationId: history.id }]]);
  assert.equal(canRecognize("pdf-2", history.id, findings, decisions), false);
  assert.equal(selectionSummary(rows, findings, decisions).pending, 1);
  decisions.set("pdf-2", { kind: "distinct" });
  assert.equal(selectionSummary(rows, findings, decisions).debit, 252030);
});

test("deux correspondances historiques ambigües demandent deux choix distincts", () => {
  const rows = [row, { ...row, id: "pdf-2" }];
  const other = { ...history, id: "ledger-2" };
  const findings = compare(rows, [history, other]);
  assert.equal(findings.get(row.id).candidates.length, 2);
  const decisions = new Map([[row.id, { kind: "existing", operationId: history.id }]]);
  assert.equal(canRecognize("pdf-2", other.id, findings, decisions), true);
  decisions.set("pdf-2", { kind: "existing", operationId: other.id });
  assert.equal(selectionSummary(rows, findings, decisions).alreadyRecorded, 2);
});

test("une occurrence certaine réserve également son opération historique", () => {
  const strong = { ...row, id: "strong", identity: attest("REF-1") };
  const findings = compare([strong, row], [{ ...history, identity: attest("REF-1") }]);
  assert.equal(findings.get(strong.id).state, "certain");
  assert.equal(canRecognize(row.id, history.id, findings, new Map()), false);
});

test("une opération annulée est visible et ne peut pas être reconnue comme active", () => {
  const findings = compare([row], [{ ...history, cancelled: true }]);
  assert.equal(findings.get(row.id).candidates[0].cancelled, true);
  assert.equal(canRecognize(row.id, history.id, findings, new Map()), false);
});

test("exercice clôturé, CRG définitif, rapprochement, compte inactif et hors période priment", () => {
  for (const constraints of [{ closed: [period] }, { definitive: [period] }, { reconciledThrough: row.date }, { accountInactive: true }, { earliest: "2035-02-06" }]) {
    const findings = compare([row], [history], constraints);
    assert.equal(findings.get(row.id).state, "blocked");
    assert.equal(selectionSummary([{ ...row, excluded: true }], findings, new Map([[row.id, { kind: "distinct" }]])).blocked, 1);
  }
  assert.equal(compare([{ ...row, date: "2035-03-01" }]).get(row.id).state, "blocked");
});

test("les catégories de synthèse sont exclusives et la position associée disparaît après annulation", () => {
  const rows = [
    row, { ...row, id: "pdf-2" }, { ...row, id: "pdf-3", cents: 100 },
    { ...row, id: "pdf-4", date: "2035-02-20", excluded: true },
    { ...row, id: "pdf-5", cents: 200, excluded: true },
  ];
  const findings = compare(rows, [history], { closed: [{ start: "2035-02-20", end: "2035-02-20" }] });
  const decisions = new Map([[row.id, { kind: "existing", operationId: history.id }]]);
  const summary = selectionSummary(rows, findings, decisions);
  assert.deepEqual(summary, { count: 1, debit: 100, credit: 0, pending: 1, blocked: 1, alreadyRecorded: 1, notImported: 0, extractionRemoved: 1, manualRemoved: 0 });
  assert.equal(associatedRow("pdf-2", history.id, findings, decisions), row.id);
  assert.equal(canRecognize("pdf-2", history.id, findings, decisions), false);
  decisions.delete(row.id);
  assert.equal(associatedRow("pdf-2", history.id, findings, decisions), undefined);
  assert.equal(canRecognize("pdf-2", history.id, findings, decisions), true);
});

test("la non-sélection ne peut neutraliser ni un doublon en attente ni un blocage", () => {
  const decisions = new Map([[row.id, { kind: "omit" }]]);
  assert.equal(selectionSummary([row], compare([row]), decisions).notImported, 1);
  assert.equal(selectionSummary([row], compare([row], [history]), decisions).pending, 1);
  assert.equal(selectionSummary([row], compare([row], [], { closed: [period] }), decisions).blocked, 1);
  decisions.set(row.id, { kind: "distinct", omit: true });
  assert.equal(selectionSummary([row], compare([row], [history]), decisions).notImported, 1);
  decisions.set(row.id, { kind: "distinct" });
  assert.equal(selectionSummary([row], compare([row], [history]), decisions).debit, row.cents);
});

test("les décisions de doublon ne changent ni le débit ni la clôture du relevé", () => {
  const pdf = { period, accountIdentifier: "00000000001", accountType: "current", issues: [], operations: [], intermediate: [],
    opening: { cents: 300000 }, closing: { cents: 47970 }, totals: { printedDebit: 252030, printedCredit: 0 } };
  const account = { bank: "SG", type: "checking", reference: pdf.accountIdentifier };
  const reviewed = { ...row, amount: "2520,30", journalLabel: row.label, verified: true, excluded: false };
  const findings = compare([row], [history]);
  const decisions = new Map([[row.id, { kind: "existing", operationId: history.id }]]);
  assert.equal(selectionSummary([reviewed], findings, decisions).debit, 0);
  const totals = reviewTotals(pdf, [reviewed], account, true);
  assert.equal(totals.debit, 252030);
  assert.equal(totals.closingGap, 0);
});

test("l’empreinte reconnaît des octets identiques et le chevauchement reste indépendant", async () => {
  const seen = new Set();
  const first = await bankPdfFingerprint(new Blob(["PDF fictif"]), seen);
  assert.equal((await bankPdfFingerprint(new Blob(["PDF fictif"]), seen)).repeated, true);
  assert.notEqual((await bankPdfFingerprint(new Blob(["Autre PDF fictif"]), seen)).sha256, first.sha256);
  assert.equal(periodsOverlap(period, { start: "2035-02-15", end: "2035-03-15" }), true);
  assert.equal(periodsOverlap(period, { start: "2035-03-01", end: "2035-03-31" }), false);
  assert.equal(compare([row], [history]).get(row.id).state, "potential");
});
