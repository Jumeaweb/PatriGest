import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { cleanRetiredBankStatementFiles } from "@/domains/bank-statements/bank-statement-file-transition";
import { detectPdf, MAX_BANK_STATEMENT_SIZE } from "@/domains/bank-statements/helpers";
import { bankStatementSchema } from "@/domains/bank-statements/schemas";
import { getBankStatementAccountContext } from "@/domains/bank-statements/server";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { createAdminClient } from "@/lib/supabase/admin";

type Params = { params: Promise<{ protectedPersonId: string; accountId: string }> };
type RpcClient = { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: string } | null }> };

const reserveSchema = z.object({
  phase: z.literal("reserve"),
  requestId: z.uuid(),
  statementId: z.uuid().optional(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }).nullable(),
  metadata: bankStatementSchema,
  fileName: z.string().trim().min(1).max(255),
  size: z.int().min(1).max(MAX_BANK_STATEMENT_SIZE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).refine((value) => Boolean(value.statementId) === Boolean(value.expectedUpdatedAt));
const publishSchema = z.object({ phase: z.literal("publish"), reservationId: z.uuid() });
const reservationSchema = z.object({ id: z.uuid(), storage_path: z.string(), state: z.enum(["reserved", "published", "retired"]) });
const detailsSchema = z.object({
  statement_id: z.uuid(), storage_path: z.string(), state: z.enum(["reserved", "published", "retired"]),
  expires_at: z.iso.datetime({ offset: true }).nullable(), file_size: z.int().min(1).max(MAX_BANK_STATEMENT_SIZE),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

function failure(message: string, status: number) {
  return NextResponse.json({ message }, { status });
}

function databaseFailure(code?: string) {
  if (code === "42501") return failure("Relevé introuvable ou accès refusé.", 403);
  if (code === "40001" || code === "23505") return failure("Un autre dépôt ou une modification du relevé est intervenu. Vérifiez le relevé avant de réessayer.", 409);
  if (code === "55000" || code === "22023") return failure("Le relevé est protégé ou la réservation du PDF n’est plus valide.", 409);
  return failure("Impossible de confirmer l’enregistrement du relevé. Vérifiez son état avant de réessayer.", 503);
}

export async function POST(request: Request, { params }: Params) {
  const { protectedPersonId, accountId } = await params;
  const context = await getBankStatementAccountContext(protectedPersonId, accountId);
  if (!context) return failure("Compte introuvable.", 404);
  if (context.person.accessRole === "read_only") return failure("Vous ne pouvez pas modifier ce relevé.", 403);
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    return failure("Seules les métadonnées de l’envoi sont attendues.", 415);
  }

  const body: unknown = await request.json().catch(() => null);
  const { supabase } = await getAuthenticatedUser();
  const caller = supabase as unknown as RpcClient;
  const reserve = reserveSchema.safeParse(body);
  if (reserve.success) {
    const { requestId, statementId, expectedUpdatedAt, metadata, fileName, size, sha256 } = reserve.data;
    const result = await caller.rpc("reserve_unreconciled_bank_statement_file", {
      p_person: protectedPersonId, p_account: accountId, p_statement: statementId ?? requestId,
      p_expected_updated_at: expectedUpdatedAt, p_request: requestId,
      p_payload: { startDate: metadata.statementStartDate, endDate: metadata.statementEndDate,
        balance: metadata.statementBalance, note: metadata.note, fileName, size, sha256 },
    });
    if (result.error) return databaseFailure(result.error.code);
    const parsed = z.array(reservationSchema).length(1).safeParse(result.data);
    if (!parsed.success) return databaseFailure();
    const [reservation] = parsed.data;
    if (reservation.state === "retired") return failure("Cette réservation a pris fin. Préparez un nouvel envoi après avoir vérifié le relevé.", 409);
    return NextResponse.json({ reservationId: reservation.id, published: reservation.state === "published",
      storagePath: reservation.state === "reserved" ? reservation.storage_path : null });
  }

  const publish = publishSchema.safeParse(body);
  if (!publish.success) return failure("Les métadonnées du relevé sont invalides.", 400);
  const { reservationId } = publish.data;
  const query = await caller.rpc("get_unreconciled_bank_statement_upload", {
    p_person: protectedPersonId, p_account: accountId, p_edit: reservationId,
  });
  if (query.error) return databaseFailure(query.error.code);
  const details = z.array(detailsSchema).length(1).safeParse(query.data);
  if (!details.success) return failure("Réservation introuvable ou accès refusé.", 404);
  const [reservation] = details.data;
  if (reservation.state === "published") return NextResponse.json({ published: true });
  if (reservation.state !== "reserved" || (reservation.expires_at && Date.parse(reservation.expires_at) <= Date.now())) {
    return failure("La réservation du PDF a expiré.", 409);
  }

  const admin = createAdminClient();
  const storage = admin.storage.from("bank-statements");
  const object = await storage.info(reservation.storage_path);
  if (object.error || !object.data.id || !object.data.version) return failure("Le PDF n’a pas été trouvé. Vous pouvez réessayer l’envoi.", 409);
  if (object.data.size !== reservation.file_size) return failure("La taille du PDF ne correspond pas à la réservation.", 409);
  const download = await storage.download(reservation.storage_path);
  if (download.error) return failure("Impossible de vérifier le PDF. Réessayez la vérification.", 503);
  const bytes = new Uint8Array(await download.data.arrayBuffer());
  if (bytes.length !== reservation.file_size || !detectPdf(bytes) || createHash("sha256").update(bytes).digest("hex") !== reservation.sha256) {
    return failure("Le PDF transféré ne correspond pas au fichier réservé.", 409);
  }

  const server = admin as unknown as RpcClient;
  const verified = await server.rpc("verify_staged_bank_statement_file", {
    p_edit: reservationId, p_object: object.data.id, p_version: object.data.version, p_sha256: reservation.sha256,
  });
  if (verified.error) return databaseFailure(verified.error.code);
  if (verified.data !== true) return failure("Le fichier a changé pendant la vérification. Vérifiez le relevé avant de réessayer.", 409);
  const result = await caller.rpc("publish_unreconciled_bank_statement_file", { p_edit: reservationId });
  if (result.error) return databaseFailure(result.error.code);
  await cleanRetiredBankStatementFiles(reservation.statement_id);
  return NextResponse.json({ published: true });
}
