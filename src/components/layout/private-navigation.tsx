"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { ClipboardList, CreditCard, FolderOpen, History, LayoutDashboard, LayoutGrid, LogOut, Megaphone, Menu, Scale, ServerCog, Settings, ShieldCheck, UserRound, Users, WalletCards, X, type LucideIcon } from "lucide-react";
import { logoutAction } from "@/app/(auth)/actions";
import { AppConfirmDialog } from "@/components/ui/app-confirm-dialog";
import { APP_NAME, APP_VERSION } from "@/lib/app";

export type PrivateSection = "dashboard" | "dossiers" | "settings" | "account" | "administration" | "administration-requests" | "administration-users" | "administration-communications" | "administration-payment-incidents" | "administration-infrastructure" | "history";
export type DossierSection = "dashboard" | "patrimony" | "overview" | "accounts" | "operations" | "periods" | "access" | "properties" | "debts" | "reports";
export type PrivateDossierContext = { id: string; name: string; current: DossierSection; accessRole?: "owner" | "manager" | "read_only" };
type NavigationItem = { label: string; href: string; icon: LucideIcon; active: boolean; count?: number; countLabel?: string };

export function PrivateNavigation({ current, dossier, isPlatformAdmin = false, paymentIncidentCount, infrastructureCount }: { current: PrivateSection; dossier?: PrivateDossierContext; isPlatformAdmin?: boolean; paymentIncidentCount?: number; infrastructureCount?: number }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const principal: NavigationItem[] = isPlatformAdmin ? [
    { label: "Tableau de bord", href: "/administration", icon: LayoutDashboard, active: current === "administration" },
    { label: "Inscriptions à valider", href: "/administration/demandes", icon: ShieldCheck, active: current === "administration-requests" },
    { label: "Comptes utilisateurs", href: "/administration/utilisateurs", icon: Users, active: current === "administration-users" },
    { label: "Communication utilisateurs", href: "/administration/communication", icon: Megaphone, active: current === "administration-communications" },
    { label: "Incidents de paiement", href: "/administration/incidents-paiement", icon: CreditCard, active: current === "administration-payment-incidents", count: paymentIncidentCount },
    { label: "Infrastructure", href: "/administration/infrastructure", icon: ServerCog, active: current === "administration-infrastructure", count: infrastructureCount, countLabel: "anomalies techniques à examiner" },
  ] : [
    { label: "Tableau de bord", href: "/tableau-de-bord", icon: LayoutDashboard, active: current === "dashboard" },
    { label: "Dossiers", href: "/dossiers", icon: FolderOpen, active: current === "dossiers" && !dossier },
    { label: "Catégories", href: "/parametres/categories", icon: Settings, active: current === "settings" },
  ];
  const dossierItems: NavigationItem[] = dossier ? [
    { label: "Tableau de bord", href: `/dossiers/${dossier.id}/tableau-de-bord`, icon: LayoutDashboard, active: dossier.current === "dashboard" },
    { label: "Patrimoine", href: `/dossiers/${dossier.id}?vue=patrimoine`, icon: Scale, active: dossier.current === "patrimony" || dossier.current === "properties" || dossier.current === "debts" },
    { label: "Gestion financière", href: `/dossiers/${dossier.id}/comptes`, icon: WalletCards, active: dossier.current === "accounts" || dossier.current === "operations" },
    { label: "Comptes de gestion", href: `/dossiers/${dossier.id}/comptes-de-gestion`, icon: ClipboardList, active: dossier.current === "reports" },
    { label: "Informations du dossier", href: `/dossiers/${dossier.id}`, icon: LayoutGrid, active: dossier.current === "overview" },
    ...(dossier.accessRole === "owner" || dossier.accessRole === "manager" ? [{ label: "Partage du dossier", href: `/dossiers/${dossier.id}/acces`, icon: Users, active: dossier.current === "access" }] : []),
  ] : [];

  const homeHref = isPlatformAdmin ? "/administration" : "/tableau-de-bord";

  useEffect(() => {
    if (!open) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") { setOpen(false); triggerRef.current?.focus(); return; }
      if (event.key !== "Tab") return;
      const focusable = drawerRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])');
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => { document.body.style.overflow = previousOverflow; document.removeEventListener("keydown", handleKeyDown); };
  }, [open]);

  const navigation = <NavigationContent current={current} principal={principal} principalLabel={isPlatformAdmin ? "Administration" : "Principal"} homeHref={homeHref} dossier={isPlatformAdmin ? undefined : dossier} dossierItems={isPlatformAdmin ? [] : dossierItems} onNavigate={() => setOpen(false)} />;
  return <>
    <aside className="sticky top-0 hidden h-screen w-[248px] shrink-0 flex-col overflow-y-auto border-r border-brand-accent/25 bg-brand-navigation text-brand-foreground lg:flex" aria-label="Navigation privée">{navigation}</aside>
    <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-brand-accent/25 bg-brand-navigation px-5 text-brand-foreground lg:hidden">
      <button ref={triggerRef} type="button" className="focus-ring -ml-2 flex size-10 items-center justify-center rounded-xl text-brand-foreground hover:bg-white/35" aria-label="Ouvrir le menu" aria-expanded={open} aria-controls="mobile-private-navigation" onClick={() => setOpen(true)}><Menu aria-hidden="true" size={22} /></button>
      <Link href={homeHref} className="focus-ring flex items-center rounded-lg bg-white/85 p-1" aria-label={`${APP_NAME}, accueil`}><Image src="/logos/patrigest-symbol.png" alt={APP_NAME} width={298} height={270} priority className="h-9 w-auto" /></Link>
      <span className="size-10" aria-hidden="true" />
    </header>
    {open && <div className="fixed inset-0 z-50 lg:hidden">
      <button type="button" className="absolute inset-0 bg-slate-950/40" aria-label="Fermer le menu" onClick={() => setOpen(false)} />
      <aside ref={drawerRef} id="mobile-private-navigation" role="dialog" aria-modal="true" aria-label="Menu de navigation" className="relative flex h-full w-[min(86vw,320px)] flex-col overflow-y-auto bg-brand-navigation text-brand-foreground shadow-2xl">
        <div className="flex h-16 shrink-0 items-center justify-between border-b border-brand-accent/25 px-5"><span className="flex items-center rounded-lg bg-white/85 p-1"><Image src="/logos/patrigest-symbol.png" alt={APP_NAME} width={298} height={270} className="h-9 w-auto" /></span><button ref={closeRef} type="button" className="focus-ring flex size-10 items-center justify-center rounded-xl text-brand-foreground hover:bg-white/35" aria-label="Fermer le menu" onClick={() => setOpen(false)}><X aria-hidden="true" size={21} /></button></div>
        {navigation}
      </aside>
    </div>}
  </>;
}

