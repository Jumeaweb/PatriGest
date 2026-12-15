"use server";

import { isBankImportPreviewEnabled } from "./bank-import-availability";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import type { Database } from "@/types/database";
import { canonicalCreditorIcs, normalizeCreditorName, type PreferenceRequest, type PreferenceResult } from "./bank-label-preference";

const label = z.string().trim().min(1).max(160).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const creditorName = z.string().max(180).refine((value) => Boolean(normalizeCreditorName(value))).optional();
const revision = z.number().int().min(1).max(2147483647);
const requestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list") }),
  z.strictObject({ kind: z.literal("create"), creditorIcs: z.string().max(80), label, creditorName }),
  z.strictObject({ kind: z.literal("update"), id: z.uuid(), revision, label, creditorName }),
  z.strictObject({ kind: z.literal("delete"), id: z.uuid(), revision }),
]);

function project(row: Pick<Database["public"]["Tables"]["bank_label_preferences"]["Row"], "id" | "creditor_ics" | "creditor_name" | "label" | "revision">) {
  return { id: row.id, creditorIcs: row.creditor_ics, creditorName: row.creditor_name, label: row.label, revision: row.revision };
}

const accessDenied = { ok: false, message: "Accès au dossier refusé." } as const;

export async function bankLabelPreferenceAction(dossierId: string, input: PreferenceRequest): Promise<PreferenceResult> {
  if (!isBankImportPreviewEnabled()) return accessDenied;
  const parsed = requestSchema.safeParse(input);
  if (!z.uuid().safeParse(dossierId).success || !parsed.success) return { ok: false, message: "Préférence invalide." };
  const request = parsed.data;
  try {
    const { supabase } = await getAuthenticatedUser();
    if (request.kind === "list") {
      const authority = await supabase.rpc("can_manage_protected_person", { person_id: dossierId });
      if (authority.error || !authority.data) return accessDenied;
      const preferences = [];
      const pageSize = 500;
      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supabase.from("bank_label_preferences").select("id,creditor_ics,creditor_name,label,revision")
          .eq("protected_person_id", dossierId).eq("identity_version", 1).order("id").range(offset, offset + pageSize - 1);
        if (error) return { ok: false, message: "Impossible de charger les préférences." };
        preferences.push(...data.map(project));
        if (data.length < pageSize) break;
      }
      return { ok: true, preferences };
    }

    if (request.kind === "delete") {
      const { error } = await supabase.rpc("delete_bank_label_preference", {
        p_dossier_id: dossierId, p_preference_id: request.id, p_expected_revision: request.revision,
      });
      return error ? failure(error.code) : { ok: true };
    }

    const creditorIcs = request.kind === "create" ? canonicalCreditorIcs(request.creditorIcs) : null;
    if (request.kind === "create" && !creditorIcs) return { ok: false, message: "Identifiant créancier SEPA invalide." };
    const { data, error } = await supabase.rpc("save_bank_label_preference_with_creditor_name", {
      p_creditor_name: normalizeCreditorName(request.creditorName) ?? null,
      p_dossier_id: dossierId, p_label: request.label,
      ...(request.kind === "update"
        ? { p_preference_id: request.id, p_expected_revision: request.revision }
        : { p_ics: creditorIcs! }),
    });
    return error ? failure(error.code) : { ok: true, saved: project(data) };
  } catch (error) {
    if (error instanceof Error && ["UNAUTHENTICATED", "APPLICATION_ACCESS_DENIED"].includes(error.message)) return accessDenied;
    return failure(undefined);
  }
}

function failure(code: string | undefined): PreferenceResult {
  if (code === "42501") return accessDenied;
  if (code === "40001") return { ok: false, message: "La préférence a changé depuis sa lecture. Actualisez la liste avant de réessayer." };
  if (code === "55000") return { ok: false, message: "Le dossier est archivé ou en cours d’effacement." };
  if (code === "22023") return { ok: false, message: "Les informations de la préférence sont invalides." };
  return { ok: false, message: "L’opération a échoué. Les corrections locales sont conservées." };
}
