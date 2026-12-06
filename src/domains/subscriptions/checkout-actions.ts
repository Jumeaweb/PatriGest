"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { checkoutCycle, CheckoutError, checkoutMessages } from "./checkout";
import { changeTestTrialSchedule, openTestCheckout } from "./checkout-service";
import { cancelTestBillingAtCadence, openBillingPortal, planTestCadenceChange, resumeTestBillingRenewal } from "./billing-account-service";

export async function startTestCheckout(_previous: { error: string | null }, form: FormData): Promise<{ error: string | null }> {
  const input = z.object({ cycle: checkoutCycle, version: z.string().regex(/^[0-9a-f]{32}$/),
    consent: z.literal("yes"), conversion: z.union([z.literal("yes"), z.null()]), mode: z.enum(["test", "live"]) }).safeParse({
    cycle: form.get("cycle"), version: form.get("version"), consent: form.get("consent"), conversion: form.get("conversion"),
    mode: form.get("mode") ?? "test",
  });
  if (!input.success) return { error: "Sélectionnez une périodicité et confirmez les conditions de souscription." };
  let url: string;
  try {
    const offer = { cycle: input.data.cycle, version: input.data.version, conversion: input.data.conversion === "yes" };
    try {
      url = await openTestCheckout(offer, input.data.mode);
    } catch (error) {
      if (!(error instanceof CheckoutError) || error.issue !== "expired") throw error;
      url = await openTestCheckout(offer, input.data.mode);
    }
  } catch (error) {
    if (error instanceof CheckoutError) return { error: error.message };
    if (error instanceof Error && error.message === "UNAUTHENTICATED") return { error: "Reconnectez-vous pour souscrire." };
    if (error instanceof Error && error.message === "APPLICATION_ACCESS_DENIED") return { error: checkoutMessages.disabled };
    return { error: checkoutMessages.temporary };
  }
  redirect(url);
}

export async function startBillingPortal(): Promise<{ error: string | null }> {
  let url: string | null = null;
  try {
    url = await openBillingPortal();
  } catch {
    return { error: "Le portail Stripe est temporairement indisponible." };
  }
  if (!url) return { error: "Le portail Stripe est indisponible pour ce compte." };
  redirect(url);
}

export async function updateTestTrialSchedule(_previous: { error: string | null }, form: FormData) {
  const input = z.object({ attempt: z.uuid(), operation: z.enum(["plan", "cancel"]), mode: z.enum(["test", "live"]) }).safeParse({
    attempt: form.get("attempt"), operation: form.get("operation"), mode: form.get("mode") ?? "test",
  });
  if (!input.success) return { error: "Action indisponible pour cette tentative." };
  try {
    const result = await changeTestTrialSchedule(input.data.attempt, input.data.operation, input.data.mode);
    revalidatePath("/parametres/compte");
    switch (result) {
      case "scheduled":
      case "accepted":
      case "refunded":
      case "canceled":
      case "done": return { error: null };
      case "busy": return { error: "Une opération est en cours. Actualisez puis réessayez." };
      case "consent": return { error: "Le consentement doit être renouvelé. Annulez cette demande avant de confirmer à nouveau." };
      case "elapsed": return { error: input.data.operation === "plan"
        ? "La programmation se ferme 90 secondes avant la fin de l’essai."
        : "L’annulation de la programmation n’a pas été enregistrée avant la fin de l’essai." };
      case "started": return { error: "Stripe indique que la facturation a démarré. L’annulation avant échéance est indisponible." };
      default: return { error: "L’état n’a pas pu être confirmé. Actualisez la page avant de réessayer." };
    }
  } catch {
    return { error: "L’opération n’a pas pu être confirmée. Réessayez depuis la même tentative." };
  }
}

export async function resumeBillingRenewal(_previous: { error: string | null; confirmed: boolean }, form: FormData) {
  const cancelAt = z.iso.datetime({ offset: true }).safeParse(form.get("cancelAt"));
  const failure = { error: "Impossible de confirmer la reprise du renouvellement. Vérifiez la situation dans le portail Stripe.", confirmed: false };
  if (!cancelAt.success || form.get("confirm") !== "yes") return failure;
  try {
    if (!await resumeTestBillingRenewal(cancelAt.data)) return failure;
  } catch {
    return failure;
  }
  revalidatePath("/parametres/compte");
  return { error: null, confirmed: true };
}

export async function planBillingCadence(_previous: { error: string | null }, form: FormData) {
  const input = z.object({ effective: z.iso.datetime({ offset: true }), cycle: checkoutCycle, confirm: z.literal("yes") })
    .safeParse({ effective: form.get("effective"), cycle: form.get("cycle"), confirm: form.get("confirm") });
  if (!input.success) return { error: "Confirmez la nouvelle périodicité et sa date d’effet." };
  try {
    if (await planTestCadenceChange(input.data.effective, input.data.cycle)) {
      revalidatePath("/parametres/compte");
      return { error: null };
    }
  } catch {
    return { error: "La programmation n’a pas pu être confirmée. Réessayez avec les mêmes informations." };
  }
  return { error: "Le changement est indisponible pour cette échéance. Vérifiez la résiliation ou la programmation existante." };
}

export async function cancelBillingAtCadence(_previous: { error: string | null; confirmed: boolean }, form: FormData) {
  const effective = z.iso.datetime({ offset: true }).safeParse(form.get("effective"));
  const failure = { error: "La résiliation n’est pas encore confirmée par Stripe. Actualisez et reprenez la même demande.", confirmed: false };
  if (!effective.success || form.get("confirm") !== "yes") return failure;
  try {
    if (!await cancelTestBillingAtCadence(effective.data)) return failure;
  } catch {
    return failure;
  }
  revalidatePath("/parametres/compte");
  return { error: null, confirmed: true };
}
