"use client";

import { useActionState } from "react";
import { reviewBillingOperationAction } from "../billing-operations-actions";

export function BillingOperationReviewForm({ id }: { id: string }) {
  const [message, action, pending] = useActionState(reviewBillingOperationAction, null);
  return (
    <form action={action} className="mt-2 space-y-2">
      <input type="hidden" name="anomaly" value={id} />
      <label className="block text-xs font-semibold">
        Commentaire d’examen
        <textarea name="comment" required maxLength={500} rows={2}
          className="mt-1 block w-full rounded-lg border border-slate-300 bg-white p-2 text-sm font-normal" />
      </label>
      {message && <p role="alert" className="text-sm text-red-700">{message}</p>}
      <button type="submit" className="button button-secondary" disabled={pending}>
        {pending ? "Enregistrement…" : "Marquer comme examinée"}
      </button>
    </form>
  );
}
