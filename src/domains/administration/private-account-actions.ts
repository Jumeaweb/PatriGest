"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePlatformAdministrator } from "./services/administration-service";

const suspensionInput = z.object({
  userId: z.uuid(),
  suspended: z.enum(["true", "false"]),
  reason: z.string().trim().min(1).max(500),
});

export async function changePrivateAccountAccess(_state: string, formData: FormData) {
  const { supabase } = await requirePlatformAdministrator();
  const input = suspensionInput.safeParse({
    userId: formData.get("userId"),
    suspended: formData.get("suspended"),
    reason: formData.get("reason"),
  });
  if (!input.success) return "Un motif est obligatoire (500 caractères au maximum).";
  const { error } = await supabase.rpc("set_private_account_suspension", {
    p_user_id: input.data.userId,
    p_suspended: input.data.suspended === "true",
    p_reason: input.data.reason,
  });
  if (error) return "L’accès de ce compte n’a pas pu être modifié.";
  revalidatePath("/administration/utilisateurs");
  return "Décision enregistrée.";
}
