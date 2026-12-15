"use server";

import { isBankImportPreviewEnabled } from "./bank-import-availability";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import type { Database } from "@/types/database";
import { resolveTransactionClassification } from "@/domains/transactions/services/transaction-classification";
import { canonicalCreditorIcs, normalizeCreditorName } from "./bank-label-preference";
import type { ClassificationAction, ClassificationRequest } from "./bank-classification";

const creditorName = z.string().max(180).refine((value) => Boolean(normalizeCreditorName(value))).optional();
const revision = z.number().int().min(1).max(2147483647);
const choice = { categoryId: z.uuid(), precision: z.string().trim().refine((value) => [...value].length <= 160 && !/[\p{Cc}]/u.test(value)) };
const schema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("list") }),
  z.strictObject({ kind: z.literal("create"), creditorIcs: z.string().max(80), creditorName, ...choice }),
  z.strictObject({ kind: z.literal("update"), id: z.uuid(), revision, creditorName, ...choice }),
  z.strictObject({ kind: z.literal("delete"), id: z.uuid(), revision }),
]);
const accessDenied = { ok: false, message: "Accès au dossier refusé." } as const;

function project(row: Pick<Database["public"]["Tables"]["bank_classification_preferences"]["Row"],
  "id" | "creditor_ics" | "creditor_name" | "official_category_id" | "classification_precision" | "revision">) {
  return { id: row.id, creditorIcs: row.creditor_ics, creditorName: row.creditor_name, categoryId: row.official_category_id,
    precision: row.classification_precision ?? "", revision: row.revision };
}

function failure(code?: string): Awaited<ReturnType<ClassificationAction>> {
  if (code === "42501") return accessDenied;
  if (code === "40001") return { ok: false, message: "La préférence a changé. Actualisez avant de réessayer." };
  if (code === "55000") return { ok: false, message: "Le dossier est archivé ou en cours d’effacement." };
  if (code === "22023") return { ok: false, message: "La rubrique, sa précision ou l’identifiant SEPA sont incompatibles." };
  return { ok: false, message: "La préférence n’a pas pu être traitée. La classification saisie est conservée." };
}

export async function bankClassificationAction(dossierId: string, input: ClassificationRequest): ReturnType<ClassificationAction> {
  if (!isBankImportPreviewEnabled()) return accessDenied;
  if (!z.uuid().safeParse(dossierId).success) return accessDenied;
  const parsed = schema.safeParse(input);
  if (!parsed.success) return failure("22023");
  const request = parsed.data;
  try {
    const { supabase, userId } = await getAuthenticatedUser();
    const authority = await supabase.rpc("can_manage_protected_person", { person_id: dossierId });
    if (authority.error || !authority.data) return accessDenied;
    if (request.kind === "list") {
      const entries = [];
      const size = 500;
      for (let offset = 0; ; offset += size) {
        const { data, error } = await supabase.from("bank_classification_preferences")
          .select("id,creditor_ics,creditor_name,official_category_id,classification_precision,revision")
          .eq("protected_person_id", dossierId).eq("identity_version", 1).order("id").range(offset, offset + size - 1);
        if (error) return failure(error.code);
        entries.push(...data.map(project));
        if (data.length < size) return { ok: true, entries };
      }
    }
    if (request.kind === "delete") {
      const { error } = await supabase.rpc("delete_bank_classification_preference", {
        p_dossier_id: dossierId, p_preference_id: request.id, p_expected_revision: request.revision,
      });
      return error ? failure(error.code) : { ok: true };
    }
    const creditorIcs = request.kind === "create" ? canonicalCreditorIcs(request.creditorIcs) : null;
    if (request.kind === "create" && !creditorIcs) return failure("22023");
    try {
      const resolved = await resolveTransactionClassification({ supabase, userId, transactionType: "expense",
        categoryId: request.categoryId, classificationPrecision: request.precision, requirePrecision: true });
      if (resolved.officialCategoryId !== request.categoryId || (resolved.classificationPrecision ?? "") !== request.precision)
        return failure("22023");
    } catch { return failure("22023"); }
    const { data, error } = await supabase.rpc("save_bank_classification_preference_with_creditor_name", {
      p_creditor_name: normalizeCreditorName(request.creditorName) ?? null,
      p_dossier_id: dossierId, p_category_id: request.categoryId,
      ...(request.precision ? { p_precision: request.precision } : {}),
      ...(request.kind === "update" ? { p_preference_id: request.id, p_expected_revision: request.revision } : { p_ics: creditorIcs! }),
    });
    return error ? failure(error.code) : { ok: true, saved: project(data) };
  } catch (error) {
    if (error instanceof Error && ["UNAUTHENTICATED", "APPLICATION_ACCESS_DENIED"].includes(error.message)) return accessDenied;
    return failure();
  }
}
