"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import type { Json } from "@/types/database";
import { inventoryCategories } from "./model";

const amount = z.number().finite().min(-999999999999.99).max(999999999999.99);
const date = z.iso.date();
const id = z.uuid();
const category = z.enum(Object.keys(inventoryCategories) as [keyof typeof inventoryCategories, ...(keyof typeof inventoryCategories)[]]);
const value = z.object({
  amount: amount.nullable(),
  valuedOn: date.nullable(),
  valueState: z.enum(["known", "unknown", "absent", "not_applicable"]),
});
const edit = value.extend({
  lineId: id,
  note: z.string().max(1500),
  sharePercent: z.number().positive().max(100).nullable(),
});
const add = value.extend({
  section: z.enum(["accounts", "property", "other", "debts"]),
  designation: z.string().trim().min(1).max(200),
  category: category.nullable(),
  keep: z.boolean(),
  acquiredOn: date.nullable(),
});

type MutationResult<T> = { data: T } | { error: string };
const invalid = { error: "Vérifiez les informations saisies." };

function inventoryError(code: string, message?: string) {
  if ((code === "PIV02" || code === "PIV03") && message) return { error: message };
  if (code === "PIV02") return { error: "Cet inventaire est déjà validé." };
  if (code === "40001") return { error: "Ce brouillon a changé dans une autre session. Rechargez la page pour voir la version enregistrée." };
  if (code === "PIV01") return { error: "La source a changé. Actualisez le brouillon avant de confirmer la présence." };
  if (code === "42501") return { error: "Vous n’avez plus le droit de modifier cet inventaire." };
  if (code.startsWith("22") || code.startsWith("23")) return invalid;
  return { error: "L’enregistrement a échoué. Vérifiez la connexion et réessayez." };
}

export async function openInventory(dossierId: string, referenceDate: string): Promise<MutationResult<string>> {
  if (!id.safeParse(dossierId).success || !date.safeParse(referenceDate).success) return invalid;
  const { supabase } = await getAuthenticatedUser();
  const { data, error } = await supabase.rpc("open_patrimony_inventory", { p_dossier: dossierId, p_date: referenceDate });
  return error ? inventoryError(error.code) : { data };
}

export async function changeInventory(
  dossierId: string, draftId: string, revision: number, action: "edit" | "add" | "refresh" | "confirm" | "presence", input: unknown,
): Promise<MutationResult<number>> {
  if (!id.safeParse(dossierId).success || !id.safeParse(draftId).success || !z.int().positive().safeParse(revision).success) return invalid;
  let payload: Json = {};
  if (action === "edit" || action === "add") {
    const validation = (action === "edit" ? edit : add).safeParse(input);
    if (!validation.success) return invalid;
    payload = validation.data;
  } else if (action === "presence") {
    const validation = z.object({ lineId: id }).safeParse(input);
    if (!validation.success) return invalid;
    payload = validation.data;
  } else if (action !== "refresh" && action !== "confirm") return invalid;
  const { supabase } = await getAuthenticatedUser();
  const { data, error } = await supabase.rpc("change_patrimony_inventory", {
    p_dossier: dossierId, p_inventory: draftId, p_revision: revision, p_action: action, p_input: payload,
  });
  return error ? inventoryError(error.code) : { data };
}

const itemForm = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), designation: z.string().trim().min(1).max(200), category, date: date.nullable() }),
  z.object({ action: z.literal("estimate"), item: id, date, amount: amount.nonnegative() }),
  z.object({ action: z.literal("dispose"), item: id, date }),
]);

export async function changeInventoryItem(dossierId: string, input: unknown): Promise<MutationResult<string>> {
  const validated = itemForm.safeParse(input);
  if (!id.safeParse(dossierId).success || !validated.success) return invalid;
  const entry = validated.data;
  const { supabase } = await getAuthenticatedUser();
  const { data, error } = await supabase.rpc("change_patrimony_inventory_item", {
    p_dossier: dossierId, p_action: entry.action,
    p_item: entry.action === "add" ? null : entry.item,
    p_category: entry.action === "add" ? entry.category : null,
    p_designation: entry.action === "add" ? entry.designation : null,
    p_date: entry.date,
    p_amount: entry.action === "estimate" ? entry.amount : null,
  });
  if (error) return inventoryError(error.code);
  revalidatePath(`/dossiers/${dossierId}/inventaires`);
  return { data };
}

const prepareSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("measure"), measureId: id }),
  z.object({ action: z.literal("formalities"), fields: z.record(z.string(), z.string().max(500)) }),
  z.object({ action: z.literal("right"), lineId: id, nature: z.string().max(120) }),
  z.object({ action: z.literal("link"), lineId: id, kind: z.enum(["bank","proof"]), documentId: id }),
  z.object({ action: z.literal("unlink"), lineId: id, evidenceId: id }),
]);

export async function prepareInventoryValidation(
  dossierId: string, draftId: string, revision: number, input: unknown,
): Promise<MutationResult<number>> {
  const validated = prepareSchema.safeParse(input);
  if (!id.safeParse(dossierId).success || !id.safeParse(draftId).success || !z.int().positive().safeParse(revision).success || !validated.success) return invalid;
  const entry = validated.data;
  const { supabase } = await getAuthenticatedUser();
  const { data, error } = await supabase.rpc("prepare_patrimony_inventory_validation", {
    p_dossier: dossierId, p_inventory: draftId, p_revision: revision, p_action: entry.action,
    p_input: entry.action === "formalities" ? entry.fields : entry,
  });
  return error ? inventoryError(error.code, error.message) : { data };
}

export async function finishInventory(
  dossierId: string, draftId: string, revision: number, action: "validate" | "rectify", reason: string,
): Promise<MutationResult<string>> {
  if (!id.safeParse(dossierId).success || !id.safeParse(draftId).success || !z.int().positive().safeParse(revision).success
    || !z.enum(["validate","rectify"]).safeParse(action).success || !z.string().max(1500).safeParse(reason).success) return invalid;
  const { supabase } = await getAuthenticatedUser();
  const { data, error } = await supabase.rpc("finish_patrimony_inventory", {
    p_dossier: dossierId, p_inventory: draftId, p_revision: revision, p_action: action, p_reason: reason,
  });
  return error ? inventoryError(error.code, error.message) : { data };
}
