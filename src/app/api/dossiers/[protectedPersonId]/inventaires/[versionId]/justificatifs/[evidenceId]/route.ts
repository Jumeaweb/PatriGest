import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { protectedStorageResponse } from "@/lib/supabase/protected-storage-response";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: {
  params: Promise<{ protectedPersonId: string; versionId: string; evidenceId: string }>;
}) {
  const { protectedPersonId, versionId, evidenceId } = await params;
  if (![protectedPersonId, versionId, evidenceId].every((id) => z.uuid().safeParse(id).success)) return new Response(null,{status:404});
  const auth = await getAuthenticatedUser().catch(() => null);
  if (!auth) return new Response(null,{status:404});
  const { data, error } = await auth.supabase.rpc("get_patrimony_inventory_evidence",{
    p_dossier:protectedPersonId,p_version:versionId,p_evidence:evidenceId,
  }).maybeSingle();
  if (error || !data || (data.bucket !== "bank-statements" && data.bucket !== "transaction-proofs")) return new Response(null,{status:error ? 500 : 404});
  return protectedStorageResponse({
    request,bucket:data.bucket,storagePath:data.path,contentType:"application/octet-stream",
    contentDisposition:`attachment; filename*=UTF-8''${encodeURIComponent(data.name)}`,
  });
}
