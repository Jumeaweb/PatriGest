import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { logoutAction } from "@/app/(auth)/actions";
import { hasRecoverableDossierInvitations } from "@/domains/access/services";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Accès en attente" };
export const dynamic = "force-dynamic";

export default async function AccessWaitingPage({
  searchParams,
}: {
  searchParams: Promise<{ verification?: string }>;
}) {
  const { verification } = await searchParams;
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) redirect("/connexion");

  const { data: access } = await supabase.rpc("get_private_application_access");
  if (access === "active") redirect("/tableau-de-bord");
  const pending = access === "pending";
  if (pending) {
    const { data: authorization } = await supabase.from("application_user_authorizations")
      .select("registration_intent").eq("user_id", userId).maybeSingle();
    if (authorization?.registration_intent === "collaborator"
      || await hasRecoverableDossierInvitations(userId).catch(() => false)) redirect("/invitations");
  }

  return <main className="flex min-h-screen items-center justify-center bg-[#F8FAFC] px-5 py-10">
    <section className="w-full max-w-lg rounded-2xl border border-[#E2E8F0] bg-white p-6 text-center shadow-[0_12px_36px_rgba(15,23,42,0.08)] sm:p-8">
      <p className="text-sm font-semibold text-[#2563EB]">PatriGest</p>
      <h1 className="mt-2 text-2xl font-bold tracking-tight">{pending ? "Votre inscription est en cours de validation" : access === "suspended" ? "Accès suspendu" : "Accès non activé"}</h1>
      <p className="mt-3 text-sm leading-6 text-[#64748B]">
        {!pending
          ? "Votre compte ne dispose pas d’un accès actif à PatriGest."
          : "Votre adresse e-mail a bien été confirmée. Votre inscription doit maintenant être validée avant que vous puissiez accéder à PatriGest."}
      </p>
      {pending && <p className="mt-2 text-sm leading-6 text-[#64748B]">Vous recevrez un e-mail dès que votre accès sera activé.</p>}
      {pending && verification === "1" && (
        <p role="status" className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm leading-6 text-blue-900">
          Votre compte est toujours en attente de validation par l&apos;administrateur.
          Vous recevrez un e-mail dès son activation. Pensez à vérifier également vos courriers indésirables.
        </p>
      )}
      <div className="mt-6 flex flex-col justify-center gap-2 sm:flex-row">
        {pending && <Link href="/acces-en-attente?verification=1" prefetch={false} className="button button-primary">Vérifier mon accès</Link>}
        <form action={logoutAction}><button type="submit" className="button button-secondary">Se déconnecter</button></form>
      </div>
    </section>
  </main>;
}
