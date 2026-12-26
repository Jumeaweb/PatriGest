import { InventoryFollowUpForm } from "./follow-up-form";
import type { InventoryFollowUpDisplay } from "./follow-up-model";
import { formatInventoryDate } from "./model";

export function InventoryFollowUp({ dossierId,versionId,today,events,owner,editable }: {
  dossierId: string; versionId: string; today: string;
  events: InventoryFollowUpDisplay[]; owner: boolean; editable: boolean;
}) {
  const signatures = events.filter((event) => event.event_type === "signature");
  const transmissions = events.filter((event) => event.event_type === "transmission");
  const document = (entry: InventoryFollowUpDisplay, label: string) => entry.file_name &&
    <a className="button button-secondary max-w-full" href={`/api/dossiers/${dossierId}/inventaires/${versionId}/suivi/${entry.id}`}>{label}</a>;

  return <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-4">
    <div>
      <h3 className="font-bold">Signature et transmissions</h3>
      <p className="text-sm text-slate-600">La signature du document et ses transmissions sont déclarées ici pour cette version.</p>
    </div>
    <div className="space-y-2 border-t border-slate-200 pt-3">
      <h4 className="font-semibold">Signature</h4>
      {signatures.length ? <div className="flex flex-wrap items-center gap-2 text-sm">
        <p>Signé le {formatInventoryDate(signatures[0].occurred_on)}</p>
        {document(signatures[0],"Télécharger le PDF signé")}
      </div> : <p className="text-sm text-slate-600">Aucun PDF signé déposé.</p>}
      {signatures.length > 1 && <details>
        <summary className="focus-ring w-fit cursor-pointer text-sm font-semibold">Dépôts précédents</summary>
        <ul className="mt-2 space-y-2">
          {signatures.slice(1).map((entry) => <li key={entry.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span>Signé le {formatInventoryDate(entry.occurred_on)}</span>{document(entry,"Télécharger le PDF signé")}
          </li>)}
        </ul>
      </details>}
      {owner && <InventoryFollowUpForm dossierId={dossierId} versionId={versionId} today={today} mode="signature" />}
    </div>
    <div className="space-y-2 border-t border-slate-200 pt-3">
      <h4 className="font-semibold">Transmissions</h4>
      {transmissions.length ? <ul className="space-y-2">
        {transmissions.map((entry) => {
          const returns = events.filter((event) => event.transmission_id === entry.id);
          return <li key={entry.id} className="space-y-2 rounded-lg border border-slate-200 p-3 text-sm">
            <p className="break-words font-semibold">Transmis le {formatInventoryDate(entry.occurred_on)} à {entry.recipient}</p>
            {document(entry,"Télécharger le justificatif de transmission")}
            {returns.length > 0 && <div>
              <p className="font-semibold">Accusés et retours ({returns.length})</p>
              <ul className="mt-2 space-y-2">
                {returns.map((received) => <li key={received.id} className="space-y-1">
                  <p>{received.event_type === "acknowledgment" ? "Accusé de réception" : "Retour du destinataire"} · {formatInventoryDate(received.occurred_on)}</p>
                  {received.note && <p className="whitespace-pre-wrap break-words">{received.note}</p>}
                  {document(received,"Télécharger le justificatif")}
                </li>)}
              </ul>
            </div>}
            {editable && <InventoryFollowUpForm dossierId={dossierId} versionId={versionId} today={today} mode="return"
              transmission={{id:entry.id,date:entry.occurred_on}} />}
          </li>;
        })}
      </ul> : <p className="text-sm text-slate-600">Aucune transmission déclarée.</p>}
      {editable && <InventoryFollowUpForm dossierId={dossierId} versionId={versionId} today={today} mode="transmission" />}
    </div>
  </section>;
}
