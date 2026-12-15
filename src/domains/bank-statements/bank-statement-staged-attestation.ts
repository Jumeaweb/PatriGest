import "server-only";

import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { detectPdf } from "./helpers";
import type { BankStatementReservationClient } from "./bank-statement-durable-reservation";

export async function attestStagedBankStatementPdf(input: {
  id: string; storagePath: string; size: number; sha256: string;
}): Promise<{ ok: true } | { ok: false; message: string; status: number }> {
  const admin = createAdminClient();
  const storage = admin.storage.from("bank-statements");
  const object = await storage.info(input.storagePath);
  if (object.error || !object.data.id || !object.data.version)
    return { ok: false, status: 409, message: "Le PDF n’a pas été trouvé. Vous pouvez réessayer l’envoi." };
  if (object.data.size !== input.size)
    return { ok: false, status: 409, message: "La taille du PDF ne correspond pas à la réservation." };
  const download = await storage.download(input.storagePath);
  if (download.error)
    return { ok: false, status: 503, message: "Impossible de vérifier le PDF. Réessayez la vérification." };
  const bytes = new Uint8Array(await download.data.arrayBuffer());
  if (bytes.length !== input.size || !detectPdf(bytes) || createHash("sha256").update(bytes).digest("hex") !== input.sha256)
    return { ok: false, status: 409, message: "Le PDF transféré ne correspond pas au fichier réservé." };
  const server = admin as unknown as BankStatementReservationClient;
  const verified = await server.rpc("verify_staged_bank_statement_file", {
    p_edit: input.id, p_object: object.data.id, p_version: object.data.version, p_sha256: input.sha256,
  });
  if (verified.error || verified.data !== true)
    return { ok: false, status: 409, message: "Le fichier ou sa réservation a changé. Vérifiez le relevé avant de réessayer." };
  return { ok: true };
}
