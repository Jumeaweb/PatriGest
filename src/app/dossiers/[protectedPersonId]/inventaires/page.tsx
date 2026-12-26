import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { PrivateShell } from "@/components/layout/private-shell";
import { AppBreadcrumb } from "@/components/ui/app-breadcrumb";
import { PatrimonyNavigation } from "@/domains/assets-liabilities/components/patrimony-navigation";
import { InventoryCreateForm, InventoryEditor } from "@/domains/patrimony-inventories/inventory-editor";
import { InventoryRegister } from "@/domains/patrimony-inventories/inventory-register";
import { formatInventoryDate, type InventoryReview } from "@/domains/patrimony-inventories/model";
import { FrozenInventory } from "@/domains/patrimony-inventories/frozen-inventory";
import { InventoryFollowUp } from "@/domains/patrimony-inventories/inventory-follow-up";
import { DossierNavigation } from "@/domains/protected-persons/components/dossier-navigation";
import { getAuthenticatedUser } from "@/domains/protected-persons/services/authenticated-user";
import { getProtectedPerson } from "@/domains/protected-persons/services/protected-person-service";

export const metadata: Metadata = { title: "Inventaires" };
export const dynamic = "force-dynamic";

export default async function Page({ params, searchParams }: {
  params: Promise<{ protectedPersonId: string }>;
  searchParams: Promise<{ brouillon?: string; registre?: string; version?: string }>;
}) {
  const [{ protectedPersonId }, { brouillon, registre, version }] = await Promise.all([params, searchParams]);
  if (!z.uuid().safeParse(protectedPersonId).success || (brouillon && !z.uuid().safeParse(brouillon).success) || (version && !z.uuid().safeParse(version).success)) notFound();
  const person = await getProtectedPerson(protectedPersonId);
  if (!person) notFound();
  const { supabase } = await getAuthenticatedUser();
  const editable = person.status === "active" && person.accessRole !== "read_only";
  const owner = editable && person.accessRole === "owner";
  const base = `/dossiers/${protectedPersonId}`;
  const name = `${person.first_name} ${person.last_name}`;
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date());
  let content;

  if (version) {
    const { data: frozen, error } = await supabase.from("patrimony_inventory_versions").select("*").eq("id",version).maybeSingle();
    if (error) throw new Error("Impossible de charger la version.");
    if (!frozen) notFound();
    const { data: draft, error: draftError } = await supabase.from("patrimony_inventories").select("*")
      .eq("protected_person_id",protectedPersonId).eq("id",frozen.inventory_id).maybeSingle();
    if (draftError) throw new Error("Impossible de charger l’inventaire.");
    if (!draft) notFound();
    const history = await inventoryPages((from,to) => supabase.from("patrimony_inventory_versions").select("*")
      .eq("inventory_id",draft.id).order("version_number",{ascending:false}).range(from,to));
    const followUp = await inventoryPages((from,to) => supabase.from("patrimony_inventory_follow_up")
      .select("id,event_type,occurred_on,recipient,note,transmission_id,file_name").eq("version_id",frozen.id)
      .not("published_at","is",null).order("occurred_on",{ascending:false}).order("recorded_at",{ascending:false}).order("id").range(from,to));
    content = <FrozenInventory draft={draft} version={frozen} history={history} owner={owner}
      followUp={<InventoryFollowUp dossierId={protectedPersonId} versionId={frozen.id} today={today} events={followUp} owner={owner} editable={editable} />} />;
  } else if (brouillon) {
    const { data: draft, error } = await supabase.from("patrimony_inventories").select("*")
      .eq("protected_person_id", protectedPersonId).eq("id", brouillon).maybeSingle();
    if (error) throw new Error("Impossible de charger le brouillon.");
    if (!draft) notFound();
    const {data: latest, error: versionError} = await supabase.from("patrimony_inventory_versions").select("id, reserve:snapshot->>reserve")
      .eq("inventory_id",draft.id).order("version_number",{ascending:false}).limit(1).maybeSingle();
    if (versionError) throw new Error("Impossible de charger les versions.");
    if (!draft.draft_open && latest) redirect(`?version=${latest.id}`);
    const [lines, documents, links, review] = await Promise.all([
      inventoryPages((from, to) => supabase.from("patrimony_inventory_lines").select("*")
        .eq("inventory_id", draft.id).order("designation").order("id").range(from, to)),
      inventoryPages((from,to)=>supabase.rpc("list_patrimony_inventory_documents",{p_dossier:protectedPersonId})
        .order("name").order("document_id").range(from,to)),
      inventoryPages((from,to)=>supabase.from("patrimony_inventory_evidence")
        .select("id,inventory_id,line_id,version_id,bank_version_id,proof_version_id").eq("inventory_id",draft.id)
        .is("version_id",null).order("id").range(from,to)),
      supabase.rpc("get_patrimony_inventory_review",{p_dossier:protectedPersonId,p_inventory:draft.id}),
    ]);
    if (review.error) throw new Error("Impossible de vérifier le brouillon.");
    content = <>
      {latest && <Link className="button button-secondary mb-4" href={`?version=${latest.id}`}>Consulter la version en vigueur</Link>}
      <InventoryEditor key={draft.id} draft={draft} lines={lines} editable={editable && draft.draft_open}
        canValidate={owner && draft.draft_open} previousReserve={draft.correction_reason ? latest?.reserve ?? "" : ""} review={review.data as unknown as InventoryReview} documents={documents} links={links} />
    </>;
  } else if (registre === "1") {
    const [items, estimates] = await Promise.all([
      inventoryPages((from, to) => supabase.from("patrimony_inventory_items").select("*")
        .eq("protected_person_id", protectedPersonId).order("designation").order("id").range(from, to)),
      inventoryPages((from, to) => supabase.from("patrimony_inventory_estimates").select("*, patrimony_inventory_items!inner(protected_person_id)")
        .eq("patrimony_inventory_items.protected_person_id", protectedPersonId).order("estimated_on", { ascending: false })
        .order("entered_at", { ascending: false }).order("id").range(from, to)),
    ]);
    content = <InventoryRegister dossierId={protectedPersonId} today={today} items={items} estimates={estimates} editable={editable} />;
  } else {
    const [drafts, { data: measures, error }] = await Promise.all([
      inventoryPages((from, to) => supabase.from("patrimony_inventories").select("id, reference_date, draft_open")
        .eq("protected_person_id", protectedPersonId).order("reference_date", { ascending: false }).range(from, to)),
      supabase.from("protection_measures").select("start_date,decision_date").eq("protected_person_id", protectedPersonId).eq("active", true).limit(2),
    ]);
    if (error) throw new Error("Impossible de charger la mesure.");
    const proposedDate = measures.length === 1 ? measures[0].start_date ?? measures[0].decision_date : null;
    content = <div className="space-y-4">
      {editable && <InventoryCreateForm dossierId={protectedPersonId} today={today}
        suggestedDate={proposedDate && proposedDate <= today ? proposedDate : today} />}
      <section className="rounded-xl border border-slate-200 bg-white p-4">
        <h2 className="font-bold">Inventaires du dossier</h2>
        {drafts.length ? <ul className="mt-2 divide-y divide-slate-200">
          {drafts.map((draft) => <li key={draft.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="text-sm"><strong>{formatInventoryDate(draft.reference_date)}</strong> · {draft.draft_open ? "Brouillon" : "Validé"}</div>
            <Link className="button button-secondary" href={`${base}/inventaires?brouillon=${draft.id}`}>{editable && draft.draft_open ? "Reprendre" : "Consulter"}</Link>
          </li>)}
        </ul> : <p className="mt-2 text-sm">Aucun inventaire pour ce dossier.</p>}
      </section>
    </div>;
  }

  return <PrivateShell current="dossiers" dossier={{ id: protectedPersonId, name, current: "patrimony", accessRole: person.accessRole }}>
    <AppBreadcrumb items={[{ label: "Dossiers", href: "/dossiers" }, { label: name, href: base }, { label: "Inventaires" }]} />
    <h1 className="text-2xl font-bold">{registre === "1" ? "Biens complémentaires" : "Inventaires"}</h1>
    <DossierNavigation protectedPersonId={protectedPersonId} current="patrimony" />
    <PatrimonyNavigation protectedPersonId={protectedPersonId} current="inventories" />
    <div className="my-4">
      {registre === "1" || brouillon || version
        ? <Link className="button button-secondary" href={`${base}/inventaires`}>← Retour aux inventaires</Link>
        : <Link className="button button-secondary" href={`${base}/inventaires?registre=1`}>Gérer les biens complémentaires</Link>}
    </div>
    {content}
  </PrivateShell>;
}

async function inventoryPages<T>(load: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = [];
  const pageSize = 500;
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await load(from, from + pageSize - 1);
    if (error || !data) throw new Error("Impossible de charger toutes les données d’inventaire.");
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}
