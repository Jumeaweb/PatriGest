import { isBankImportWriteEnabled } from "@/domains/bank-import/bank-import-availability";
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";
import { bankImportPayloadSchema } from "@/domains/bank-import/bank-import-payload-schema";
import { downloadBankStatementDocument } from "@/domains/bank-statements/bank-statement-document-versioning";
import { retireExpiredBankStatementCandidate } from "@/domains/bank-statements/bank-statement-file-transition";
import { attestStagedBankStatementPdf } from "@/domains/bank-statements/bank-statement-staged-attestation";
import { MAX_BANK_STATEMENT_SIZE } from "@/domains/bank-statements/helpers";
import { getBankStatementAccountContext } from "@/domains/bank-statements/server";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";

type Params = { params: Promise<{ protectedPersonId: string; accountId: string }> };
type Rpc = (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }>;
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const inputSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("inspect"), sha256: sha, end: z.iso.date() }),
  z.strictObject({ phase: z.literal("reserve"), payload: bankImportPayloadSchema,
    target: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("new") }), z.strictObject({
      kind: z.literal("replace"), statementId: z.uuid(), updatedAt: z.iso.datetime({ offset: true }),
    })]), size: z.int().positive().max(MAX_BANK_STATEMENT_SIZE), fileName: z.string().trim().min(1).max(255) }),
  z.strictObject({ phase: z.literal("finalize"), payload: bankImportPayloadSchema, documentOnly: z.boolean(),
    document: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("candidate"), reservationId: z.uuid() }),
      z.strictObject({ kind: z.literal("reuse"), statementId: z.uuid(), versionId: z.uuid() }),
    ]) }),
]);
const candidateSchema = z.object({ id: z.uuid(), storage_path: z.string(),
  state: z.enum(["reserved", "published", "retired"]) });
const uploadSchema = z.object({ statement_id: z.uuid(), storage_path: z.string(), state: z.enum(["reserved", "published", "retired"]),
  expires_at: z.iso.datetime({ offset: true }).nullable(), file_size: z.int().positive().max(MAX_BANK_STATEMENT_SIZE), sha256: sha });
const resultSchema = z.object({ count: z.int().nonnegative(), credit: z.int().nonnegative(), debit: z.int().nonnegative(),
  replayed: z.boolean(), statementId: z.uuid(), versionId: z.uuid(), documentOnly: z.boolean() });
const lookupSchema = z.object({ candidate: z.object({ statementId: z.uuid(), pendingVersionId: z.uuid().nullable() }).nullable() });

const failure = (message: string, status: number) => NextResponse.json({ message }, { status });
const fallback = "Confirmation indisponible. Réessayez avec les mêmes informations.";
function sqlFailure(code?: string) {
  if (code === "42501") return failure("Compte ou relevé introuvable, ou droits insuffisants.", 403);
  if (code === "40001" || code === "23505") return failure("Le relevé, le manifeste ou la sélection a changé. Vérifiez-les avant de réessayer.", 409);
  if (code === "55000") return failure("La période, le relevé ou le PDF ne permet pas cette association.", 409);
  if (code === "22023") return failure("La confirmation, le compte ou les contrôles du relevé sont invalides.", 422);
  return failure(fallback, 503);
}

