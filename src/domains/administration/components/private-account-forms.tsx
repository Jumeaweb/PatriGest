"use client";

import { useActionState } from "react";
import { inviteAutonomousAccountAction } from "@/domains/access/actions";
import { initialAccessState } from "@/domains/access/state";
import { changePrivateAccountAccess } from "../private-account-actions";

export function PrivateAccountInvitationForm() {
  const [state, action, pending] = useActionState(inviteAutonomousAccountAction, initialAccessState);
  return <section className="mt-5 space-y-3 rounded-xl border border-slate-200 bg-white p-4">
    <h2 className="font-bold">Inviter un utilisateur autonome</h2>
    <p className="text-sm text-slate-600">Transmettez le lien privé à son destinataire. Une fois son adresse confirmée, vous pourrez activer son accès.</p>
    <form action={action} className="grid gap-3 sm:grid-cols-3">
      <label className="text-sm">Prénom<input className="auth-input" name="firstName" required maxLength={80} /></label>
      <label className="text-sm">Nom<input className="auth-input" name="lastName" required maxLength={80} /></label>
      <label className="text-sm">Adresse e-mail<input className="auth-input" name="email" type="email" required /></label>
      <button className="button button-primary sm:justify-self-start" disabled={pending}>Créer le lien privé</button>
    </form>
    {state.message && <p role="status" className="text-sm">{state.message}</p>}
    {state.invitationUrl && <label className="block text-sm">Lien valable sept jours
      <input className="auth-input font-mono" readOnly value={state.invitationUrl} onFocus={(event) => event.target.select()} />
    </label>}
  </section>;
}

export function PrivateAccountSuspensionForm({ userId, suspended }: { userId: string; suspended: boolean }) {
  const [message, action, pending] = useActionState(changePrivateAccountAccess, "");
  const label = suspended ? "Rétablir l’accès" : "Suspendre l’accès";
  return <details>
    <summary className="cursor-pointer font-semibold text-slate-700">{label}</summary>
    <form action={action} className="mt-2 space-y-2">
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="suspended" value={String(!suspended)} />
      <label className="block text-sm">Motif obligatoire<textarea name="reason" className="auth-input" required maxLength={500} /></label>
      <button className="button button-secondary" disabled={pending}>Confirmer la décision</button>
      {message && <p role="status" className="text-sm">{message}</p>}
    </form>
  </details>;
}
