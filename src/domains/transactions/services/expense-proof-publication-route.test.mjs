import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";
import { transactionSchema } from "../schemas/transaction-schema.ts";

const requireModule = createRequire(import.meta.url);
const route = new URL("../../../app/api/dossiers/[protectedPersonId]/operations/depense-avec-justificatif/route.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(route, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const loadRoute = runInThisContext(`(function (require, module, exports) { ${outputText}\n })`, { filename: route.pathname });

const id = "e0120000-0000-4000-8300-000000000001";
const intent = {
  financialAccountId: id, transactionDate: "2026-11-30", transactionType: "expense", label: "Dépense fictive",
  amount: 1, categoryId: "", classificationPrecision: "", proofReference: "", comment: "",
};
const file = { mime: "application/pdf", size: 10_485_760, sha256: "a".repeat(64) };
const classification = { categoryId: null, officialCategoryId: null, classificationPrecision: null };
const dateError = "La date d’une opération réelle ne peut pas être future.";

function harness(publicationError) {
  const calls = [];
  const invalidations = [];
  const draft = {
    ...file, state: "reserved", expiresAt: "2026-12-01T00:29:00Z", storagePath: "fixture.pdf",
    intent: { ...intent, resolvedCategoryId: null, officialCategoryId: null, resolvedPrecision: null },
  };
  const imports = {
    "next/cache": { revalidatePath: (path) => invalidations.push(path) },
    "@/domains/protected-persons/services/authenticated-user": {
      getAuthenticatedUser: async () => ({ userId: id, supabase: { rpc } }),
    },
    "@/domains/transactions/errors": { isClosedPeriodError: () => false },
    "@/domains/transactions/schemas/transaction-schema": { transactionSchema },
    "@/domains/transactions/services/transaction-proof-file": { MAX_PROOF_FILE_SIZE: 10_485_760 },
    "@/domains/transactions/services/transaction-proof-verification": {
      readVerifiedProofCandidate: async () => ({
        admin: { rpc }, storageObjectId: id, storageObjectVersion: id,
        mimeType: file.mime, size: file.size, sha256: file.sha256,
      }),
    },
    "@/domains/transactions/services/transaction-service": {
      prepareTransactionCreation: async () => ({ classification }),
    },
  };
  async function rpc(name) {
    calls.push(name);
    if (name === "get_expense_proof_upload") return { data: draft, error: null };
    if (name === "attest_expense_proof_upload") return { data: true, error: null };
    if (name === "publish_expense_proof_upload") return { data: null, error: publicationError };
    assert.equal(name, "reserve_expense_proof_upload");
    return { data: { reservationId: id }, error: null };
  }
  const testModule = { exports: {} };
  loadRoute((name) => imports[name] ?? requireModule(name), testModule, testModule.exports);
  const post = (body) => testModule.exports.POST(
    new Request("https://example.test", { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ protectedPersonId: id }) },
  );
  return { calls, invalidations, post };
}

test("refuse demain avant toute réservation mais autorise la date UTC du jour", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-30T23:59:00Z") });
  const { calls, post } = harness();
  const reserve = { phase: "reserve", requestId: id, intent, file };
  const future = await post({ ...reserve, intent: { ...intent, transactionDate: "2026-12-01" } });
  assert.equal(future.status, 400);
  assert.deepEqual(await future.json(), { message: dateError });
  assert.deepEqual(calls, []);
  const current = await post(reserve);
  assert.equal(current.status, 200);
  assert.deepEqual(calls, ["reserve_expense_proof_upload"]);
});

test("traduit le refus de date PostgreSQL au moment de publier sans annoncer un succès", async ({ mock }) => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-30T23:59:00Z") });
  const { calls, invalidations, post } = harness({ code: "22007", message: "Erreur interne PostgreSQL" });
  const response = await post({ phase: "publish", reservationId: id });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { message: dateError });
  assert.deepEqual(calls, ["get_expense_proof_upload", "attest_expense_proof_upload", "publish_expense_proof_upload"]);
  assert.deepEqual(invalidations, []);
});