export async function POST(request: Request, { params }: Params) {
  if (!isBankImportWriteEnabled())
    return failure("Parcours indisponible.", 404);
  const { protectedPersonId, accountId } = await params;
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return failure("Seules les données structurées sont attendues.", 415);
  if (Number(request.headers.get("content-length")) > 500000)
    return failure("La transcription dépasse la taille admise.", 413);

  try {
    const context = await getBankStatementAccountContext(protectedPersonId, accountId);
    if (!context || context.person.accessRole === "read_only" || context.person.archived_at || context.account.status !== "active")
      return failure("Compte ou relevé introuvable, ou droits insuffisants.", 403);
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > 500000)
      return failure("La transcription dépasse la taille admise.", 413);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return failure("Demande invalide.", 400); }
    const input = inputSchema.safeParse(body);
    if (!input.success) return failure("La confirmation ou les métadonnées sont invalides.", 400);
    const { supabase } = await getAuthenticatedUser();
    const rpc = (supabase as unknown as { rpc: Rpc }).rpc.bind(supabase);
    const scope = { p_person: protectedPersonId, p_account: accountId };
    const cmd = input.data;
    const getUpload = (id: string) => rpc("get_unreconciled_bank_statement_upload", { ...scope, p_edit: id });
    if (cmd.phase === "inspect") {
      const lookup = () => rpc("inspect_bank_import_document", { ...scope, p_sha: cmd.sha256, p_end: cmd.end });
      let result = await lookup();
      if (result.error) return sqlFailure(result.error.code);
      const parsed = lookupSchema.safeParse(result.data);
      const legacy = parsed.data?.candidate;
      if (legacy?.pendingVersionId) {
        const observed = await downloadBankStatementDocument({ client: supabase, statementId: legacy.statementId, versionId: legacy.pendingVersionId });
        if (!observed) return failure("Le PDF historique est indisponible.", 409);
        result = await lookup();
      }
      return result.error ? sqlFailure(result.error.code) : NextResponse.json(result.data);
    }
    if (cmd.phase === "reserve") {
      if (cmd.payload.closing === null) return failure("Le solde de clôture est nécessaire pour déposer le PDF.", 422);
      const record = cmd.target.kind === "replace" ? cmd.target : null;
      const result = await rpc("reserve_bank_import_document", { ...scope, p_statement: record?.statementId ?? null,
        p_expected_updated_at: record?.updatedAt ?? null, p_request: cmd.payload.requestId,
        p_payload: { startDate:cmd.payload.start, endDate:cmd.payload.end, balance:cmd.payload.closing / 100,
          sha256:cmd.payload.sha256, size:cmd.size, fileName:cmd.fileName },
      });
      if (result.error) return sqlFailure(result.error.code);
      const parsed = z.array(candidateSchema).length(1).safeParse(result.data);
      if (!parsed.success) return failure(fallback, 503);
      const [row] = parsed.data;
      if (row.state === "retired") {
        const details = z.array(uploadSchema).length(1).safeParse((await getUpload(row.id)).data);
        if (details.success) {
          const [old] = details.data;
          await retireExpiredBankStatementCandidate(row.id, old.statement_id, old.storage_path);
        }
      }
      return NextResponse.json({ reservationId: row.id, expired: row.state === "retired",
        storagePath: row.state === "reserved" ? row.storage_path : null });
    }

    const candidate = cmd.document.kind === "candidate" ? cmd.document.reservationId : null;
    if (candidate) {
      const details = await getUpload(candidate);
      if (details.error) return sqlFailure(details.error.code);
      const parsed = z.array(uploadSchema).length(1).safeParse(details.data);
      if (!parsed.success || parsed.data[0].sha256 !== cmd.payload.sha256) return failure("PDF réservé introuvable ou différent.", 409);
      const [row] = parsed.data;
      if (row.state === "retired" || row.state === "reserved" && row.expires_at && Date.parse(row.expires_at) <= Date.now())
        return failure("Le dépôt a expiré. Vérifiez à nouveau le relevé avant de reprendre.", 409);
      if (row.state === "reserved") {
        const attested = await attestStagedBankStatementPdf({ id: candidate, storagePath: row.storage_path,
          size: row.file_size, sha256: row.sha256 });
        if (!attested.ok) {
          const latest = z.array(uploadSchema).length(1).safeParse((await getUpload(candidate)).data);
          if (!latest.success || latest.data[0].state !== "published")
            return failure(attested.message, attested.status);
        }
      }
    }
    const existing = cmd.document.kind === "reuse" ? cmd.document : null;
    const result = await rpc("finalize_bank_import_document", { ...scope, p_payload: cmd.payload,
      p_document_only: cmd.documentOnly, p_reservation: candidate,
      p_statement: existing?.statementId ?? null, p_version: existing?.versionId ?? null });
    if (result.error) return sqlFailure(result.error.code);
    const parsed = resultSchema.safeParse(result.data);
    if (!parsed.success) return failure(fallback, 503);
    revalidatePath(`/dossiers/${protectedPersonId}/comptes/${accountId}/operations`);
    return NextResponse.json(parsed.data);
  } catch {
    return failure(fallback, 503);
  }
}
