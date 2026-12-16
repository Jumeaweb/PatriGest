import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("./") && !/\.[a-z]+$/i.test(specifier)) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const { classifyImportedOccurrences, importSource, prepareBankImport } = await import("./atomic-bank-import.ts");
const { rowsFrom } = await import("./preview-model.ts");
hooks.deregister();

const origin = { page: 1, top: .2, left: .1 };
const source = { date: "2025-02-01", valueDate: "2025-02-01", label: "Créancier fictif", direction: "debit", cents: 100, origin };
const transactionId = "c8000000-0000-4000-8000-000000000001";
const recorded = (operation) => ({ ...importSource(operation, null), transactionId, cancelled: true });

test("deux lignes identiques restent distinctes sans dépendre de leur identifiant d’extraction ou de leur ordre", () => {
  const other = { ...source, origin: { ...origin, top: .4 } };
  const rows = [{ id: "lu-en-premier", source: other }, { id: "lu-en-second", source }];
  const findings = classifyImportedOccurrences(rows, new Map(), { importedOccurrences: [recorded(source)] });
  assert.notEqual(importSource(other, null).key, importSource(source, null).key);
  assert.equal(findings.has("lu-en-premier"), false);
  assert.equal(findings.get("lu-en-second").certainId, transactionId);
  assert.match(findings.get("lu-en-second").reason, /annulée/);
});

test("une modification OCR d’une occurrence déjà traitée bloque sa réutilisation", () => {
  const rows = [{ id: "autre-identifiant", source: { ...source, label: "Créancier F1ctif" } }];
  const findings = classifyImportedOccurrences(rows, new Map(), { importedOccurrences: [recorded(source)] });
  assert.equal(findings.get("autre-identifiant").state, "blocked");
});

test("une occurrence ajoutée manuellement reste identifiable après réouverture et conserve les verrous", () => {
  const row = { id: "manuel", date: source.date, valueDate: source.valueDate, label: source.label, amount: "1,00", direction: "debit" };
  const occurrence = { ...recorded(source), key: "m:31000000:0:0" };
  const context = { importedOccurrences: [occurrence] };
  assert.equal(classifyImportedOccurrences([row], new Map(), context).get(row.id).certainId, transactionId);
  const blocked = { state: "blocked", candidates: [], reason: "Période verrouillée" };
  assert.equal(classifyImportedOccurrences([row], new Map([[row.id, blocked]]), context).get(row.id), blocked);
});

const fullyProcessed = "Toutes les opérations de ce relevé ont déjà été traitées. Aucune opération à importer.";
const needsReview = "Terminez la vérification des lignes et des contrôles bancaires.";
const firstOperation = { ...source, id: "premiere", simplifiedLabel: "Créancier fictif" };
const secondOperation = { ...firstOperation, id: "seconde", origin: { ...origin, top: .4 } };
const account = { name: "Compte fictif", bank: "SG", type: "checking", reference: "00000000001" };

function reviewedStatement(previouslyImported = [firstOperation, secondOperation]) {
  const statement = {
    accountIdentifier: account.reference,
    accountType: "current",
    period: { start: "2025-02-01", end: "2025-02-28" },
    opening: { cents: 1000 },
    closing: { cents: 800 },
    totals: { printedDebit: 200, printedCredit: 0 },
    operations: [firstOperation, secondOperation],
    intermediate: [],
    issues: [],
  };
  const rows = rowsFrom(statement);
  const context = { importedOccurrences: previouslyImported.map(recorded) };
  const findings = classifyImportedOccurrences(rows, new Map(rows.map(({ id }) => [id, {
    state: "new", candidates: [],
  }])), context);
  return {
    statement, account, rows, accepted: false, sha256: "a".repeat(64), findings, decisions: new Map(),
    choices: new Map(), categories: [], dossierId: "fictif", preferences: [], history: [], context,
  };
}

test("un relevé entièrement traité explique qu’il ne reste rien à importer, dès la nouvelle lecture", () => {
  const args = reviewedStatement();
  assert.ok(args.rows.every((row) => !row.verified));
  assert.deepEqual(prepareBankImport(args), { reason: fullyProcessed, payload: null, unclassified: 0 });
});

test("un relevé partiel reste importable après vérification des opérations restantes", () => {
  const args = reviewedStatement([firstOperation]);
  args.rows.forEach((row) => { row.verified = true; });
  const result = prepareBankImport(args);
  assert.equal(result.reason, null);
  assert.deepEqual(result.payload.rows.map(({ mode }) => mode), ["known", "import"]);
});

test("la non-sélection volontaire conserve le motif existant", () => {
  const args = reviewedStatement([firstOperation]);
  args.rows.forEach((row) => { row.verified = true; });
  args.decisions.set(secondOperation.id, { kind: "omit" });
  assert.equal(prepareBankImport(args).reason, "Aucune opération nouvelle n’est sélectionnée.");
});

test("un doublon en attente conserve son motif bloquant", () => {
  const args = reviewedStatement([firstOperation]);
  args.rows.forEach((row) => { row.verified = true; });
  args.findings.set(secondOperation.id, { state: "potential", candidates: [] });
  assert.equal(prepareBankImport(args).reason, "Résolvez tous les doublons potentiels avant l’import.");
});

