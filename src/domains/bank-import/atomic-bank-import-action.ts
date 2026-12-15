"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import type { ImportAction } from "./atomic-bank-import";
import type { Json } from "@/types/database";

import { isBankImportWriteEnabled } from "./bank-import-availability";
import { bankImportPayloadSchema } from "./bank-import-payload-schema";

const response = z.strictObject({ count: z.number().int().positive(), credit: z.number().int().nonnegative(),
  debit: z.number().int().nonnegative(), replayed: z.boolean() });
const unavailable = { ok: false, message: "Enregistrement non confirmé. Conservez cette prévisualisation et réessayez avec les mêmes choix." } as const;

export async function confirmBankImport(dossierId: string, accountId: string, payload: Parameters<ImportAction>[0]): ReturnType<ImportAction> {
  if (!isBankImportWriteEnabled()) return { ok: false, message: "Import bancaire indisponible." };
  if (!z.uuid().safeParse(dossierId).success || !z.uuid().safeParse(accountId).success)
    return { ok: false, message: "Compte ou dossier invalide." };
  const parsed = bankImportPayloadSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, message: "Les opérations, la période ou la confirmation sont invalides." };
  try {
    const { supabase } = await getAuthenticatedUser();
    const { data, error } = await supabase.rpc("confirm_bank_import", {
      p_dossier_id: dossierId, p_account_id: accountId, p_payload: parsed.data as Json,
    });
    if (error) {
      if (["22023", "40001", "55000", "23505", "42501"].includes(error.code))
        return { ok: false, message: error.code === "23505" ? "Une opération a déjà été associée ou le reçu est obsolète. Relancez la comparaison." : error.message };
      return unavailable;
    }
    const result = response.safeParse(data);
    if (!result.success) return unavailable;
    revalidatePath(`/dossiers/${dossierId}/comptes/${accountId}/operations`);
    return { ok: true, result: result.data };
  } catch {
    return unavailable;
  }
}
