import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { isClosedPeriodError } from "@/domains/transactions/errors";
import { transactionSchema, type TransactionInput } from "@/domains/transactions/schemas/transaction-schema";
import { MAX_PROOF_FILE_SIZE } from "@/domains/transactions/services/transaction-proof-file";
import { readVerifiedProofCandidate } from "@/domains/transactions/services/transaction-proof-verification";
import { prepareTransactionCreation } from "@/domains/transactions/services/transaction-service";

const fileSchema = z.object({
  mime: z.enum(["application/pdf", "image/jpeg", "image/png"]),
  size: z.int().min(1).max(MAX_PROOF_FILE_SIZE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const inputSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("reserve"), requestId: z.uuid(), intent: transactionSchema, file: fileSchema }),
  z.object({ phase: z.literal("publish"), reservationId: z.uuid() }),
]);
const draftSchema = fileSchema.extend({
  state: z.enum(["reserved", "published", "cancelled"]),
  expiresAt: z.iso.datetime({ offset: true }),
  storagePath: z.string().min(1),
  intent: z.record(z.string(), z.unknown()),
});
const failed = (message: string, status: number) => NextResponse.json({ message }, { status });
const futureDateMessage = "La date d’une opération réelle ne peut pas être future.";
type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;

async function normalizedIntent(personId: string, input: TransactionInput) {
  const { classification } = await prepareTransactionCreation(personId, input);
  return {
    ...input,
    categoryId: input.categoryId ?? "",
    classificationPrecision: input.classificationPrecision ?? "",
    proofReference: "",
    comment: input.comment ?? "",
    resolvedCategoryId: classification.categoryId,
    officialCategoryId: classification.officialCategoryId,
    resolvedPrecision: classification.classificationPrecision,
  };
}

export async function POST(request: Request, { params }: { params: Promise<{ protectedPersonId: string }> }) {
  const { protectedPersonId: personId } = await params;
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success || !z.uuid().safeParse(personId).success) {
    return failed("Vérifiez les informations de la dépense et le justificatif (10 Mio maximum).", 400);
  }
  const body = input.data;
  try {
    const { supabase, userId } = await getAuthenticatedUser();
    const rpc = (supabase.rpc as unknown as Rpc).bind(supabase);
    if (body.phase === "reserve") {
      if (body.intent.transactionType !== "expense") return failed("Sélectionnez une dépense.", 400);
      // Use the same UTC day as PostgreSQL's current_date on the Supabase project.
      if (body.intent.transactionDate > new Date().toISOString().slice(0, 10)) {
        return failed(futureDateMessage, 400);
      }
      const intent = await normalizedIntent(personId, body.intent);
      const { data, error } = await rpc("reserve_expense_proof_upload", {
        p_person: personId, p_request: body.requestId, p_intent: intent,
        p_mime: body.file.mime, p_size: body.file.size, p_sha: body.file.sha256,
      });
      if (error) return failed("La réservation de cette dépense n’a pas pu être confirmée.", 409);
      return NextResponse.json(data);
    }

    const target = { p_person: personId, p_draft: body.reservationId };
    const { data, error } = await rpc("get_expense_proof_upload", target);
    const draft = draftSchema.safeParse(data);
    if (error || !draft.success) return failed("Cette réservation est inaccessible.", 409);
    if (draft.data.state !== "published") {
      if (draft.data.state !== "reserved" || Date.parse(draft.data.expiresAt) <= Date.now()) {
        return failed("La réservation du justificatif a expiré.", 409);
      }
      const expense = transactionSchema.safeParse(draft.data.intent);
      if (!expense.success || expense.data.transactionType !== "expense") return failed("Les données de la dépense sont invalides.", 400);
      const intent = await normalizedIntent(personId, expense.data);
      if (Object.entries(intent).some(([key, value]) => draft.data.intent[key] !== value)) {
        return failed("Les informations ou la classification de la dépense ont changé.", 409);
      }
      const candidate = await readVerifiedProofCandidate({ storagePath: draft.data.storagePath, expected: draft.data });
      const attest = (candidate.admin.rpc as unknown as Rpc).bind(candidate.admin);
      const attestation = await attest("attest_expense_proof_upload", {
        p_draft: body.reservationId, p_actor: userId, p_object: candidate.storageObjectId,
        p_version: candidate.storageObjectVersion, p_mime: candidate.mimeType, p_size: candidate.size, p_sha: candidate.sha256,
      });
      if (attestation.error || attestation.data !== true) return failed("Le justificatif n’a pas pu être vérifié.", 409);
    }
    const publication = await rpc("publish_expense_proof_upload", target);
    if (publication.error?.code === "22007") return failed(futureDateMessage, 400);
    if (publication.error?.message?.toLocaleLowerCase("fr-FR").includes("exercice clôturé")) {
      return failed("Impossible d’ajouter une opération dans un exercice clôturé.", 409);
    }
    if (publication.error) return failed("La publication n’a pas pu être confirmée. Réessayez avec les mêmes informations.", 409);
    revalidatePath(`/dossiers/${personId}`);
    revalidatePath(`/dossiers/${personId}/operations`);
    revalidatePath(`/dossiers/${personId}/comptes`);
    return NextResponse.json(publication.data);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHENTICATED") return failed("Reconnectez-vous pour enregistrer la dépense.", 401);
    if (error instanceof Error && error.message === "APPLICATION_ACCESS_DENIED") return failed("Vous ne pouvez pas enregistrer cette dépense.", 403);
    if (isClosedPeriodError(error)) return failed("Impossible d’ajouter une opération dans un exercice clôturé.", 409);
    return failed("Impossible de confirmer l’enregistrement de la dépense et de son justificatif.", 409);
  }
}
