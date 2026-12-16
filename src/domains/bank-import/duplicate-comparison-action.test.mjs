import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const stub = "data:text/javascript,export async function getAuthenticatedUser(){return globalThis.duplicateAuth()}";
registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier === "@/domains/protected-persons/services/authenticated-user" ? stub
      : specifier === "./bank-import-availability" ? specifier + ".ts" : specifier;
    return nextResolve(target, context);
  },
});
const { bankDuplicateComparisonAction } = await import("./duplicate-comparison-action.ts");
const dossier = "c5310000-0000-4000-8000-000000000001";
const account = "c5320000-0000-4000-8000-000000000001";
const other = "c5320000-0000-4000-8000-000000000002";
const period = { start: "2035-02-01", end: "2035-02-28", sha256: "a".repeat(64) };

function authenticated({ manage = true, accountDossier = dossier, transactionError = false, knownFile = false } = {}) {
  const calls = [];
  globalThis.duplicateAuth = async () => ({ supabase: {
    rpc(name, args) {
      calls.push(["rpc", name, args.person_id]);
      return Promise.resolve({ data: name === "can_manage_protected_person" && manage && args.person_id === dossier });
    },
    from(table) {
      const statements = [];
      calls.push([table, statements]);
      const query = {
        then(resolve) {
          const eq = (key, value) => statements.some(([method, field, filter]) => method === "eq" && field === key && filter === value);
          const data = table === "protected_persons" ? { status: "active", archived_at: null }
            : table === "bank_import_manifests" ? null
            : table === "bank_statement_document_versions" && knownFile ? [{ id: "version-test" }]
            : table === "financial_accounts" ? eq("id", account) && eq("protected_person_id", accountDossier)
              ? { status: "active", account_type: "checking", initial_balance_date: "2034-01-01", opening_date: null, closing_date: null } : null
              : table === "transactions" ? [{
                id: "history-a", transaction_date: "2035-02-03", transaction_type: "transfer_out", amount: 2520.3,
                label: "Fictif", cancelled_at: "2035-02-04", accounting_nature: "capital_movement",
              }] : [];
          return Promise.resolve({ data, error: table === "transactions" && transactionError ? new Error("fiction") : null }).then(resolve);
        },
      };
      for (const method of ["select", "eq", "lte", "gte", "not", "is", "order", "limit", "range", "maybeSingle"]) {
        query[method] = (...args) => { statements.push([method, ...args]); return query; };
      }
      return query;
    },
  } });
  return calls;
}

process.env.NODE_ENV = "development";
process.env.PAT_IMPORT_PREVIEW = "1";

test("un utilisateur sans droit de gestion ou ciblant un autre dossier n’accède à aucune table du journal", async () => {
  const refused = authenticated({ manage: false });
  assert.equal((await bankDuplicateComparisonAction(dossier, account, period)).ok, false);
  assert.deepEqual(refused.map(([method]) => method), ["rpc"]);
  const foreign = authenticated();
  assert.equal((await bankDuplicateComparisonAction(other, account, period)).ok, false);
  assert.deepEqual(foreign.map(([method]) => method), ["rpc"]);
});

test("le compte est vérifié dans le dossier avant toute comparaison", async () => {
  for (const [fixture, requestedId] of [[{ accountDossier: other }, account], [{}, other]]) {
    const calls = authenticated(fixture);
    assert.equal((await bankDuplicateComparisonAction(dossier, requestedId, period)).ok, false);
    assert.deepEqual(calls.map(([method]) => method), ["rpc", "protected_persons", "financial_accounts"]);
    assert.ok(calls[2][1].some((entry) => entry.join(":") === "eq:protected_person_id:" + dossier));
  }
});

