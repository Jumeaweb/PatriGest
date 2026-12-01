"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { checkoutCycle, CheckoutError, checkoutMessages } from "./checkout";
import { openTestCheckout } from "./checkout-service";

export async function startTestCheckout(_previous: { error: string | null }, form: FormData): Promise<{ error: string | null }> {
  const input = z.object({ cycle: checkoutCycle, version: z.string().regex(/^[0-9a-f]{32}$/),
    consent: z.literal("yes"), conversion: z.union([z.literal("yes"), z.null()]) }).safeParse({
    cycle: form.get("cycle"), version: form.get("version"), consent: form.get("consent"), conversion: form.get("conversion"),
  });
  if (!input.success) return { error: "Sélectionnez une périodicité et confirmez les conditions de souscription." };
  let url: string;
  try {
    url = await openTestCheckout({ cycle: input.data.cycle, version: input.data.version, conversion: input.data.conversion === "yes" });
  } catch (error) {
    if (error instanceof CheckoutError) return { error: error.message };
    if (error instanceof Error && error.message === "UNAUTHENTICATED") return { error: "Reconnectez-vous pour souscrire." };
    if (error instanceof Error && error.message === "APPLICATION_ACCESS_DENIED") return { error: checkoutMessages.disabled };
    return { error: checkoutMessages.temporary };
  }
  redirect(url);
}
