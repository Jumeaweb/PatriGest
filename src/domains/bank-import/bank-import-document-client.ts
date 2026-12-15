import { requestDocumentUpload } from "@/lib/document-upload";
import { uploadBankStatementCandidate } from "@/domains/bank-statements/bank-statement-transport-client";
import { MAX_BANK_STATEMENT_SIZE } from "@/domains/bank-statements/helpers";
import type { BankImportPayload, BankImportResult } from "./atomic-bank-import";

export type DocumentLookup = {
  bound: { statementId: string; versionId: string } | null;
  exact: { statementId: string; versionId: string; endDate: string; number: number; name: string }[];
  candidate: { statementId: string; updatedAt: string; endDate: string; name: string | null; frozen: boolean } | null;
};
export type DocumentChoice =
  | { kind: "reuse"; statementId: string; versionId: string }
  | { kind: "new" }
  | { kind: "replace"; statementId: string; updatedAt: string };

export class ExpiredBankImportCandidate extends Error {}

const fallback = "Impossible de confirmer la conservation du PDF. Réessayez avec les mêmes informations.";
const post = (endpoint: string, body: object, signal?: AbortSignal) =>
  requestDocumentUpload(endpoint, { headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal }, fallback);

export async function inspectBankImportDocument(endpoint: string, draft: Pick<BankImportPayload,"sha256"|"end">, signal: AbortSignal) {
  const result = await post(endpoint,{ phase:"inspect",sha256:draft.sha256,end:draft.end },signal);
  if (!Array.isArray(result.exact)) throw new Error(fallback);
  return result as DocumentLookup;
}

export async function confirmBankImportDocument(input: {
  endpoint: string; payload: BankImportPayload; choice: DocumentChoice; file: File;
  documentOnly: boolean; progress: (message: string) => void;
}): Promise<BankImportResult> {
  const { endpoint, payload, choice, file, documentOnly, progress } = input;
  let document: DocumentChoice | { kind: "candidate"; reservationId: string } = choice;
  if (choice.kind !== "reuse") {
    if (!file.size || file.type !== "application/pdf" || file.size > MAX_BANK_STATEMENT_SIZE)
      throw new Error("Sélectionnez un PDF non vide de 10 Mio au maximum.");
    progress("Préparation du dépôt…");
    const reserved = await post(endpoint,{ phase:"reserve",payload,target:choice,size:file.size,fileName:file.name });
    if (reserved.expired === true) throw new ExpiredBankImportCandidate("La réservation a expiré. Vous pouvez préparer un nouveau dépôt.");
    if (typeof reserved.reservationId !== "string") throw new Error(fallback);
    if (typeof reserved.storagePath === "string") {
      progress("Envoi vers le stockage privé…");
      // A retry or a lost transport response may leave the exact candidate available.
      await uploadBankStatementCandidate(reserved.storagePath,file);
    }
    document = { kind:"candidate",reservationId:reserved.reservationId };
  }
  progress("Vérification et confirmation…");
  const result = await post(endpoint,{ phase:"finalize",payload,document,documentOnly });
  if (typeof result.count !== "number" || typeof result.debit !== "number" || typeof result.credit !== "number"
    || typeof result.versionId !== "string" || typeof result.replayed !== "boolean") throw new Error(fallback);
  return { count:result.count,debit:result.debit,credit:result.credit,replayed:result.replayed };
}
