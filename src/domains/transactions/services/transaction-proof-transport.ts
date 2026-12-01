import "server-only";

import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { reserveTransactionProofOperation } from "./transaction-proof-durable-reservation";
import { finalizeTransactionProof, retireProofAfterPublication } from "./transaction-proof-durable";
import { verifyTransactionProofUpload } from "./transaction-proof-verification";
import { buildProofFileName, MAX_PROOF_FILE_SIZE, PROOF_MIME_EXTENSIONS } from "./transaction-proof-file";
import { getExpenseProofContext, ProofServiceError } from "./transaction-proof-service";
import { getTransactionDocument } from "./transaction-service";

const metadata = z.object({ mime: z.enum(["application/pdf", "image/jpeg", "image/png"]), size: z.int().min(1).max(MAX_PROOF_FILE_SIZE), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const request = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("reserve"), requestId: z.uuid(), file: metadata }),
  z.object({ phase: z.literal("publish"), reservationId: z.uuid() }),
]);
const details = z.object({ state: z.enum(["reserved", "completed", "attention_required", "cancelled"]), storagePath: z.string().min(1),
  operationRevision: z.coerce.number().int().positive(), expiresAt: z.iso.datetime({ offset: true }).nullable(), file: metadata.nullable() });

export async function transferTransactionProof(personId: string, transactionId: string, body: unknown) {
  const input = request.safeParse(body);
  if (!input.success) throw new ProofServiceError("Les métadonnées du justificatif sont invalides.", 400);
  const context = await getExpenseProofContext(personId, transactionId);
  if (!context) throw new ProofServiceError("Dépense introuvable.", 404);
  if (context.person.accessRole === "read_only") throw new ProofServiceError("Vous ne pouvez pas ajouter ce justificatif.", 403);
  const { supabase, userId } = await getAuthenticatedUser();

  let operationId: string;
  if (input.data.phase === "reserve") {
    const current = await getTransactionDocument(transactionId);
    const reservation = await reserveTransactionProofOperation(supabase, {
      personId, transactionId, intent: current ? "replace" : "create", clientRequestId: input.data.requestId,
    }).catch(() => { throw new ProofServiceError("La réservation du justificatif n’a pas pu être confirmée.", 409); });
    operationId = reservation.operationId;
  } else {
    operationId = input.data.reservationId;
  }
  const rpc = supabase.rpc as unknown as (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }>;
  const result = await rpc.call(supabase, "get_transaction_proof_upload", {
    p_person: personId, p_transaction: transactionId, p_operation: operationId,
    p_file: input.data.phase === "reserve" ? input.data.file : null,
  });
  const reservation = details.safeParse(result.data);
  if (result.error || !reservation.success) throw new ProofServiceError("La réservation du justificatif a changé ou est inaccessible.", 409);
  const { state, storagePath, operationRevision, expiresAt, file } = reservation.data;
  if (state === "completed") {
    await retireProofAfterPublication(personId, operationId);
    return { published: true };
  }
  if (state !== "reserved" || (expiresAt && Date.parse(expiresAt) <= Date.now()) || !file) {
    throw new ProofServiceError("La réservation du justificatif n’est plus active.", 409);
  }
  if (input.data.phase === "reserve") return { published: false, reservationId: operationId, storagePath };

  const resultFile = await verifyTransactionProofUpload({ operationId, operationRevision, actorId: userId,
    storagePath, expected: file }).catch((error: unknown) => {
    throw new ProofServiceError(error instanceof Error ? error.message : "Impossible de vérifier le justificatif.", 409);
  });
  await finalizeTransactionProof(supabase, {
    operationId, personId, operationRevision, file: resultFile, sha256: resultFile.sha256, storageObjectId: resultFile.storageObjectId,
    fileName: buildProofFileName(context.transaction.proof_reference!, context.transaction.label, PROOF_MIME_EXTENSIONS.get(file.mime)!),
  }).catch(() => { throw new ProofServiceError("La publication du justificatif n’a pas pu être confirmée. Vérifiez son état avant de réessayer.", 409); });
  return { published: true };
}
