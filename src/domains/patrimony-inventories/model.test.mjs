import assert from "node:assert/strict";
import test from "node:test";
import { inventoryIssueTarget } from "./inventory-issue-target.ts";
import { formatInventoryAmountInput, getInventoryTotals, isInventoryValueAdjusted, parseInventoryAmount } from "./model.ts";

test("zéro, absence et non-applicable ne rendent pas le total partiel", () => {
  assert.deepEqual(getInventoryTotals([
    { section: "accounts", value_state: "known", amount: 0 },
    { section: "property", value_state: "absent", amount: null },
    { section: "other", value_state: "known", amount: 100.25, share_percent: 50 },
    { section: "debts", value_state: "not_applicable", amount: null },
  ]), { assets: 5013, debts: 0, net: 5013, partial: false });
});

test("inconnu et présence incertaine sont signalés avec les seuls montants connus", () => {
  assert.deepEqual(getInventoryTotals([
    { section: "accounts", value_state: "known", amount: 100 },
    { section: "property", value_state: "unknown", amount: null },
    { section: "debts", value_state: "known", presence_uncertain: true, amount: 69.50 },
  ]), { assets: 10000, debts: 6950, net: 3050, partial: true });
});

test("les champs monétaires acceptent la virgule française et distinguent zéro et inconnu", () => {
  assert.equal(parseInventoryAmount("1\u202f234,56"), 1234.56);
  assert.equal(parseInventoryAmount("-80.45"), -80.45);
  assert.equal(parseInventoryAmount("0,00"), 0);
  assert.equal(parseInventoryAmount(""), null);
  assert.equal(parseInventoryAmount("0,"), undefined);
  assert.equal(parseInventoryAmount("1,234"), undefined);
  assert.equal(formatInventoryAmountInput(850), "850,00");
});

test("une présence confirmée ne rend plus le total partiel", () => {
  const item = { section: "other", value_state: "known", amount: 25, presence_uncertain: true };
  assert.equal(getInventoryTotals([item]).partial, true);
  assert.equal(getInventoryTotals([{ ...item, presence_confirmed_at: "2026-12-17T10:00:00Z" }]).partial, false);
});

test("l’ajustement d’un montant conserve sa distinction avec le montant source", () => {
  const source = { source_key: "account:x", edited_at: "2026-12-17", amount: 850, valued_on: "2026-02-01",
    source_amount: 800, source_valued_on: "2026-02-01" };
  assert.equal(isInventoryValueAdjusted(source), true);
  assert.equal(isInventoryValueAdjusted({ ...source, amount: 800 }), false);
});

test("les points de revue ciblent les champs et leurs détails", () => {
  assert.deepEqual(inventoryIssueTarget({ label: "Budget prévisionnel à joindre", blocking: false }),
    { id: "formalites-inventaire", field: "[name=budget]" });
  assert.deepEqual(inventoryIssueTarget({ label: "Provenance ou motif de la correction à préciser", lineId: "x", blocking: false }),
    { id: "ligne-x", field: "[name=note]", details: true });
  assert.equal(inventoryIssueTarget({ label: "Une date de valorisation est incohérente.", lineId: "y", blocking: true }).id, "ligne-y");
});
