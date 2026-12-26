"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { MAX_PROOF_FILE_SIZE } from "@/domains/transactions/services/transaction-proof-file";
import { inventoryFollowUpPath } from "./follow-up-model";

const recordSchema = z.object({
  requestId: z.uuid(),
  type: z.enum(["signature","transmission","acknowledgment","response"]),
  date: z.iso.date(),
  recipient: z.string().trim().max(200).nullable(),
  note: z.string().trim().max(1500).nullable(),
  transmissionId: z.uuid().nullable(),
  file: z.object({
    name: z.string().trim().min(1).max(200),
    type: z.enum(["application/pdf","image/jpeg","image/png"]),
    size: z.number().int().positive().max(MAX_PROOF_FILE_SIZE),
    hash: z.hash("sha256"),
  }).nullable(),
});

export async function recordInventoryFollowUp(dossierId: string, versionId: string, input: unknown) {
  const validated = recordSchema.safeParse(input);
  if (!z.uuid().safeParse(dossierId).success || !z.uuid().safeParse(versionId).success || !validated.success) {
    return { error: "Vérifiez les renseignements et le fichier sélectionné." };
  }
  const { requestId,type,date,recipient,note,transmissionId,file } = validated.data;
  if (type === "signature" && file?.type !== "application/pdf") return { error: "Sélectionnez le PDF signé." };
  const { supabase } = await getAuthenticatedUser();
  const result = await supabase.rpc("record_inventory_follow_up", {
    p_dossier:dossierId,p_version:versionId,p_id:requestId,p_type:type,p_date:date,
    p_recipient:recipient,p_note:note,p_transmission:transmissionId,p_file_name:file?.name ?? null,
    p_mime_type:file?.type ?? null,p_size:file?.size ?? null,p_sha256:file?.hash ?? null,
  });
  if (result.error) {
    if (result.error.code === "42501") return { error: "Votre accès ne permet pas cette action sur la version." };
    if (result.error.code === "22023" || result.error.code === "23514") return { error: "Vérifiez la date et les renseignements saisis." };
    return { error: "Enregistrement impossible. Réessayez." };
  }
  if (result.data === true) {
    revalidatePath(`/dossiers/${dossierId}/inventaires`);
    return { published: true as const };
  }
  return { published: false as const, path: inventoryFollowUpPath(dossierId,versionId,requestId) };
}
