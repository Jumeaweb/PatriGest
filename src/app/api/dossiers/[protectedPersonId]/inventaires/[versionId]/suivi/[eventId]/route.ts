import { createHash } from "node:crypto";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { detectProofMimeType, MAX_PROOF_FILE_SIZE } from "@/domains/transactions/services/transaction-proof-file";
import { inventoryFollowUpBucket, inventoryFollowUpPath } from "@/domains/patrimony-inventories/follow-up-model";
import { createAdminClient } from "@/lib/supabase/admin";
import { protectedStorageResponse } from "@/lib/supabase/protected-storage-response";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ protectedPersonId: string; versionId: string; eventId: string }> };
const allowed = (...ids: string[]) => ids.every((id) => z.uuid().safeParse(id).success);
const response = (status: number) => new Response(null,{status,headers:{"Cache-Control":"private, no-store"}});

export async function POST(request: Request, { params }: Context) {
  const { protectedPersonId,versionId,eventId } = await params;
  if (!allowed(protectedPersonId,versionId,eventId)) return response(404);
  if (request.headers.get("content-type") !== "application/json") return response(415);
  const auth = await getAuthenticatedUser().catch(() => null);
  if (!auth) return response(404);
  const { supabase,userId } = auth;
  const { data: entry,error } = await supabase.from("patrimony_inventory_follow_up")
    .select("recorded_by,published_at,storage_path,size_bytes,mime_type,sha256").eq("id",eventId).eq("version_id",versionId).maybeSingle();
  if (error || !entry || entry.recorded_by !== userId ||
      entry.storage_path !== inventoryFollowUpPath(protectedPersonId,versionId,eventId)) return response(404);
  if (entry.published_at) return response(204);
  const admin = createAdminClient();
  const { data: blob,error: downloadError } = await admin.storage.from(inventoryFollowUpBucket).download(entry.storage_path);
  if (downloadError || !blob) return response(409);
  if (blob.size !== entry.size_bytes || blob.size > MAX_PROOF_FILE_SIZE) return response(422);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (detectProofMimeType(bytes) !== entry.mime_type || sha256 !== entry.sha256) return response(422);
  const result = await admin.rpc("publish_inventory_follow_up_file",{
    p_dossier:protectedPersonId,p_version:versionId,p_id:eventId,p_actor:userId,p_sha256:sha256,
  });
  if (result.error) return response(result.error.code === "42501" ? 404 : 500);
  return response(result.data ? 204 : 409);
}

export async function GET(request: Request, { params }: Context) {
  const { protectedPersonId,versionId,eventId } = await params;
  if (!allowed(protectedPersonId,versionId,eventId)) return response(404);
  const auth = await getAuthenticatedUser().catch(() => null);
  if (!auth) return response(404);
  const { data,error } = await auth.supabase.rpc("get_inventory_follow_up_file",{
    p_dossier:protectedPersonId,p_version:versionId,p_id:eventId,
  }).maybeSingle();
  if (error || !data) return response(error ? 500 : 404);
  return protectedStorageResponse({
    request,bucket:inventoryFollowUpBucket,storagePath:data.path,contentType:data.mime,
    contentDisposition:`attachment; filename*=UTF-8''${encodeURIComponent(data.name)}`,
  });
}
