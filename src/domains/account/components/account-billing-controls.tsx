"use client";

import { useActionState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { startBillingPortal } from "@/domains/subscriptions/checkout-actions";

export function AccountBillingPortal() {
  const [state, action, pending] = useActionState(startBillingPortal, { error: null });
  return <form action={action} className="mt-4">
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Ouverture de Stripe…" : "Gérer la facturation dans Stripe"}
    </button>
    {state.error && <p role="alert" className="mt-2 text-sm text-red-800">{state.error}</p>}
  </form>;
}

export function AccountBillingRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    let remaining = 12;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      router.refresh();
      if (--remaining === 0) window.clearInterval(timer);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [active, router]);
  return null;
}
