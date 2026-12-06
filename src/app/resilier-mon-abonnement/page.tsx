import type { Metadata } from "next";
import Link from "next/link";
import { PublicFooter } from "@/components/marketing/public-footer";
import { PublicHeader } from "@/components/marketing/public-header";

export const metadata: Metadata = {
  title: "Résilier mon abonnement",
  description: "Accédez à la gestion de votre abonnement PatriGest et à sa résiliation.",
};

export default function CancelSubscriptionPage() {
  return <div className="min-h-screen bg-brand-background text-brand-foreground">
    <PublicHeader />
    <main className="mx-auto max-w-3xl px-5 py-12 sm:py-20">
      <h1 className="text-3xl font-bold">Résilier mon abonnement</h1>
      <p className="mt-4 leading-7 text-slate-700">
        Accédez à la rubrique Résiliation de Mon compte. Vous pourrez consulter la date de fin de
        votre abonnement avant de confirmer l’arrêt du renouvellement.
      </p>
      <Link href="/parametres/compte?vue=resiliation" className="button button-primary mt-6">
        Accéder à la résiliation
      </Link>
    </main>
    <PublicFooter />
  </div>;
}