test("les transactions, les relevés et leurs empreintes sont filtrés au bon compte", async () => {
  const calls = authenticated();
  const result = await bankDuplicateComparisonAction(dossier, account, period);
  assert.equal(result.ok, true);
  assert.deepEqual(result.context.operations, [{
    id: "history-a", date: "2035-02-03", direction: "debit", cents: 252030, label: "Fictif", cancelled: true, transfer: true, capital: true,
  }]);
  assert.ok(calls.filter(([table]) => table === "bank_statements").every(([, args]) => args.some((a) => a.join(":") === "eq:financial_account_id:" + account)));
  const evidence = calls.find(([table]) => table === "bank_statement_document_versions")[1];
  assert.ok(evidence.some((entry) => entry.join(":") === "eq:bank_statements.financial_account_id:" + account));
  assert.ok(evidence.some((entry) => entry.join(":") === "eq:integrity_status:verified"));
  const projected = calls.find(([table]) => table === "transactions")[1];
  assert.ok(projected.some((entry) => entry.join(":") === "eq:financial_account_id:" + account));
  assert.ok(projected.some((entry) => entry.join(":") === "gte:transaction_date:" + period.start));
  assert.ok(projected.some((entry) => entry.join(":") === "lte:transaction_date:" + period.end));
  assert.ok(!projected[0][1].includes("proof_reference"));
});

test("une fenêtre invalide, une erreur historique ou un appel de production sans activation ne donnent aucun résultat vert", async () => {
  const calls = authenticated({ transactionError: true });
  assert.equal((await bankDuplicateComparisonAction(dossier, account, { ...period, end: "2037-01-01" })).ok, false);
  assert.equal(calls.length, 0);
  assert.equal((await bankDuplicateComparisonAction(dossier, account, period)).ok, false);
  const production = authenticated();
  process.env.NODE_ENV = "production";
  try {
    assert.equal((await bankDuplicateComparisonAction(dossier, account, period)).ok, false);
    assert.equal(production.length, 0);
  } finally { process.env.NODE_ENV = "development"; }
});

test("l’activation en production conserve la vérification des droits et recherche les occurrences déjà traitées", async () => {
  const previous = process.env.PAT_BANK_IMPORT_ENABLED;
  process.env.NODE_ENV = "production";
  process.env.PAT_BANK_IMPORT_ENABLED = "1";
  try {
    const refused = authenticated({ manage: false });
    assert.equal((await bankDuplicateComparisonAction(dossier, account, period)).ok, false);
    assert.deepEqual(refused.map(([method]) => method), ["rpc"]);
    const allowed = authenticated();
    assert.equal((await bankDuplicateComparisonAction(dossier, account, period)).ok, true);
    const manifest = allowed.find(([table]) => table === "bank_import_manifests");
    assert.ok(manifest);
    assert.ok(manifest[1].some((entry) => entry.join(":") === "eq:financial_account_id:" + account));
  } finally {
    process.env.NODE_ENV = "development";
    if (previous === undefined) delete process.env.PAT_BANK_IMPORT_ENABLED;
    else process.env.PAT_BANK_IMPORT_ENABLED = previous;
  }
});

test("le SHA-256 seul reconnaît une version vérifiée sans consulter le journal ni exiger une période OCR", async () => {
  const calls = authenticated({ knownFile: true });
  const result = await bankDuplicateComparisonAction(dossier, account, { fileOnly: true, sha256: period.sha256 });
  assert.deepEqual(result, { ok: true, knownFile: true });
  assert.deepEqual(calls.map(([table]) => table), ["rpc", "protected_persons", "financial_accounts", "bank_statement_document_versions"]);
  const evidence = calls.at(-1)[1];
  assert.ok(evidence.some((entry) => entry.join(":") === "eq:bank_statements.financial_account_id:" + account));
  assert.ok(evidence.some((entry) => entry.join(":") === "eq:sha256:" + period.sha256));
  assert.ok(evidence.some((entry) => entry.join(":") === "eq:integrity_status:verified"));
  assert.ok(!evidence.some((entry) => entry.join(":").includes("active")));
});

test("l’empreinte seule respecte les droits, le dossier et les fichiers non attestés", async () => {
  const request = { fileOnly: true, sha256: period.sha256 };
  const refused = authenticated({ manage: false, knownFile: true });
  assert.equal((await bankDuplicateComparisonAction(dossier, account, request)).ok, false);
  assert.deepEqual(refused.map(([method]) => method), ["rpc"]);
  const foreign = authenticated({ knownFile: true });
  assert.equal((await bankDuplicateComparisonAction(dossier, other, request)).ok, false);
  assert.ok(!foreign.some(([table]) => table === "bank_statement_document_versions"));
  authenticated();
  assert.deepEqual(await bankDuplicateComparisonAction(dossier, account, request), { ok: true, knownFile: false });
});
