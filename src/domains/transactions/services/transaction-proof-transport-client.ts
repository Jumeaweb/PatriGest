import { requestDocumentUpload } from "@/lib/document-upload";
import { createClient } from "@/lib/supabase/client";
import { MAX_PROOF_FILE_SIZE, PROOF_MIME_EXTENSIONS } from "./transaction-proof-file";

export async function uploadReservedProof(
  endpoint: string, requestId: string, file: File, onPhase: (message: string) => void, intent?: Record<string, FormDataEntryValue>,
) {
  if (file.size > MAX_PROOF_FILE_SIZE) throw new Error("Le justificatif ne doit pas dépasser 10 Mio.");
  if (!PROOF_MIME_EXTENSIONS.has(file.type)) throw new Error("Utilisez un PDF, JPEG ou PNG.");
  const fallback = "Impossible de confirmer l’enregistrement du justificatif. Vérifiez son état avant de réessayer.";
  const post = (body: object) => requestDocumentUpload(endpoint, {
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }, fallback);
  onPhase("Préparation de l’envoi…");
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
  const sha256 = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const reservation = await post({ phase: "reserve", requestId, intent, file: { mime: file.type, size: file.size, sha256 } });
  if (reservation.published === true) return;
  if (typeof reservation.reservationId !== "string" || typeof reservation.storagePath !== "string") throw new Error(fallback);
  onPhase("Envoi du document…");
  try {
    await createClient().storage.from("transaction-proofs").upload(reservation.storagePath, file, {
      contentType: file.type, upsert: false, metadata: { sha256 },
    });
  } catch {
    // The server will check the exact candidate, including after a lost upload response.
  }
  onPhase("Vérification et enregistrement…");
  const result = await post({ phase: "publish", reservationId: reservation.reservationId });
  if (result.published !== true) throw new Error(fallback);
}
