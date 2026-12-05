"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { decidePaymentIncident } from "./services/payment-incidents-service";

const decision = z.object({
  id: z.uuid(), value: z.enum(["maintain", "suspend"]), reason: z.string().trim().min(1).max(500),
});

export async function decidePaymentIncidentAction(form: FormData) {
  const parsed = decision.safeParse({ id: form.get("incident"), value: form.get("decision"), reason: form.get("reason") });
  let saved = false;
  if (parsed.success) {
    const { id, value, reason } = parsed.data;
    try { saved = await decidePaymentIncident(id, value, reason); } catch { /* The provider or review could not be verified. */ }
  }
  if (saved) {
    revalidatePath("/administration");
    revalidatePath("/administration/incidents-paiement");
  }
  redirect(`/administration/incidents-paiement?incident=${saved ? "enregistre" : "refuse"}#incidents-stripe`);
}