function NavigationContent({ current, principal, principalLabel, homeHref, dossier, dossierItems, onNavigate }: { current: PrivateSection; principal: NavigationItem[]; principalLabel: string; homeHref: string; dossier?: PrivateDossierContext; dossierItems: NavigationItem[]; onNavigate: () => void }) {
  return <div className="flex min-h-full flex-1 flex-col px-4 py-5">
    <Link href={homeHref} onClick={onNavigate} className="focus-ring mb-7 flex items-center gap-3 rounded-xl px-2"><span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white/85 p-1"><Image src="/logos/patrigest-symbol.png" alt="" width={298} height={270} className="h-8 w-auto" /></span><span className="min-w-0"><span className="block font-bold leading-tight">{APP_NAME}</span><span className="block text-xs text-brand-foreground/70">v{APP_VERSION}</span></span></Link>
    <NavigationGroup label={principalLabel} items={principal} onNavigate={onNavigate} />
    {dossier && <div className="mt-7 min-w-0"><p className="px-3 text-xs font-bold uppercase tracking-[0.12em] text-brand-foreground/65">Dossier en cours</p><p className="mt-2 truncate px-3 text-sm font-bold text-brand-foreground" title={dossier.name}>{dossier.name}</p><div className="mt-2 space-y-1"><NavigationLinks items={dossierItems} onNavigate={onNavigate} /></div></div>}
    <div className="mt-auto space-y-1 border-t border-brand-accent/25 pt-4"><NavigationLinks items={[{ label: "Mon compte", href: "/parametres/compte", icon: UserRound, active: current === "account" }, { label: "Historique des versions", href: "/historique-versions", icon: History, active: current === "history" }]} onNavigate={onNavigate} /><LogoutConfirmation /><Link href="/historique-versions" onClick={onNavigate} className="focus-ring ml-3 inline-block rounded text-xs text-brand-foreground/65 hover:text-brand-foreground">{APP_NAME} v{APP_VERSION}</Link></div>
  </div>;
}

function LogoutConfirmation() {
  const [open, setOpen] = useState(false);

  return <>
    <button type="button" className="focus-ring flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-brand-foreground/80 transition-colors hover:bg-white/35 hover:text-brand-foreground" onClick={() => setOpen(true)}><LogOut aria-hidden="true" size={18} />Déconnexion</button>
    <AppConfirmDialog
      open={open}
      title="Se déconnecter ?"
      description="Vous allez être déconnecté de PatriGest."
      onClose={() => setOpen(false)}
      actions={<form action={logoutAction}><LogoutSubmitButton /></form>}
    />
  </>;
}

function LogoutSubmitButton() {
  const { pending } = useFormStatus();
  return <button type="submit" className="button button-primary" disabled={pending}>{pending ? "Déconnexion…" : "Se déconnecter"}</button>;
}

function NavigationGroup({ label, items, onNavigate }: { label: string; items: NavigationItem[]; onNavigate: () => void }) { return <div><p className={`px-3 text-xs font-bold uppercase tracking-[0.12em] ${label === "Administration" ? "text-red-700" : "text-brand-foreground/65"}`}>{label}</p><div className="mt-2 space-y-1"><NavigationLinks items={items} onNavigate={onNavigate} /></div></div>; }
function NavigationLinks({ items, onNavigate }: { items: NavigationItem[]; onNavigate: () => void }) { return items.map((item) => { const Icon = item.icon; return <Link key={item.href} href={item.href} onClick={onNavigate} aria-current={item.active ? "page" : undefined} className={`focus-ring flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-semibold transition-colors ${item.active ? "bg-white/80 text-brand-foreground ring-1 ring-brand-gold/70" : "text-brand-foreground/80 hover:bg-white/35 hover:text-brand-foreground"}`}><Icon aria-hidden="true" className="shrink-0" size={18} /><span>{item.label}</span>{Boolean(item.count) && <span className="ml-auto shrink-0 rounded-full bg-orange-100 px-2 py-0.5 text-xs text-orange-950" aria-label={`${item.count} ${item.countLabel ?? "incidents nécessitant une décision"}`}>{item.count}</span>}</Link>; }); }
