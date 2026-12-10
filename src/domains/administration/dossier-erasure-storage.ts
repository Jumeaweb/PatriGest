import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import type { Database } from "@/types/database";

type Admin = Pick<SupabaseClient<Database>, "rpc" | "storage">;
const claimSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("done") }),
  z.object({ state: z.literal("busy") }),
  z.object({ state: z.literal("claimed"), token: z.uuid() }),
]);

export async function finishAuthorizedDossierErasure(admin: Admin, id: string, maxBatches = 10) {
  const job = z.uuid().parse(id);
  const limit = z.number().int().min(1).max(100).parse(maxBatches);
  const claim = await admin.rpc("claim_dossier_erasure_storage", { p_job: job });
  if (claim.error) throw new Error("DOSSIER_ERASURE_CLAIM_FAILED");
  const work = claimSchema.parse(claim.data);
  if (work.state === "done") return "already_completed";
  if (work.state === "busy") return "busy";

  const lease = { p_job: job, p_token: work.token };
  let completed = false;
  try {
    for (let batch = 0; batch <= limit; batch++) {
      const inventory = await admin.rpc("list_dossier_erasure_storage", lease);
      if (inventory.error || !inventory.data) throw new Error("DOSSIER_ERASURE_INVENTORY_FAILED");
      if (inventory.data.length === 0) {
        const finish = await admin.rpc("finish_dossier_erasure_storage", { ...lease, p_complete: true });
        if (finish.error || finish.data !== true) throw new Error("DOSSIER_ERASURE_COMPLETION_UNCONFIRMED");
        completed = true;
        return "completed";
      }
      if (batch === limit) return "incomplete";
      const bucket = inventory.data[0].bucket;
      const paths = inventory.data.filter(object => object.bucket === bucket).map(object => object.path);
      const removed = await admin.storage.from(bucket).remove(paths);
      if (removed.error || !paths.every(path => removed.data?.some(object => object.name === path))) {
        throw new Error("DOSSIER_ERASURE_STORAGE_UNCONFIRMED");
      }
    }
    return "incomplete";
  } finally {
    if (!completed) await admin.rpc("finish_dossier_erasure_storage", { ...lease, p_complete: false });
  }
}
