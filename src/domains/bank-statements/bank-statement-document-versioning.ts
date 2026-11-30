import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/types/database";
import { detectPdf, MAX_BANK_STATEMENT_SIZE } from "./helpers";

const reservationSchema = z.object({
  operationId: z.uuid(),
  versionId: z.uuid(),
  storagePath: z.string().min(1),
  state: z.enum(["reserved", "completed", "attention_required", "cancelled"]),
  revision: z.coerce.number().int().nonnegative(),
  activeRevision: z.coerce.number().int().nonnegative(),
});

const finalizationSchema = z.object({
  operationId: z.uuid(),
  versionId: z.uuid(),
  state: z.literal("completed"),
  revision: z.coerce.number().int().positive(),
  activeRevision: z.coerce.number().int().positive(),
});

export type BankStatementDocumentVersion = {
  versionId: string;
  versionNumber: number;
  originalFileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string | null;
  integrityStatus: "pending_hash" | "verified";
  previousVersionId: string | null;
  correctionReason: string | null;
  createdAt: string;
  isActive: boolean;
  activeRevision: number;
};

type HistoryRow = Database["public"]["Functions"]["get_bank_statement_document_history"]["Returns"][number];

export class BankStatementDocumentError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
  }
}
function safeRpcMessage(error: { code?: string; message?: string } | null, fallback: string) {
  if (!error) return fallback;
  if (error.code === "40001") return "Le document a changé. Rechargez la page avant de recommencer.";
  if (error.code === "42501") return "Vous n’êtes pas autorisé à corriger ce document.";
  if (error.code === "P4R04") return "Cette tentative de correction ne correspond plus au fichier sélectionné.";
  if (error.code === "55000") return error.message || fallback;
  return fallback;
}

function toPublicVersion(row: HistoryRow): BankStatementDocumentVersion {
  return {
    versionId: row.version_id,
    versionNumber: row.version_number,
    originalFileName: row.original_file_name,
    mimeType: row.mime_type,
    fileSize: row.file_size,
    sha256: row.sha256,
    integrityStatus: row.integrity_status,
    previousVersionId: row.previous_version_id,
    correctionReason: row.correction_reason,
    createdAt: row.created_at,
    isActive: row.is_active,
    activeRevision: row.active_revision,
  };
}

export async function getBankStatementDocumentHistory(
  client: SupabaseClient<Database>,
  statementId: string,
) {
  const { data, error } = await client.rpc("get_bank_statement_document_history", {
    p_statement_id: statementId,
  });
  if (error) throw new BankStatementDocumentError("Impossible de charger l’historique documentaire.", 500);
  return (data ?? []).map(toPublicVersion);
}

export async function getBankStatementDocumentVersion(
  client: SupabaseClient<Database>,
  statementId: string,
  versionId?: string,
) {
  const { data, error } = await client.rpc("get_bank_statement_document_history", {
    p_statement_id: statementId,
  });
  if (error) throw new BankStatementDocumentError("Impossible de charger le document.", 500);
  const row = (data ?? []).find((item) => versionId ? item.version_id === versionId : item.is_active);
  return row ? { public: toPublicVersion(row), storagePath: row.storage_path } : null;
}

async function verifyInitialVersionIfNeeded(input: {
  version: BankStatementDocumentVersion;
  storagePath: string;
}) {
  if (input.version.integrityStatus === "verified") return;
  const admin = createAdminClient();
  const storage = admin.storage.from("bank-statements");
  const info = await storage.info(input.storagePath);
  if (info.error || !info.data) return;
  const downloaded = await storage.download(input.storagePath);
  if (downloaded.error || !downloaded.data) throw new BankStatementDocumentError("Impossible de vérifier le relevé historique.", 503);
  const bytes = await downloaded.data.arrayBuffer();
  const current = await storage.info(input.storagePath);
  if (current.error || current.data?.id !== info.data.id || current.data.version !== info.data.version) {
    throw new BankStatementDocumentError("Le fichier a changé pendant la vérification. Réessayez.", 409);
  }
  const sha256 = createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
  const { error } = await admin.rpc("verify_bank_statement_document_version_integrity", {
    p_version_id: input.version.versionId,
    p_storage_object_id: info.data.id,
    p_storage_object_version: info.data.version,
    p_sha256: sha256,
  });
  if (error) throw new BankStatementDocumentError("L’intégrité du document historique n’a pas pu être vérifiée.", 500);
}

export async function downloadBankStatementDocument(input: {
  client: SupabaseClient<Database>;
  statementId: string;
  versionId?: string;
}) {
  const version = await getBankStatementDocumentVersion(input.client, input.statementId, input.versionId);
  if (!version) return null;
  await verifyInitialVersionIfNeeded({
    version: version.public,
    storagePath: version.storagePath,
  });
  return { version: version.public, storagePath: version.storagePath };
}

type CorrectionContext = {
  client: SupabaseClient<Database>;
  actorId: string;
  protectedPersonId: string;
  financialAccountId: string;
  statementId: string;
};
type CorrectionRpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }>;

