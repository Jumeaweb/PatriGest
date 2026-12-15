import { requestDocumentUpload } from "@/lib/document-upload";
import { createClient } from "@/lib/supabase/client";
import { MAX_BANK_STATEMENT_SIZE } from "./helpers";

export async function transferBankStatementPdf(input: {
  endpoint: string;
  file: File;
  requestId: string;
  onPhase: (message: string) => void;
} & ({ form: FormData; statementId?: string; expectedUpdatedAt: string | null }
  | { correction: { reason: string; expectedActiveRevision: number } })) {
  const { endpoint, file, requestId, onPhase } = input;
  if (file.type !== "application/pdf" || file.size === 0) throw new Error("Sélectionnez un fichier PDF non vide.");
  if (file.size > MAX_BANK_STATEMENT_SIZE) throw new Error("Le PDF du relevé ne doit pas dépasser 10 Mio.");
  const fallback = "Impossible de confirmer l’enregistrement du relevé. Vérifiez son état avant de réessayer.";
  const post = (metadata: object) => requestDocumentUpload(endpoint, {
    headers: { "content-type": "application/json" }, body: JSON.stringify(metadata),
  }, fallback);

  onPhase("Préparation de l’envoi…");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  const sha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const options = "correction" in input ? input.correction : {
    statementId: input.statementId, expectedUpdatedAt: input.expectedUpdatedAt,
    metadata: Object.fromEntries(["statementStartDate", "statementEndDate", "statementBalance", "note"].map((key) => [key, input.form.get(key)])),
  };
  const reservation = await post({ phase: "reserve", requestId, ...options,
    fileName: file.name, size: file.size, sha256 });
  if (reservation.published === true) return;
  if (typeof reservation.reservationId !== "string" || typeof reservation.storagePath !== "string") throw new Error(fallback);

  onPhase("Envoi du document…");
  const transferUncertain = !await uploadBankStatementCandidate(reservation.storagePath, file);

  onPhase("Vérification et enregistrement…");
  // A lost upload response or a retry at an occupied path can both leave a complete candidate.
  const result = await post({ phase: "publish", reservationId: reservation.reservationId });
  if (result.published !== true) throw new Error(transferUncertain ? "L’envoi a été interrompu. Vous pouvez réessayer." : fallback);
}

export async function uploadBankStatementCandidate(storagePath: string, file: File) {
  try {
    const upload = await createClient().storage.from("bank-statements").upload(storagePath, file, {
      contentType: "application/pdf", upsert: false,
    });
    return !upload.error;
  } catch {
    return false;
  }
}
