import Link from "next/link";
import { extractReferences } from "./sg-fields";
import { getOperationBankOrigins, getStatementBankOrigins } from "./bank-import-origins-service";

function date(value: string) {
  return new Intl.DateTimeFormat("fr-FR", { timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`));
}

function versionHref(personId: string, accountId: string, statementId: string, versionId: string) {
  return `/api/dossiers/${personId}/comptes/${accountId}/releves/${statementId}/versions/${versionId}`;
}

export async function BankOperationOrigin({ personId, transactionId }: { personId: string; transactionId: string }) {
  const origins = await getOperationBankOrigins(personId, transactionId);
  if (origins?.length === 0) return null;
  return (
    <section className="mt-5 max-w-4xl rounded-xl border border-slate-200 bg-white p-4 sm:p-5" aria-labelledby="bank-origin">
      <h2 id="bank-origin" className="text-sm font-bold">Origine bancaire</h2>
      {origins === null ? <p className="mt-2 text-sm text-slate-600">Impossible de charger l’origine bancaire.</p> :
        <ul className="mt-2 divide-y divide-slate-200 text-sm">
          {origins.map((origin) => {
            const references = origin.page && origin.originalLabel
              ? [...new Set(extractReferences(origin.originalLabel, false))] : [];
            return (
              <li key={origin.manifestId} className="space-y-2 py-2">
                <p className="font-semibold">{origin.imported ? "Opération importée" : "Opération existante reconnue"}</p>
                <dl className="grid gap-2 sm:grid-cols-2">
                  {origin.periodEnd && <div><dt className="text-xs text-slate-600">Période du relevé</dt><dd>{origin.periodStart ? `${date(origin.periodStart)} au ${date(origin.periodEnd)}` : `Fin le ${date(origin.periodEnd)}`}</dd></div>}
                  {origin.valueDate && <div><dt className="text-xs text-slate-600">Date de valeur</dt><dd>{date(origin.valueDate)}</dd></div>}
                  {origin.page && origin.originalLabel && <div className="min-w-0 break-words"><dt className="text-xs text-slate-600">Libellé bancaire original</dt><dd>{origin.originalLabel}</dd></div>}
                  {references.length > 0 && <div className="min-w-0 break-words"><dt className="text-xs text-slate-600">Référence bancaire</dt><dd>{references.join(", ")}</dd></div>}
                  {origin.page && <div><dt className="text-xs text-slate-600">Page source</dt><dd>{origin.page}</dd></div>}
                </dl>
                {origin.statementId && origin.versionId ? (
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <Link className="font-semibold text-blue-700 underline" href={`/dossiers/${personId}/comptes/${origin.accountId}/releves?releve=${origin.statementId}#operations-associees`}>Consulter le relevé associé</Link>
                    <a className="font-semibold text-blue-700 underline" href={versionHref(personId, origin.accountId, origin.statementId, origin.versionId)} target="_blank" rel="noreferrer">Ouvrir le PDF source (version {origin.versionNumber})</a>
                    {origin.currentVersionNumber !== origin.versionNumber &&
                      <span className="text-slate-600">{origin.currentVersionNumber === null ? "Aucune version courante" : `Version courante du relevé : ${origin.currentVersionNumber}`}</span>}
                  </div>
                ) : <p className="text-slate-600">Relevé PDF non conservé.</p>}
              </li>
            );
          })}
        </ul>}
    </section>
  );
}

export async function BankStatementAssociatedOperations({ personId, accountId, statementId, statementEnd }: {
  personId: string;
  accountId: string;
  statementId: string;
  statementEnd: string;
}) {
  const origins = await getStatementBankOrigins(personId, accountId, statementId);
  const statementHref = `/dossiers/${personId}/comptes/${accountId}/releves`;
  return (
    <section id="operations-associees" className="mt-5 scroll-mt-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5" aria-labelledby="statement-associated-operations">
      <h2 id="statement-associated-operations" className="text-base font-bold">Opérations associées</h2>
      <p className="mt-1 text-sm text-slate-600">Relevé du {date(statementEnd)}</p>
      {origins === null ? <p className="mt-2 text-sm">Impossible de charger les opérations associées.</p> :
        origins.length === 0 ? <p className="mt-2 text-sm">Aucune opération associée à ce relevé.</p> :
          <ul className="mt-3 space-y-3">
            {origins.map((origin) => (
              <li key={origin.manifestId} className="rounded-lg border border-slate-200 p-3 text-sm">
                <h3 className="font-semibold">Lecture de la version {origin.versionNumber}{origin.isCurrent ? " · Version courante" : " · Version historique"}</h3>
                <a className="mt-1 inline-block font-semibold text-blue-700 underline" href={versionHref(personId, accountId, statementId, origin.versionId)} target="_blank" rel="noreferrer">Ouvrir cette version du PDF</a>
                <dl className="my-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <div><dt className="text-xs text-slate-600">Occurrences détectées</dt><dd className="font-semibold">{origin.detected ?? "Inconnu"}</dd></div>
                  <div><dt className="text-xs text-slate-600">Opérations importées</dt><dd className="font-semibold">{origin.imported}</dd></div>
                  <div><dt className="text-xs text-slate-600">Opérations reconnues</dt><dd className="font-semibold">{origin.recognized}</dd></div>
                  <div><dt className="text-xs text-slate-600">Occurrences restant à traiter</dt><dd className="font-semibold">{origin.remaining ?? "Inconnu"}</dd></div>
                </dl>
                <ul className="divide-y divide-slate-200">
                  {origin.operations.map((operation) => (
                    <li key={operation.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2">
                      <Link className="min-w-0 break-words font-semibold text-blue-700 underline" href={`/dossiers/${personId}/operations/${operation.id}?returnTo=${encodeURIComponent(`${statementHref}?releve=${statementId}#operations-associees`)}`}>{operation.label}</Link>
                      <span className="text-xs text-slate-600">{date(operation.date)} · {operation.imported ? "Importée" : "Reconnue"}</span>
                      {operation.cancelled && <span className="rounded-full bg-slate-100 px-2 text-xs font-semibold text-slate-700">Annulée</span>}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>}
    </section>
  );
}
