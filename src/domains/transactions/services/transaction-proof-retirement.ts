import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

const target = { path: z.string().min(1), objectId: z.uuid(), version: z.string().min(1) };
const receipt = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), ...target }),
  z.object({ state: z.literal("absent"), ...target }),
  z.object({ state: z.literal("completed") }),
]);

export async function retireTransactionProof(input: {
  admin: SupabaseClient<Database>;
  personId: string;
  id: string;
  byOperation: boolean;
  removeExact: (path: string, version: string) => Promise<void>;
}) {
  const { admin, personId, id, byOperation, removeExact } = input;
  const reconcile = async (confirm: boolean) => {
    const result = await admin.rpc("reconcile_transaction_proof_retirement", {
      p_protected_person_id: personId, p_id: id, p_by_operation: byOperation, p_confirm: confirm,
    });
    if (result.error) throw new Error("Le retrait du justificatif n’a pas pu être confirmé.");
    return receipt.parse(result.data);
  };
  const claim = await reconcile(false);
  if (claim.state === "completed") return;
  if (claim.state === "ready") {
    const info = await admin.storage.from("transaction-proofs").info(claim.path);
    if (info.error) {
      const current = await reconcile(false);
      if (current.state === "completed") return;
      if (current.state !== "absent") throw new Error("Le fichier à retirer n’a pas pu être vérifié.");
    } else {
      if (info.data.id !== claim.objectId || info.data.version !== claim.version) {
        throw new Error("Le fichier à retirer a changé.");
      }
      await removeExact(claim.path, claim.version);
    }
  }
  if ((await reconcile(true)).state !== "completed") throw new Error("Le retrait reste en attente.");
}

// The installed SDK only accepts bare paths for remove(). Use the Storage REST
// contract so a concurrent change cannot cause deletion of a different version.
export function exactTransactionProofRemoval(url: string, serviceRoleKey: string) {
  return async (path: string, version: string) => {
    const response = await fetch(new URL("/storage/v1/object/transaction-proofs", url), {
      method: "DELETE",
      redirect: "error",
      headers: { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: [{ path, versionId: version }] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Storage n’a pas confirmé le retrait de cette version.");
    await response.body?.cancel();
  };
}
