import assert from "node:assert/strict";
import test from "node:test";
import { finishAuthorizedDossierErasure } from "./dossier-erasure-storage.ts";

const job = "69820100-0000-4000-8000-000000000001";
const token = "69820100-0000-4000-8000-000000000002";
const manifests = [
  { bucket: "bank-statements", path: "registered/statement.pdf" },
  { bucket: "transaction-proofs", path: "registered/proof.pdf" },
];

function fixture({ claim = { state: "claimed", token }, dropResponse = false, rejectInventory = false } = {}) {
  const calls = [];
  const inventory = [...manifests];
  let interrupted = false;
  const admin = {
    rpc: async (method, args) => {
      calls.push({ method, args });
      if (method === "claim_dossier_erasure_storage") return { data: claim };
      if (method === "list_dossier_erasure_storage") return { data: [...inventory], error: rejectInventory };
      return { data: true };
    },
    storage: {
      from: (bucket) => ({
        remove: async (paths) => {
          calls.push({ bucket, paths });
          for (const path of paths) {
            inventory.splice(inventory.findIndex(object => object.bucket === bucket && object.path === path), 1);
          }
          if (dropResponse && !interrupted) {
            interrupted = true;
            return { data: null, error: true };
          }
          return { data: paths.map(name => ({ name })), error: null };
        },
      }),
    },
  };
  return { admin, calls };
}

test("un refus SQL interdit tout appel Storage et libère seulement le bail", async () => {
  const { admin, calls } = fixture({ rejectInventory: true });
  await assert.rejects(finishAuthorizedDossierErasure(admin, job), /INVENTORY_FAILED/);
  assert.equal(calls.some(call => call.paths), false);
  assert.deepEqual(calls.at(-1), { method: "finish_dossier_erasure_storage", args: { p_job: job, p_token: token, p_complete: false } });
});

test("une réponse Storage perdue se reprend à l’inventaire sans répéter le retrait", async () => {
  const { admin, calls } = fixture({ dropResponse: true });
  await assert.rejects(finishAuthorizedDossierErasure(admin, job), /STORAGE_UNCONFIRMED/);
  assert.equal(calls.at(-1).args.p_complete, false);
  assert.equal(await finishAuthorizedDossierErasure(admin, job), "completed");
  assert.deepEqual(calls.filter(call => call.paths), manifests.map(({ bucket, path }) => ({ bucket, paths: [path] })));
  assert.equal(calls.at(-1).args.p_complete, true);
});

test("une exécution limitée ne ferme pas un inventaire inachevé", async () => {
  const { admin, calls } = fixture();
  assert.equal(await finishAuthorizedDossierErasure(admin, job, 1), "incomplete");
  assert.equal(calls.filter(call => call.paths).length, 1);
  assert.equal(calls.at(-1).args.p_complete, false);
});

test("un retrait déjà terminé ou pris par un autre worker ne contacte pas Storage", async () => {
  for (const [state, expected] of [["done", "already_completed"], ["busy", "busy"]]) {
    const { admin, calls } = fixture({ claim: { state } });
    assert.equal(await finishAuthorizedDossierErasure(admin, job), expected);
    assert.deepEqual(calls, [{ method: "claim_dossier_erasure_storage", args: { p_job: job } }]);
  }
});
