import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/bank-import/preview-model.ts") && specifier === "./bank-reference") {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { amountInCents, bankAccountingStatus, compareAccount, editRow, maskedReference, reviewTotals, rowsFrom } = await import("./preview-model.ts");
hook.deregister();

const origin = { page: 1, source: "native", left: .1, right: .9, top: .2, bottom: .22 };
const balance = (cents, top) => ({ cents, date: "2035-02-01", origin: { ...origin, top } });
const debit = { id: "p1-1", date: "2035-02-03", valueDate: "2035-03-03", label: "Fictif", simplifiedLabel: null, cents: 100, direction: "debit", references: [], origin, review: [] };
const statement = {
  institution: "SG", accountType: "current", accountIdentifier: "00000000010000000000203",
  period: { start: "2035-02-01", end: "2035-02-28" }, opening: balance(1000, .1),
  closing: balance(800, .9), intermediate: [balance(900, .35)],
  totals: { printedDebit: 200, printedCredit: null },
  operations: [debit, { ...debit, id: "p1-2", origin: { ...origin, top: .5 } }], issues: [],
};
const account = { name: "Fixture", bank: "Société Générale", type: "checking", reference: "FR0000000000010000000000203" };
const verifiedRows = () => rowsFrom(statement).map((row) => ({ ...row, verified: true }));

test("préserve deux lignes identiques, et une date de valeur après la clôture", () => {
  const rows = verifiedRows();
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.equal(reviewTotals(statement, rows, account, false).ready, true);
});

test("corrige sans muter l’extraction et invalide la vérification", () => {
  const rows = verifiedRows();
  rows[0] = editRow(rows[0], { amount: "2,05", direction: "credit", label: "Autre", date: "2035-02-05" });
  assert.equal(rows[0].verified, false);
  assert.equal(rows[0].source.label, "Fictif");
  const totals = reviewTotals(statement, rows, account, true);
  assert.equal(totals.credit, 205);
  assert.equal(totals.closingGap, 305);
  assert.equal(totals.ready, false);
});

test("exclusion et ajout manuel déclenchent un nouveau calcul des intermédiaires", () => {
  const rows = verifiedRows();
  rows[0] = { ...editRow(rows[0], { excluded: true }), verified: true };
  const manual = { ...rows[1], id: "manuel", source: undefined };
  assert.equal(reviewTotals(statement, [...rows, manual], account, true).intermediate[0].gap, null);
  const placed = reviewTotals(statement, [...rows, { ...manual, before: "p1-1" }], account, true);
  assert.equal(placed.intermediate[0].gap, 0);
  assert.equal(placed.retained, 2);
  assert.equal(placed.ready, true);
  assert.equal(reviewTotals(statement, [...rows, { ...manual, before: "end" }], account, true).intermediate[0].gap, 100);
});

test("masque les identifiants et distingue confirmation et incompatibilité", () => {
  assert.equal(maskedReference(statement.accountIdentifier), "•••• 0203");
  assert.equal(compareAccount(statement, { ...account, reference: "0203" }).uncertain, true);
  assert.equal(compareAccount(statement, { ...account, type: "livret_a" }).mismatch, true);
  assert.equal(reviewTotals(statement, verifiedRows(), { ...account, reference: null }, false).ready, false);
  assert.equal(reviewTotals(statement, verifiedRows(), { ...account, reference: null }, true).ready, true);
});

test("bloque les dates invalides et montants ambigus", () => {
  assert.equal(amountInCents("12,10"), 1210);
  assert.equal(amountInCents("1e3"), null);
  const rows = verifiedRows();
  rows[0] = editRow(rows[0], { date: "2035-02-30", amount: "1.222" });
  assert.equal(reviewTotals(statement, rows, account, true).blocking, true);
});

test("la concordance exige des preuves et le calcul ignore les cases cochées", () => {
  const complete = { ...statement, totals: { printedDebit: 200, printedCredit: 0 } };
  const rows = verifiedRows();
  const checked = reviewTotals(complete, rows, account, false);
  rows[0].verified = false;
  const unchecked = reviewTotals(complete, rows, account, false);
  assert.deepEqual([unchecked.retained, unchecked.debit, unchecked.credit], [checked.retained, checked.debit, checked.credit]);
  assert.deepEqual(bankAccountingStatus(unchecked), { differences: false, incomplete: false });
  assert.deepEqual(bankAccountingStatus(reviewTotals(statement, rows, account, false)), { differences: false, incomplete: true });
  assert.deepEqual(bankAccountingStatus(reviewTotals(complete, [editRow(rows[0], { amount: "1,50" }), rows[1]], account, false)),
    { differences: true, incomplete: false });
  assert.deepEqual(bankAccountingStatus(reviewTotals({ ...complete, opening: null }, rows, account, false)),
    { differences: false, incomplete: true });
  const uncertain = { ...complete, issues: [{ code: "AMBIGUOUS_OPERATION_ATTACHMENT", severity: "confirmation" }] };
  assert.deepEqual(bankAccountingStatus(reviewTotals(uncertain, rows, account, false)), { differences: false, incomplete: true });
});
