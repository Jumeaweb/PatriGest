import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { renderInventoryPdf } from "@/domains/patrimony-inventories/pdf";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: {
  params: Promise<{ protectedPersonId: string; versionId: string }>;
}) {
  const { protectedPersonId, versionId } = await params;
  if (![protectedPersonId, versionId].every((id) => z.uuid().safeParse(id).success)) return new Response(null,{status:404});
  const auth = await getAuthenticatedUser().catch(() => null);
  if (!auth) return new Response(null,{status:404});
  const { supabase } = auth;
  const { data: version, error } = await supabase.from("patrimony_inventory_versions").select("*").eq("id",versionId).maybeSingle();
  if (error || !version) return new Response(null,{status:error ? 500 : 404});
  const { data: inventory } = await supabase.from("patrimony_inventories").select("id")
    .eq("protected_person_id",protectedPersonId).eq("id",version.inventory_id).maybeSingle();
  if (!inventory) return new Response(null,{status:404});
  const pdf = await renderInventoryPdf(version);
  return new Response(new Uint8Array(pdf),{headers:{
    "Content-Type":"application/pdf",
    "Content-Disposition":`attachment; filename="inventaire-v${version.version_number}.pdf"`,
    "Cache-Control":"private, no-store",
    "X-Content-Type-Options":"nosniff",
  }});
}