test("une opération bloquée conserve son motif même si une autre est déjà traitée", () => {
  const args = reviewedStatement();
  args.rows.forEach((row) => { row.verified = true; });
  args.findings.set(secondOperation.id, { state: "blocked", candidates: [] });
  assert.equal(prepareBankImport(args).reason, "Une opération est bloquée ou la comparaison manque.");
});

test("une nouvelle opération non vérifiée conserve le message de relecture", () => {
  const args = reviewedStatement([firstOperation]);
  assert.equal(prepareBankImport(args).reason, needsReview);
});

test("un écart bancaire ou un avertissement non confirmé prime même si tout est reconnu", () => {
  const args = reviewedStatement();
  args.statement.closing.cents = 799;
  assert.equal(prepareBankImport(args).reason, needsReview);
  args.statement.closing.cents = 800;
  args.statement.totals.printedDebit = null;
  assert.equal(prepareBankImport(args).reason, needsReview);
});

test("une occurrence historique absente ne permet pas de déclarer le relevé entièrement traité", () => {
  const args = reviewedStatement();
  args.rows.pop();
  args.rows[0].verified = true;
  args.statement.closing.cents = 900;
  args.statement.totals.printedDebit = 100;
  assert.equal(prepareBankImport(args).reason, "Les occurrences diffèrent de la lecture précédente et doivent être vérifiées.");
});

test("le PDF seul prépare les occurrences connues sans activer un import vide", () => {
  const args = reviewedStatement();
  assert.equal(prepareBankImport(args).payload, null);
  const document = prepareBankImport(args, true);
  assert.deepEqual(document.payload.rows.map(({ mode, verified }) => [mode, verified]),
    [["known", true], ["known", true]]);
  assert.ok(args.rows.every((row) => !row.verified));
});

test("le PDF seul ne contourne ni une occurrence restante ni un contrôle bancaire", () => {
  const partial = reviewedStatement([firstOperation]);
  partial.rows.forEach((row) => { row.verified = true; });
  partial.decisions.set(secondOperation.id, { kind: "omit" });
  assert.equal(prepareBankImport(partial, true).payload, null);
  const complete = reviewedStatement();
  complete.statement.closing.cents = 799;
  assert.equal(prepareBankImport(complete, true).reason, needsReview);
});

test("la validation d'une seule ligne ignore le doublon non sélectionné et les écarts du relevé", () => {
  const args = reviewedStatement([]);
  args.statement.closing = null;
  args.statement.totals.printedDebit = 5000;
  args.rows[0].verified = true;
  args.findings.set(secondOperation.id, { state: "potential", candidates: [] });
  const result = prepareBankImport(args, false, true);
  assert.equal(result.reason, null);
  assert.equal(result.payload.reviewMode, "selection");
  assert.equal(result.payload.closing, null);
  assert.deepEqual(result.payload.rows.map(({ mode, verified }) => [mode, verified]), [["import", true], ["omit", false]]);
  assert.equal(result.payload.rows[1].source[2], 100);
});

test("une ligne invalide non cochée ne bloque pas une autre ligne vérifiée", () => {
  const args = reviewedStatement([]);
  args.rows[0].verified = true;
  args.rows[1].date = "";
  args.rows[1].amount = "invalide";
  args.findings.set(secondOperation.id, { state: "blocked", candidates: [] });
  const result = prepareBankImport(args, false, true);
  assert.equal(result.payload.rows[1].mode, "omit");
  assert.equal(result.payload.rows[1].cents, null);
});

test("une deuxième lecture incomplète reprend la sélection avec une occurrence déjà traitée", () => {
  const args = reviewedStatement([firstOperation]);
  args.statement.closing = null;
  args.rows[1].verified = true;
  assert.deepEqual(prepareBankImport(args, false, true).payload.rows.map(({ mode }) => mode), ["known", "import"]);
  args.findings.set(firstOperation.id, { state: "blocked", candidates: [] });
  assert.match(prepareBankImport(args, false, true).reason, /lecture d’une occurrence déjà traitée/);
});

test("chaque prérequis d'import manquant est expliqué sans produire de brouillon", () => {
  const cases = [
    [(a) => { a.statement.accountIdentifier = null; }, /compte bancaire n’a pas pu être identifié/],
    [(a) => { a.account = { ...a.account, reference: "00000000002" }; }, /référence bancaire.*ne concorde pas/],
    [(a) => { a.statement.period = null; }, /période du relevé n’a pas pu être identifiée/],
    [(a) => { a.statement.issues = [{ code: "PERIOD_MISMATCH" }]; }, /se contredisent/],
    [(a) => { a.sha256 = undefined; }, /empreinte du PDF est indisponible/],
    [(a) => { a.context = null; }, /comparaison avec le journal n’a pas pu être terminée/],
  ];
  for (const [change, message] of cases) {
    const args = reviewedStatement();
    change(args);
    const result = prepareBankImport(args, false, true);
    assert.equal(result.payload, null);
    assert.match(result.reason, message);
  }
});

test("une référence absente dans PatriGest empêche de préparer l’import malgré un PDF connu", () => {
  const args = reviewedStatement([]);
  args.account = { ...args.account, reference: null };
  args.context.knownFile = true;
  args.rows[0].verified = true;
  for (const pdfOnly of [false, true]) {
    const result = prepareBankImport(args, pdfOnly, true);
    assert.equal(result.payload, null);
    assert.match(result.reason, /Aucune référence bancaire n’est enregistrée/);
  }
});
