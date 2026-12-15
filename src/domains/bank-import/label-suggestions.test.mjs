import assert from "node:assert/strict";
import test from "node:test";

import { registerHooks } from "node:module";
import { canonicalCreditorIcs, creditorFromLabelKey, creditorLabelKey } from "./bank-label-preference.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === "./bank-label-preference" ? specifier + ".ts" : specifier, context);
  },
});
const { describeBankLabel, rememberLabel, suggestLabel } = await import("./label-suggestions.ts");

test("la persistance exige un ICS SEPA valide et ignore le code d’activité", () => {
  const ics = "DE98ZZZ09999999999";
  assert.equal(canonicalCreditorIcs("de98 abc 09999999999"), ics);
  assert.equal(canonicalCreditorIcs("DE97ZZZ09999999999"), null);
  const statement = "PRÉLÈVEMENT EUROPÉEN RÉF: FICTIF-2 DE: Atelier des Étoiles\nICS: DE98ABC09999999999";
  const first = suggestLabel(statement, "debit", parent, [], []);
  assert.equal(creditorFromLabelKey(first.key), ics);
  const stored = [{ dossierId: parent, key: creditorLabelKey(ics), label: "Abonnement fictif" }];
  assert.equal(suggestLabel(statement.replace("FICTIF-2", "FICTIF-3"), "debit", parent, stored, []).label, "Abonnement fictif");
  assert.notEqual(suggestLabel(statement, "debit", other, stored, []).origin, "preference");
  assert.equal(creditorFromLabelKey(suggestLabel(raw, "debit", parent, [], []).key), null);
});
import { editRow, isCorrected, reusableLabelKey, reviewTotals, rowsFrom, similarLabelRows } from "./preview-model.ts";

const parent = "dossier-fictif-a";
const other = "dossier-fictif-b";
const raw = "PRÉLÈVEMENT EUROPÉEN RÉF: EX-A DE: Atelier des Étoiles\nMOTIF: Facture 000101 MANDAT EX-M01";
const qualifier = (label, direction, preferences = [], history = []) => suggestLabel(label, direction, parent, preferences, history);

for (const [family, input, direction, name, label] of [
  ["prélèvement", raw, "debit", "Atelier des Étoiles", "Atelier des Étoiles"],
  ["virement reçu", "VIREMENT REÇU DONNEUR D’ORDRE : Maison Azur RÉF: SYN-42", "credit", "Maison Azur", "Maison Azur"],
  ["virement émis", "VIR EMIS DE: Compte source BÉNÉFICIAIRE: Jardin de Papier IBAN: SYN-55", "debit", "Jardin de Papier", "Jardin de Papier"],
  ["carte", "CARTE XX1111 14/02 Atelier Bleu REF: X01", "debit", "Atelier Bleu", "Atelier Bleu"],
  ["chèque", "CHÈQUE Nº 0099112", "debit", null, "Chèque"],
  ["retrait", "RETRAIT DAB 14/04 CARTE XY0123", "debit", null, "Retrait"],
  ["frais", "FRAIS BANCAIRES RÉF: TEST-001", "debit", null, "Frais bancaires"],
  ["motif", "VIR EMIS MOTIF: Réparation vélo", "debit", null, "Réparation vélo"],
]) {
  test("simplifie " + family + " sans incorporer les références", () => {
    const proposed = qualifier(input, direction);
    assert.equal(proposed.label, label);
    assert.equal(proposed.counterparty, name);
    assert.equal(proposed.origin, "simplified");
  });
}

test("clé indépendante de la casse, des accents, du motif et du mandat", () => {
  const alternate = "prlv sepa de : ATELIER  DES ETOILES\nmotif: autre MANDAT: SYN-2";
  assert.equal(describeBankLabel(alternate, "debit").key, describeBankLabel(raw, "debit").key);
  assert.notEqual(describeBankLabel(raw, "credit").key, describeBankLabel(raw, "debit").key);
});

test("l’ICS identifie le créancier sans inventer de nom", () => {
  const a = describeBankLabel("PRLV ICS: FR00ZZZ000001 MOTIF: Facture 012", "debit");
  const b = describeBankLabel("PRLV IDENTIFIANT CRÉANCIER SEPA: FR00ZZZ000001 CRÉANCIER: Atelier Bleu", "debit");
  assert.equal(a.key, b.key);
  assert.ok(a.key);
  assert.equal(a.counterparty, null);
});

test("n’invente aucun tiers avec des marqueurs contradictoires ou inconnus", () => {
  const ambiguous = qualifier("PRLV DE: Nom Fictif CRÉANCIER: Autre Nom", "debit");
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.origin, "original");
  assert.equal(ambiguous.key, null);
  const original = "OPÉRATION ABC 123456";
  assert.equal(qualifier(original, "credit").label, original);
  assert.equal(qualifier(original, "credit").origin, "original");
});

