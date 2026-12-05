"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { anomalyId } from "./billing-operations-health";
import { requirePlatformAdministrator } from "./services/administration-service";

const reviewInput = z.object({ id: anomalyId, comment: z.string().trim().min(1).max(500) });

export async function reviewBillingOperationAction(_previous: string | null, form: FormData) {
  const { supabase } = await requirePlatformAdministrator();
  const review = reviewInput.safeParse({ id: form.get("anomaly"), comment: form.get("comment") });
  if (!review.success) return "Saisissez un commentaire de 1 à 500 caractères pour confirmer l’examen.";

  const { data, error } = await supabase.rpc("review_billing_operation_anomaly", {
    p_anomaly_id: review.data.id,
    p_comment: review.data.comment,
  });
  if (error || !data) return "L’examen n’a pas pu être enregistré. Actualisez la page et vérifiez l’anomalie.";

  revalidatePath("/administration");
  revalidatePath("/administration/infrastructure");
  return null;
}
