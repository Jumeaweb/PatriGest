import "server-only";

import { createHash } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { detectProofMimeType, MAX_PROOF_FILE_SIZE } from "./transaction-proof-file";

export async function readVerifiedProofCandidate(input: {
  storagePath: string;
  expected: { mime: string; size: number; sha256: string };
}) {
  const admin = createAdminClient();
  const storage = admin.storage.from("transaction-proofs");
  const info = await storage.info(input.storagePath);
  if (info.error || !info.data.id || !info.data.version || info.data.size !== input.expected.size) {
    throw new Error("Le fichier du justificatif est absent ou sa taille ne correspond pas à la réservation.");
  }
  if (info.data.size > MAX_PROOF_FILE_SIZE) throw new Error("Le justificatif ne doit pas dépasser 10 Mio.");
  const download = await storage.download(input.storagePath);
  if (download.error) throw new Error("Impossible de vérifier le justificatif. Vous pouvez réessayer.");
  const bytes = new Uint8Array(await download.data.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const mimeType = detectProofMimeType(bytes);
  if (bytes.length !== input.expected.size || mimeType !== input.expected.mime || sha256 !== input.expected.sha256) {
    throw new Error("Le justificatif transféré ne correspond pas au fichier réservé.");
  }
  return { admin, storageObjectId: info.data.id, storageObjectVersion: info.data.version, mimeType, size: bytes.length, sha256 };
}

export async function verifyTransactionProofUpload(input: {
  operationId: string;
  operationRevision: number;
  actorId: string;
  storagePath: string;
  expected: { mime: string; size: number; sha256: string };
}) {
  const { admin, storageObjectId, storageObjectVersion, mimeType, size, sha256 } = await readVerifiedProofCandidate(input);
  const rpc = admin.rpc as unknown as (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
  const { error, data } = await rpc.call(admin, "record_transaction_proof_upload_verification", {
    p_operation: input.operationId, p_actor: input.actorId, p_revision: input.operationRevision,
    p_object: storageObjectId, p_version: storageObjectVersion, p_mime: mimeType, p_size: size, p_sha256: sha256,
  });
  if (error || data !== true) throw new Error("La vérification du justificatif n’a pas pu être confirmée. Vérifiez que la réservation est toujours active.");
  return { storageObjectId, mimeType, size, sha256 };
}
