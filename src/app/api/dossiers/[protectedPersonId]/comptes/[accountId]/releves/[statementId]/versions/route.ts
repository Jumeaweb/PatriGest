import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BankStatementDocumentError,
  getBankStatementDocumentHistory,
  publishValidatedBankStatementCorrection,
  reserveValidatedBankStatementCorrection,
} from "@/domains/bank-statements/bank-statement-document-versioning";
import { getBankReconciliation } from "@/domains/bank-statements/reconciliation-service";
import { getBankStatementAccountContext } from "@/domains/bank-statements/server";
import { MAX_BANK_STATEMENT_SIZE } from "@/domains/bank-statements/helpers";
import { getBankStatement } from "@/domains/bank-statements/services";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";

type Params = { params: Promise<{ protectedPersonId: string; accountId: string; statementId: string }> };
const correctionRequest = z.discriminatedUnion("phase", [
  z.object({
    phase: z.literal("reserve"), requestId: z.uuid(), expectedActiveRevision: z.int().positive(),
    reason: z.string().trim().min(3, "Le motif doit contenir au moins 3 caractères.").max(1000),
    fileName: z.string().trim().min(1).max(255), size: z.int().min(1).max(MAX_BANK_STATEMENT_SIZE),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.object({ phase: z.literal("publish"), reservationId: z.uuid() }),
]);

async function getContext(params: Params["params"]) {
  const ids = await params;
  if (![ids.protectedPersonId, ids.accountId, ids.statementId].every((id) => z.uuid().safeParse(id).success)) return null;
  const [accountContext, statement] = await Promise.all([
    getBankStatementAccountContext(ids.protectedPersonId, ids.accountId),
    getBankStatement(ids.accountId, ids.statementId),
  ]);
  if (!accountContext || !statement) return null;
  return { ...ids, ...accountContext, statement };
}
function failure(error: unknown) {
  if (error instanceof BankStatementDocumentError) {
    return NextResponse.json({ message: error.message }, { status: error.status });
  }
  return NextResponse.json({ message: "Impossible de traiter l’historique documentaire." }, { status: 500 });
}

export async function GET(_request: Request, { params }: Params) {
  const value = await getContext(params);
  if (!value) return NextResponse.json({ message: "Relevé introuvable." }, { status: 404 });
  try {
    const { supabase } = await getAuthenticatedUser();
    return NextResponse.json({ versions: await getBankStatementDocumentHistory(supabase, value.statementId) });
  } catch (error) {
    return failure(error);
  }
}
export async function POST(request: Request, { params }: Params) {
  const value = await getContext(params);
  if (!value) return NextResponse.json({ message: "Relevé introuvable." }, { status: 404 });
  if (value.person.accessRole === "read_only" || value.person.archived_at || value.person.status !== "active") {
    return NextResponse.json({ message: "Vous ne pouvez pas corriger ce document." }, { status: 403 });
  }
  const reconciliation = await getBankReconciliation(value.statementId);
  if (!reconciliation || reconciliation.status !== "validated") {
    return NextResponse.json({ message: "Seul le document d’un rapprochement validé peut être corrigé ici." }, { status: 409 });
  }
  const parsed = correctionRequest.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ message: parsed.error.issues[0]?.message ?? "Vérifiez la correction saisie." }, { status: 400 });
  }
  try {
    const { supabase, userId } = await getAuthenticatedUser();
    const context = {
      client: supabase,
      actorId: userId,
      protectedPersonId: value.protectedPersonId,
      financialAccountId: value.accountId,
      statementId: value.statementId,
    };
    const body = parsed.data;
    const result = body.phase === "reserve"
      ? await reserveValidatedBankStatementCorrection({ ...context, ...body, clientRequestId: body.requestId })
      : await publishValidatedBankStatementCorrection(context, body.reservationId);
    return NextResponse.json(result);
  } catch (error) {
    return failure(error);
  }
}
