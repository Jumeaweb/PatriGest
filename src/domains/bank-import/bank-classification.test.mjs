import assert from "node:assert/strict";
import test from "node:test";
import { matchesPreferenceSearch } from "./preference-presentation.ts";
import { classificationIssue, proposeBankClassification, selectableBankCategories, validBankClassification } from "./bank-classification.ts";
import { creditorFromLabelKey, normalizeCreditorName } from "./bank-label-preference.ts";

const ics = "DE98ZZZ09999999999";
const expense = { id: "expense", active: true, is_system: true, owner_id: null, official_code: "D1",
  official_category_id: null, usage: "expense", requires_precision: false };
const other = { ...expense, id: "other", requires_precision: true };
const categories = [expense, other];
const historical = { identityVersion: 1, dossierId: "a", operationId: "one", creditorIcs: ics, ordinary: true,
  cancelled: false, categoryId: expense.id, precision: "" };
const second = { ...historical, operationId: "two" };
const propose = (history, preferences = [], identity = ics) => proposeBankClassification("a", identity, categories, preferences, history);

test("sélection des seules rubriques officielles terminales actives et compatibles", () => {
  assert.deepEqual(selectableBankCategories([expense, { ...expense, active: false }, { ...expense, usage: "income" },
    { ...expense, is_system: false }, { ...expense, official_category_id: "parent" }], "debit"), [expense]);
  assert.equal(validBankClassification({ categoryId: other.id, precision: "" }, categories), false);
  assert.equal(validBankClassification({ categoryId: other.id, precision: "Service fictif" }, categories), true);
  assert.equal(validBankClassification({ categoryId: expense.id, precision: "Surplus" }, categories), false);
});

test("les blocages de saisie distinguent rubrique absente, précision requise et incompatibilité", () => {
  assert.match(classificationIssue({ categoryId: "", precision: "" }, categories), /Sélectionnez une rubrique/);
  assert.match(classificationIssue({ categoryId: other.id, precision: "  " }, categories), /précision obligatoire/);
  assert.match(classificationIssue({ categoryId: "inactive", precision: "" }, categories), /rubrique active/);
  assert.equal(classificationIssue({ categoryId: other.id, precision: "Détail" }, categories), null);
});

test("la recherche du nom ignore la casse et les accents, sans modifier l’identité", () => {
  assert.equal(normalizeCreditorName(" Atelier  des Planètes "), "Atelier des Planètes");
  assert.equal(normalizeCreditorName("123"), undefined);
  assert.equal(matchesPreferenceSearch("atelier des planetes", "Entretien", ics, "Atelier des Planètes"), true);
  assert.equal(matchesPreferenceSearch("ATÉLIER", "Libellé personnalisé", ics, null), false);
  assert.equal(matchesPreferenceSearch(ics.toLowerCase(), null, ics), true);
  assert.equal(propose([], [{ creditorIcs: "autre", creditorName: "Atelier des Planètes", categoryId: expense.id, precision: "" }]).proposal, undefined);
});

test("la préférence valide prime sur deux écritures concordantes", () => {
  const preference = { categoryId: other.id, precision: "Détail", creditorIcs: ics };
  const proposal = propose([historical, second], [preference]);
  assert.equal(proposal.origin, "Classification mémorisée");
  assert.deepEqual(proposal.proposal, preference);
  assert.equal(propose([], [{ ...preference, categoryId: "inactive" }]).invalidPreference, true);
});

test("deux écritures distinctes attestées sont nécessaires", () => {
  assert.equal(propose([historical, second]).origin, "Historique du dossier");
  for (const changes of [{ operationId: "one" }, { ordinary: false }, { cancelled: true }, { dossierId: "b" },
    { identityVersion: 2 }, { creditorIcs: "autre" }]) {
    assert.equal(propose([historical, { ...second, ...changes }]).proposal, undefined);
  }
  assert.equal(propose([historical, second], [], null).proposal, undefined);
  assert.equal(creditorFromLabelKey(JSON.stringify(["sepa","debit","party:MÊME LIBELLÉ"])), null);
});

test("l’historique divergent affiche ses choix sans en imposer un", () => {
  const result = propose([historical, { ...second, categoryId: other.id, precision: "Détail" }]);
  assert.equal(result.proposal, undefined);
  assert.deepEqual(result.alternatives, [{ categoryId: expense.id, precision: "" }, { categoryId: other.id, precision: "Détail" }]);
});