const classification = { officialCategoryId: "rubrique-officielle-fictive", label: "Rubrique fictive", precision: "Précision fictive" };
const fixture = (sourceId, journalLabel = "Atelier", extra = {}) => ({ dossierId: parent, sourceId, bankLabel: raw, direction: "debit", journalLabel, classification, ...extra });

test("deux lignes distinctes et concordantes permettent une suggestion historique et de rubrique", () => {
  const proposed = qualifier(raw, "debit", [], [fixture("un"), fixture("deux")]);
  assert.equal(proposed.origin, "history");
  assert.equal(proposed.label, "Atelier");
  assert.deepEqual(proposed.classification, classification);
});

test("un indice isolé, dupliqué ou seulement ressemblant ne suffit pas", () => {
  const entry = fixture("un");
  assert.equal(qualifier(raw, "debit", [], [entry, entry]).origin, "simplified");
  const near = "PRLV DE: Atelier des Étoiles du Sud";
  assert.equal(qualifier(raw, "debit", [], [fixture("a", "Proche", { bankLabel: near }), fixture("b", "Proche", { bankLabel: near })]).origin, "simplified");
});

test("un conflit de noms écarte l’historique, un conflit comptable écarte seulement la rubrique", () => {
  const conflict = qualifier(raw, "debit", [], [fixture("un"), fixture("deux", "Conflit")]);
  assert.equal(conflict.origin, "simplified");
  assert.equal(conflict.ambiguous, true);
  const categoryConflict = qualifier(raw, "debit", [], [
    fixture("un"), fixture("deux", "Atelier", { classification: { ...classification, precision: "Autre précision" } }),
  ]);
  assert.equal(categoryConflict.origin, "history");
  assert.equal(categoryConflict.classification, undefined);
});

test("la préférence explicite prime et reste cloisonnée par dossier", () => {
  const initial = qualifier(raw, "debit");
  const history = [fixture("un"), fixture("deux")];
  const outside = rememberLabel([], other, initial.key, "Autre dossier");
  assert.equal(qualifier(raw, "debit", outside, history).origin, "history");
  const saved = rememberLabel(outside, parent, initial.key, "Nom retenu");
  assert.equal(qualifier(raw, "debit", saved, history).label, "Nom retenu");
  assert.equal(qualifier(raw, "debit", saved, history).origin, "preference");
  assert.equal(suggestLabel(raw, "debit", "dossier-inconnu", saved, history).origin, "simplified");
  assert.equal(rememberLabel(saved, parent, initial.key, "Nouveau").length, 2);
});

test("personnaliser un libellé et le rétablir ne touche ni l’extraction ni les calculs", () => {
  const op = Object.freeze({ id: "p1-1", date: "2035-02-01", valueDate: "2035-02-02", label: raw,
    simplifiedLabel: null, references: Object.freeze(["SYN-001", "EX-M01"]), cents: 245, direction: "debit",
    origin: Object.freeze({ page: 1, source: "native", top: .1, left: .1, right: .9, bottom: .2 }), review: [] });
  const statement = { operations: [op, { ...op, id: "p1-2" }], issues: [], intermediate: [],
    totals: { printedDebit: 490, printedCredit: 0 }, opening: { cents: 1000 }, closing: { cents: 510 } };
  const rows = rowsFrom(statement, (source) => qualifier(source.label, source.direction));
  const personalized = editRow({ ...rows[0], verified: true }, { journalLabel: "Gestion A" });
  assert.equal(personalized.verified, false);
  assert.equal(isCorrected(personalized), false);
  assert.equal(personalized.source, op);
  assert.deepEqual(personalized.source.references, ["SYN-001", "EX-M01"]);
  assert.equal(personalized.date, op.date);
  assert.equal(personalized.valueDate, op.valueDate);
  assert.equal(personalized.amount, "2,45");
  assert.equal(personalized.direction, op.direction);
  assert.equal(similarLabelRows(rows, personalized).length, 1);
  assert.equal(similarLabelRows([rows[0], editRow(rows[1], { journalLabel: "Choix protégé" })], personalized).length, 0);
  assert.equal(reusableLabelKey(editRow(personalized, { label: "Correction OCR" })), null);
  const totalsBefore = reviewTotals(statement, rows, { bank: "SG", type: "checking" }, false);
  const totalsAfter = reviewTotals(statement, [personalized, rows[1]], { bank: "SG", type: "checking" }, false);
  assert.deepEqual(totalsAfter, totalsBefore);
  assert.equal(editRow(personalized, { journalLabel: personalized.suggestion.label }).journalLabel, rows[0].journalLabel);
});
