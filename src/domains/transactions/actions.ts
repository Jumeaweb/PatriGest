"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { transferSchema } from "@/domains/transfers/schemas/transfer-schema";
import { createTransfer, deleteTransfer } from "@/domains/transfers/services/transfer-service";
import { isClosedPeriodError } from "./errors";
import { transactionMutationReasonSchema, transactionSchema } from "./schemas/transaction-schema";
import { createTransaction, deleteTransaction, updateTransaction } from "./services/transaction-service";
import { ClassificationPrecisionRequiredError } from "./services/transaction-classification";
import type { TransactionActionState } from "./state";
import { getSafeTransactionReturnTo } from "./return-to";

const idsValid = (...ids: string[]) => ids.every((id) => z.uuid().safeParse(id).success);
const requestIdFrom = (formData: FormData) => z.uuid().safeParse(formData.get("clientRequestId"));
const revisionFrom = (formData: FormData) => z.coerce.number().int().positive().safeParse(formData.get("expectedRevision"));
const txValues = (formData: FormData) => ({ financialAccountId: formData.get("financialAccountId"), transactionDate: formData.get("transactionDate"), transactionType: formData.get("transactionType"), label: formData.get("label"), amount: formData.get("amount"), categoryId: formData.get("categoryId"), classificationPrecision: formData.get("classificationPrecision"), proofReference: formData.get("proofReference"), comment: formData.get("comment") });
const transferValues = (formData: FormData) => ({ sourceAccountId: formData.get("sourceAccountId"), destinationAccountId: formData.get("destinationAccountId"), transferDate: formData.get("transferDate"), amount: formData.get("amount"), label: formData.get("label"), comment: formData.get("comment") });
function refresh(personId: string) { revalidatePath(`/dossiers/${personId}`); revalidatePath(`/dossiers/${personId}/operations`); revalidatePath(`/dossiers/${personId}/comptes`); }

export async function createTransactionAction(personId: string, _state: TransactionActionState, formData: FormData): Promise<TransactionActionState> {
  if (!idsValid(personId)) return { status: "error", message: "Dossier invalide." };
  const parsed = transactionSchema.safeParse(txValues(formData));
  const requestId = requestIdFrom(formData);
  if (!parsed.success || !requestId.success) return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: parsed.success ? undefined : parsed.error.flatten().fieldErrors };
  if (formData.has("proofFile")) return { status: "error", message: "Rechargez le formulaire pour envoyer la dépense avec son justificatif." };
  try { await createTransaction(personId, parsed.data, { requestId: requestId.data }); }
  catch (error) { if (error instanceof ClassificationPrecisionRequiredError) return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: { classificationPrecision: [error.message] } }; return { status: "error", message: isClosedPeriodError(error) ? "Impossible d’ajouter une opération dans un exercice clôturé." : error instanceof Error ? error.message : "Impossible d’enregistrer l’opération." }; }
  refresh(personId);
  return { status: "success", message: "L’opération a été créée." };
}

export async function updateTransactionAction(personId: string, transactionId: string, returnTo: string, _state: TransactionActionState, formData: FormData): Promise<TransactionActionState> {
  if (!idsValid(personId, transactionId)) return { status: "error", message: "Opération invalide." };
  const parsed = transactionSchema.safeParse(txValues(formData));
  const requestId = requestIdFrom(formData);
  const revision = revisionFrom(formData);
  const reason = transactionMutationReasonSchema.safeParse(formData.get("reason"));
  if (!parsed.success || !requestId.success || !revision.success || !reason.success) return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: { ...(parsed.success ? {} : parsed.error.flatten().fieldErrors), ...(reason.success ? {} : { reason: reason.error.issues.map((issue) => issue.message) }) } };
  try { await updateTransaction(transactionId, personId, parsed.data, { expectedRevision: revision.data, requestId: requestId.data, reason: reason.data }); }
  catch (error) { if (error instanceof ClassificationPrecisionRequiredError) return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: { classificationPrecision: [error.message] } }; return { status: "error", message: isClosedPeriodError(error) ? "Cette opération appartient à un exercice clôturé et ne peut plus être modifiée." : error instanceof Error ? error.message : "Impossible de modifier l’opération." }; }
  refresh(personId);
  redirect(getSafeTransactionReturnTo(personId, returnTo));
}

export async function createTransferAction(personId: string, returnHref: string, _state: TransactionActionState, formData: FormData): Promise<TransactionActionState> {
  if (!idsValid(personId)) return { status: "error", message: "Dossier invalide." };
  const parsed = transferSchema.safeParse(transferValues(formData));
  const requestId = requestIdFrom(formData);
  if (!parsed.success || !requestId.success) return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: parsed.success ? undefined : parsed.error.flatten().fieldErrors };
  try { await createTransfer(personId, parsed.data, { requestId: requestId.data }); }
  catch (error) { return { status: "error", message: isClosedPeriodError(error) ? "Impossible d’ajouter un virement dans un exercice clôturé." : error instanceof Error ? error.message : "Impossible de créer le virement. Vérifiez les comptes et la date." }; }
  refresh(personId);
  redirect(getSafeTransactionReturnTo(personId, returnHref));
}

export async function deleteTransactionAction(personId: string, id: string, returnHref: string, _state: TransactionActionState, formData: FormData): Promise<TransactionActionState> {
  void _state;
  if (!idsValid(personId, id)) return { status: "error", message: "Opération invalide." };
  const requestId = requestIdFrom(formData);
  const revision = revisionFrom(formData);
  const reason = transactionMutationReasonSchema.safeParse(formData.get("reason"));
  if (!requestId.success || !revision.success) return { status: "error", message: "L’état de l’opération est invalide. Rechargez la page." };
  if (!reason.success) return { status: "error", message: "Saisissez un motif d’annulation.", fieldErrors: { reason: reason.error.issues.map((issue) => issue.message) } };
  try { await deleteTransaction(id, personId, { expectedRevision: revision.data, requestId: requestId.data, reason: reason.data }); }
  catch (error) { return { status: "error", message: isClosedPeriodError(error) ? "Cette opération appartient à un exercice clôturé et ne peut plus être annulée." : error instanceof Error ? error.message : "Impossible d’annuler l’opération." }; }
  refresh(personId);
  redirect(getSafeTransactionReturnTo(personId, returnHref));
}

export async function deleteTransferAction(personId: string, id: string, returnHref: string, _state: TransactionActionState, formData: FormData): Promise<TransactionActionState> {
  void _state;
  if (!idsValid(personId, id)) return { status: "error", message: "Virement invalide." };
  const requestId = requestIdFrom(formData);
  const revision = revisionFrom(formData);
  const reason = transactionMutationReasonSchema.safeParse(formData.get("reason"));
  if (!requestId.success || !revision.success) return { status: "error", message: "L’état du virement est invalide. Rechargez la page." };
  if (!reason.success) return { status: "error", message: "Saisissez un motif d’annulation.", fieldErrors: { reason: reason.error.issues.map((issue) => issue.message) } };
  try { await deleteTransfer(personId, id, { expectedRevision: revision.data, requestId: requestId.data, reason: reason.data }); }
  catch (error) { return { status: "error", message: isClosedPeriodError(error) ? "Ce virement appartient à un exercice clôturé et ne peut plus être annulé." : error instanceof Error ? error.message : "Impossible d’annuler le virement." }; }
  refresh(personId);
  redirect(getSafeTransactionReturnTo(personId, returnHref));
}
