import assert from "node:assert/strict";
import test from "node:test";
import { exactTransactionProofRemoval, retireTransactionProof } from "./transaction-proof-retirement.ts";

const personId = "99600000-0000-4000-8100-000000000001";
const id = "99600000-0000-4000-8900-000000000001";
const objectId = "99600000-0000-4000-8700-000000000001";
const path = "fixture/old-proof";
const version = "object-v1";

function harness({ blocked = false, storageVersion = version, loseConfirmation = false } = {}) {
  const record = { present: true, completed: false, started: false, removes: 0 };
  const admin = {
    async rpc(name, args) {
      assert.equal(name, "reconcile_transaction_proof_retirement");
      assert.equal(args.p_protected_person_id, personId);
      assert.equal(args.p_id, id);
      assert.equal(args.p_by_operation, false);
      if (blocked) return { error: { code: "P4S05" } };
      if (record.completed) return { data: { state: "completed" } };
      if (args.p_confirm) {
        assert.ok(record.started && !record.present);
        if (loseConfirmation) {
          loseConfirmation = false;
          return { error: { code: "connection_lost" } };
        }
        record.completed = true;
        return { data: { state: "completed" } };
      }
      record.started = true;
      return { data: { state: record.present ? "ready" : "absent", path, objectId, version } };
    },
    storage: {
      from(bucket) {
        assert.equal(bucket, "transaction-proofs");
        return { info: async (target) => {
          assert.equal(target, path);
          return { data: { id: objectId, version: storageVersion }, error: null };
        } };
      },
    },
  };
  const run = () => retireTransactionProof({
    admin, personId, id, byOperation: false,
    async removeExact(target, targetVersion) {
      assert.deepEqual([target, targetVersion], [path, version]);
      record.removes++;
      record.present = false;
    },
  });
  return { run, record };
}

test("retire une seule version éligible et le rejeu ne retire rien", async () => {
  const { run, record } = harness();
  await run();
  await run();
  assert.deepEqual(record, { present: false, completed: true, started: true, removes: 1 });
});

test("un refus SQL ou une version Storage différente empêche toute suppression", async () => {
  const blocked = harness({ blocked: true });
  await assert.rejects(blocked.run, /retrait/);
  const mismatch = harness({ storageVersion: "changed-version" });
  await assert.rejects(mismatch.run, /a changé/);
  assert.equal(blocked.record.removes, 0);
  assert.equal(mismatch.record.removes, 0);
});

test("reprend après perte de la confirmation SQL sans second retrait", async () => {
  const { run, record } = harness({ loseConfirmation: true });
  await assert.rejects(run, /confirmé/);
  assert.deepEqual(record, { present: false, completed: false, started: true, removes: 1 });
  await run();
  assert.deepEqual(record, { present: false, completed: true, started: true, removes: 1 });
});

test("l’API reçoit la version exacte, y compris si Storage ne la prend pas en charge", async ({ mock }) => {
  const fetchMock = mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.pathname, "/storage/v1/object/transaction-proofs");
    assert.equal(init.method, "DELETE");
    assert.deepEqual(JSON.parse(init.body), { prefixes: [{ path, versionId: version }] });
    return new Response(null, { status: 400 });
  });
  await assert.rejects(exactTransactionProofRemoval("https://example.test", "fixture")(path, version), /Storage/);
  assert.equal(fetchMock.mock.callCount(), 1);
});
