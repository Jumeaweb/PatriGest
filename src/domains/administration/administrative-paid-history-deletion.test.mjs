import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

const requireModule = createRequire(import.meta.url);
const file = new URL("./services/administration-service.ts", import.meta.url);
const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const loadService = runInThisContext(`(function (require, exports) { ${outputText}\n })`);

function fixture({ dependencies = () => ({ data: [], error: null }), authError = null } = {}) {
  const calls = [];
  const user = { id: "fixture", email: "fixture@example.test" };
  const from = (table) => {
    const query = {
      select: () => query, in: () => query, eq: () => query, or: () => query,
      ilike: () => query, is: () => query, gt: () => query, limit: () => query,
      maybeSingle: async () => ({ data: table === "platform_administrators" ? { user_id: "admin" } : null }),
      then: (resolve, reject) => Promise.resolve({ data: [], error: null }).then(resolve, reject),
    };
    return query;
  };
  const session = {
    from,
    auth: { getClaims: async () => ({ data: { claims: { sub: "admin" } } }) },
    rpc: async (name, args) => {
      if (name !== "list_administrative_user_paid_history_dependencies") return { data: [], error: null };
      calls.push(args.p_user_ids);
      return dependencies();
    },
  };
  const admin = { from, auth: { admin: {
    listUsers: async () => ({ data: { users: [user], lastPage: 1, total: 1 }, error: null }),
    getUserById: async () => ({ data: { user }, error: null }),
    deleteUser: async (id) => { calls.push(id); return { error: authError }; },
  } } };
  const imports = {
    "server-only": {},
    "@/lib/supabase/server": { createClient: async () => session },
    "@/lib/supabase/admin": { createAdminClient: () => admin },
    "../registration-email": {},
    "./registration-rejection-notification-service": {},
    "../administrative-account-deletion-durable-availability": { isAdminAccountDeletionDurableNeutralizationEnabled: () => false },
    "../administrative-account-deletion-durable": {},
  };
  const service = {};
  loadService((name) => Object.hasOwn(imports, name) ? imports[name] : requireModule(name), service);
  return { ...service, calls };
}

const request = { attemptId: "fixture-attempt", reason: "Compte de test" };
const paid = { data: [{ user_id: "fixture" }], error: null };

test("l’historique payé bloque le bouton et est revérifié avant tout appel à Auth", async () => {
  const service = fixture({ dependencies: () => paid });
  const { users: [user] } = await service.getPlatformUsers();
  assert.equal(user.canDelete, false);
  assert.match(user.deletionBlockReasons.join(" "), /Une période payée/);
  await assert.rejects(service.deletePlatformUser("fixture", request), /Une période payée/);
  assert.deepEqual(service.calls, [["fixture"], ["fixture"]]);
});

test("une vérification indisponible bloque la suppression sans appeler Auth", async () => {
  const service = fixture({ dependencies: () => ({ data: null, error: { code: "PGRST202" } }) });
  assert.equal((await service.getPlatformUsers()).users[0].canDelete, false);
  await assert.rejects(service.deletePlatformUser("fixture", request), /Impossible de vérifier l’historique/);
  assert.deepEqual(service.calls, [["fixture"], ["fixture"]]);
});

test("la suppression ordinaire reste accessible pour un compte sans cette dépendance", async () => {
  const service = fixture();
  assert.equal((await service.getPlatformUsers()).users[0].canDelete, true);
  assert.equal((await service.deletePlatformUser("fixture", request)).accountDeleted, true);
  assert.deepEqual(service.calls, [["fixture"], ["fixture"], "fixture"]);
});

test("une période enregistrée entre le précontrôle et le refus Auth est expliquée", async () => {
  let checks = 0;
  const service = fixture({
    dependencies: () => checks++ === 0 ? { data: [], error: null } : paid,
    authError: { message: "Internal database details" },
  });
  await assert.rejects(service.deletePlatformUser("fixture", request), /Une période payée/);
  assert.deepEqual(service.calls, [["fixture"], "fixture", ["fixture"]]);
});
