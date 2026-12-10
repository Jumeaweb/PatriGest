import type { Database } from "@/types/database";
import type { PlatformUserSummary } from "../services/administration-service";
import { DeleteUserButton } from "./delete-user-button";
import { ResendActivationEmailButton } from "./registration-review-actions";
import { PrivateAccountSuspensionForm } from "./private-account-forms";

type Access = Database["public"]["Functions"]["get_private_account_suspensions"]["Returns"];

export function AdministrationUsersTable({ users, access }: { users: PlatformUserSummary[]; access: Access }) {
  const accessByUser = new Map(access.map((entry) => [entry.user_id, entry]));
  return <div className="mt-4 grid gap-3 md:grid-cols-2">
    {users.map((user) => {
      const current = accessByUser.get(user.id);
      const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ");
      const mode = user.isPlatformAdmin ? "Administrateur" : user.accountMode === "autonomous"
        ? "Autonome" : user.accountMode === "collaborator" ? "Collaborateur" : "Mode non défini";
      const status = current?.suspended ? "Suspendu" : user.authorizationStatus === "pending" ? "En attente"
        : current?.restricted ? "Sans accès" : current ? "Actif" : "État indisponible";
      const shares = user.effectiveSharedAccess;
      return <article key={user.id} className="min-w-0 space-y-3 rounded-xl border border-slate-200 bg-white p-4">
        <header><h2 className="break-words font-bold">{fullName || user.email || "Compte sans nom"}</h2><p className="break-all text-sm text-slate-600">{user.email}</p></header>
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-slate-600">Mode et statut</dt><dd className="font-semibold">{mode} · {status}</dd></div>
          <div><dt className="text-slate-600">Adresse e-mail</dt><dd>{user.emailConfirmed ? "Confirmée" : "En attente de confirmation"}</dd></div>
          {user.accountMode === "autonomous" && <div><dt className="text-slate-600">Dossiers possédés</dt><dd>{user.ownedDossiers} dont {user.activeOwnedDossiers} actifs</dd></div>}
          {user.accountMode === "collaborator" && <div><dt className="text-slate-600">Dossiers accessibles</dt><dd>{shares ? <>{shares.total} · {shares.manager} gestion · {shares.readOnly} lecture</> : "Indisponible"}</dd></div>}
        </dl>
        {current?.reason && <p className="break-words text-sm text-slate-600">Dernier motif administratif : {current.reason}</p>}
        {current && (current.suspended || !current.restricted) && user.authorizationStatus === "active" && !user.isPlatformAdmin
          && <PrivateAccountSuspensionForm userId={user.id} suspended={current.suspended} />}
        {user.canResendActivationEmail && !current?.restricted && <ResendActivationEmailButton userId={user.id} email={user.email} />}
        {user.canDelete ? <DeleteUserButton userId={user.id} name={fullName} email={user.email} />
          : user.deletionBlockReasons.length > 0 && <p className="text-xs text-slate-600">Suppression indisponible · {user.deletionBlockReasons.join(", ")}</p>}
      </article>;
    })}
  </div>;
}