export async function reserveValidatedBankStatementCorrection(input: CorrectionContext & {
  expectedActiveRevision: number;
  clientRequestId: string;
  reason: string;
  fileName: string;
  size: number;
  sha256: string;
}) {
  const reservationResponse = await input.client.rpc("begin_bank_statement_document_correction", {
    p_protected_person_id: input.protectedPersonId,
    p_financial_account_id: input.financialAccountId,
    p_statement_id: input.statementId,
    p_expected_active_revision: input.expectedActiveRevision,
    p_client_request_id: input.clientRequestId,
    p_reason: input.reason,
    p_file_name: input.fileName,
    p_file_size: input.size,
    p_sha256: input.sha256,
  });
  if (reservationResponse.error) {
    throw new BankStatementDocumentError(safeRpcMessage(reservationResponse.error, "Impossible de réserver la correction documentaire."));
  }
  const parsedReservation = reservationSchema.safeParse(reservationResponse.data);
  if (!parsedReservation.success) throw new BankStatementDocumentError("La réservation documentaire est invalide.", 500);
  const reservation = parsedReservation.data;
  if (reservation.state === "completed") return { published: true };
  if (reservation.state !== "reserved") {
    throw new BankStatementDocumentError("Cette correction documentaire nécessite une vérification administrative.", 409);
  }

  return { published: false, reservationId: reservation.operationId, storagePath: reservation.storagePath };
}

export async function publishValidatedBankStatementCorrection(input: CorrectionContext, operationId: string) {
  const rpc = (input.client.rpc as unknown as CorrectionRpc).bind(input.client);
  const response = await rpc("get_bank_statement_correction_upload", {
    p_person: input.protectedPersonId, p_account: input.financialAccountId,
    p_statement: input.statementId, p_operation: operationId,
  });
  const parsed = z.object({
    state: z.enum(["reserved", "completed", "attention_required", "cancelled"]),
    revision: z.int().nonnegative(), storagePath: z.string().min(1),
    size: z.int().positive().max(MAX_BANK_STATEMENT_SIZE), sha256: z.string().regex(/^[0-9a-f]{64}$/),
    expiresAt: z.iso.datetime({ offset: true }), activeRevision: z.int().positive(),
  }).safeParse(response.data);
  if (response.error || !parsed.success) throw new BankStatementDocumentError("La correction est inaccessible.", 409);
  const reservation = parsed.data;
  if (reservation.state === "completed") return { published: true, activeRevision: reservation.activeRevision };
  if (reservation.state !== "reserved" || Date.parse(reservation.expiresAt) <= Date.now()) {
    throw new BankStatementDocumentError("La réservation de la correction n’est plus active.", 409);
  }
  const admin = createAdminClient();
  const storage = admin.storage.from("bank-statements");
  const info = await storage.info(reservation.storagePath);
  if (info.error || !info.data.id || !info.data.version || info.data.size !== reservation.size) {
    throw new BankStatementDocumentError("Le PDF transféré est absent ou incomplet. L’ancien document reste actif.", 409);
  }
  const existing = await storage.download(reservation.storagePath);
  if (existing.error || !existing.data) {
    throw new BankStatementDocumentError("Le nouveau PDF ne peut pas être vérifié. L’ancien document reste actif.", 500);
  }
  const existingBytes = new Uint8Array(await existing.data.arrayBuffer());
  const existingHash = createHash("sha256").update(existingBytes).digest("hex");
  if (!detectPdf(existingBytes) || existingBytes.byteLength !== reservation.size || existingHash !== reservation.sha256) {
    throw new BankStatementDocumentError("Le fichier déjà réservé ne correspond pas à cette correction.", 409);
  }

  const attest = (admin.rpc as unknown as CorrectionRpc).bind(admin);
  const attestation = await attest("attest_bank_statement_correction_upload", {
    p_operation: operationId, p_actor: input.actorId, p_revision: reservation.revision,
    p_object: info.data.id, p_version: info.data.version, p_size: existingBytes.byteLength, p_sha256: existingHash,
  });
  if (attestation.error || attestation.data !== true) {
    throw new BankStatementDocumentError("Le PDF vérifié ou la réservation a changé.", 409);
  }
  const finalizationResponse = await input.client.rpc("finalize_bank_statement_document_correction", {
    p_operation_id: operationId,
    p_expected_operation_revision: reservation.revision,
    p_storage_object_id: info.data.id,
    p_storage_object_version: info.data.version,
  });
  if (finalizationResponse.error) {
    throw new BankStatementDocumentError(
      `${safeRpcMessage(finalizationResponse.error, "La finalisation du document a échoué.")} Le fichier réservé est conservé pour une reprise avec la même demande.`,
      409,
    );
  }
  const finalization = finalizationSchema.safeParse(finalizationResponse.data);
  if (!finalization.success) throw new BankStatementDocumentError("La finalisation documentaire est invalide.", 500);
  return { published: true, activeRevision: finalization.data.activeRevision };
}
