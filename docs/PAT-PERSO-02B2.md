# PAT-PERSO-02B2 — Effacement ciblé et traçabilité

Exécution D2 clôturée le 10 décembre 2026 dans [PAT-PERSO-02B3](PAT-PERSO-02.md#clôture-pat-perso-02b3). Les commandes ci-dessous documentent la procédure appliquée.

## Contrat et périmètre

L’effacement vise un seul UUID de dossier. Un administrateur authentifié enregistre un motif factuel, sans données personnelles, et reçoit un identifiant d’autorisation ainsi que l’empreinte de l’inventaire. Cet administrateur doit confirmer la même empreinte dans les 30 minutes. Une modification des lignes, des références ou des objets oblige à recommencer l’inventaire. Le collecteur de dépendances éprouvé est réutilisé avec une racine exacte au dossier. Le rôle serveur peut retirer les objets d’un dossier déjà scellé. Il ne peut ni autoriser ni sceller l’effacement. Aucun appel n’est déclenché par la purge globale.

Le scellement SQL est atomique. Il verrouille l’inventaire, vérifie les relations internes et externes, minimise les éléments d’audit puis efface les données métier. Le manifeste SQL persiste si le retrait physique n’aboutit pas. Un bail exclusif permet de retirer les objets du manifeste via l’API Storage. Chaque nouveau lot vérifie leurs identifiants et versions. Les écritures Storage sur le périmètre scellé sont bloquées. Après confirmation d’absence des objets, la base contrôle à nouveau l’audit et efface les chemins temporaires. Une réponse perdue se traite en relançant le même identifiant de travail. Aucun compte Auth n’est supprimé par ce mécanisme.

## Audit conservé

Le contrôle distant en lecture seule a confirmé 24 événements, six opérations et six cibles D2. Les événements portent 24 identifiants d’acteurs et six identifiants d’objets observés. Ils ne contiennent ni colonne JSON ni empreinte observée renseignée dans D2. Le JSON `target_signature` appartient aux opérations et les chemins appartiennent aux cibles. Le contrôle par motifs n’y a pas trouvé d’adresse, de lien ou de nom de PDF dans les signatures D2. Cette recherche ne démontre pas à elle seule une absence de données personnelles. Le contenu JSON et les chemins sont donc retirés lors du détachement.

Les lignes d’événements d’origine et leurs clés restent dans le journal. Leurs dates, types, résultats, catégories d’acteurs et séquences sont conservés. Une empreinte de ce sous-ensemble est vérifiée pendant le scellement et à la clôture. Les acteurs, identifiants métier, codes non nécessaires, chemins, empreintes et données d’observation sont retirés ou remplacés par des identifiants techniques. Les trois fiches de retrait bancaire déjà clôturées, sans objet physique correspondant, gardent leur identifiant, motif et dates. Le lien métier et le chemin sont retirés. Le motif d’autorisation, l’identité de l’administrateur et les dates de scellement et de clôture restent dans un registre privé. Les pseudonymes techniques et le registre restent des données soumises à une politique de conservation. Aucune durée permanente n’est introduite par cette migration.

Un dossier comportant un journal supplémentaire dont le contrat n’est pas couvert, une opération active, une fiche de retrait encore ouverte ou un objet natif versionné est refusé. Un objet sans référence, un objet partagé avec un autre dossier ou un document publié absent du catalogue bloque aussi l’autorisation. Le mode privé, Stripe et les comptes Auth restent indépendants de ce traitement.

## Publication

La pile locale isolée a rejoué les 144 migrations. Les 22 assertions pgTAP et les quatre tests du worker ont réussi. L’essai Storage réel sur cette pile a retiré un PDF de relevé et un PDF de justificatif, puis a répondu `already_completed` au rejeu. Le retrait a été confirmé par vérification de leur absence via l’API. TypeScript, ESLint ciblé et le build Webpack ont réussi.

Le registre distant compte 143 migrations. Vérifier que le dry-run annonce uniquement la migration ci-dessous. Après validation expresse, le registre attendu est de 144 migrations. Publier le script et les types après le SQL. Cette publication n’autorise pas l’exécution D2.

```powershell
Set-Location 'C:\Users\jerom\Documents\PatriGest'
npx.cmd supabase db push --remote=qtabsjeldxyrmozyybho --dry-run --skip-vault --yes
# Seulement après validation de la migration
npx.cmd supabase db push --remote=qtabsjeldxyrmozyybho --skip-vault --yes
npx.cmd supabase migration list --remote=qtabsjeldxyrmozyybho
```

Une fois l’application SQL vérifiée, indexer explicitement le lot et comparer l’index à ces onze chemins avant publication.

```powershell
git add -- `
  'docs/02-roadmap.md' `
  'docs/ETAT-DU-PROJET.md' `
  'docs/HISTORIQUE-DEVELOPPEMENT.md' `
  'docs/PAT-PERSO-02.md' `
  'docs/PAT-PERSO-02B2.md' `
  'scripts/maintenance/finish-authorized-dossier-erasure.mjs' `
  'src/domains/administration/dossier-erasure-storage.ts' `
  'src/domains/administration/dossier-erasure-storage.test.mjs' `
  'src/types/database.ts' `
  'supabase/migrations/20261210120000_add_authorized_dossier_erasure.sql' `
  'supabase/tests/authorized_dossier_erasure_test.sql'
git diff --cached --name-status
git diff --cached --check
# Seulement après validation du périmètre et des contrôles de l’index.
git commit -m "feat: authorize targeted dossier erasure while retaining audit records"
git push origin main
```

## Exécution D2 après une autorisation distincte

1. Vérifier `qtabsjeldxyrmozyybho`, les 144 migrations et les verrous désactivés. Capturer les mêmes empreintes agrégées que pour 02B sur le dossier réel, ses comptes, opérations, relevés, rapprochements, CRG et métadonnées Storage. Confirmer les deux identités protégées et leur rôle effectif. Vérifier les UUID Auth des trois comptes fictifs, le titulaire du dossier, les partages et les références externes dans les deux sens.
2. Dans une session administrative authentifiée, appeler `authorize_dossier_erasure` avec `p_dossier = a9d47038-7fc2-42a6-a009-8c775966a707` et un motif de recette sans donnée personnelle. L’autorisation seule ne supprime rien. Conserver l’identifiant du travail et l’empreinte renvoyés. Confirmer les cinq objets par leur référence documentaire, leur identifiant et leur version, les 24 événements et les trois anciennes fiches clôturées. Toute divergence impose un nouvel inventaire avant scellement.
3. Avec la même session, appeler `seal_dossier_erasure` avec `p_job` et `p_reviewed_digest` de l’étape 2. Cette opération détruit les données métier du dossier et rend le retrait Storage reprenable. Une réponse ambiguë impose de lire le registre privé par l’identifiant du travail avant toute relance.
4. Exécuter le worker ci-dessous sur ce seul travail. En cas d’interruption ou de bail occupé, consulter son état et relancer exactement le même identifiant. En cas de conflit d’identité Storage, arrêter et qualifier la divergence. Aucune suppression manuelle n’est nécessaire.

```powershell
# Uniquement après autorisation et scellement confirmés.
$job = Read-Host 'Identifiant du travail D2 scellé'
$credential = Read-Host 'Clé serveur Supabase de patrigest-dev' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($credential)
try {
  $env:PAT_DOSSIER_ERASURE_SERVICE_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  node scripts/maintenance/finish-authorized-dossier-erasure.mjs https://qtabsjeldxyrmozyybho.supabase.co $job
  if ($LASTEXITCODE -ne 0) { throw 'Retrait Storage à vérifier avant toute suppression de compte.' }
} finally {
  Remove-Item Env:PAT_DOSSIER_ERASURE_SERVICE_KEY -ErrorAction SilentlyContinue
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
```

Pour appeler les deux RPC administratives, utiliser l’API REST Supabase avec la clé publique du projet dans `apikey` et le jeton de la session **administrateur** dans `Authorization`. Envoyer `POST /rest/v1/rpc/authorize_dossier_erasure` avec `{"p_dossier":"a9d47038-7fc2-42a6-a009-8c775966a707","p_reason":"Clôture du dossier fictif de recette D2"}`, puis, après revue, `POST /rest/v1/rpc/seal_dossier_erasure` avec `{"p_job":"<job>","p_reviewed_digest":"<digest>"}`. Ne pas placer les jetons ou clés dans les commandes journalisées.

5. Confirmer l’état terminé dans `billing_internal.dossier_erasure_jobs`, l’absence de manifeste actif et la vérification physique par l’API Storage des cinq chemins relevés. Vérifier la disparition du dossier, de ses partages, invitations, données métier et références publiées. Compter les 24 événements rattachés au travail par `document_operations.dossier_erasure_job_id` et les trois fiches archivées. Comparer les empreintes des données réelles et maintenir l’administrateur et les verrous.
6. Seulement après ces contrôles, utiliser la suppression administrative ordinaire pour les comptes suivants, un par un, après revue de leurs dépendances résiduelles et comparaison de leurs UUID.

| Ordre | Compte | UUID |
| --- | --- | --- |
| 1 | Lecteur | `d0ec17dd-01e5-455b-8c31-e25ed764f961` |
| 2 | Gestionnaire | `e50ac24d-3b3e-432b-990e-6e10118e87c8` |
| 3 | Propriétaire D2 | `191f06ca-9dbf-44e7-9a83-5e2cffd93bc7` |

Vérifier après chaque suppression l’absence du profil et de l’utilisateur. Conserver l’historique Stripe requis. Une dépendance vers un autre dossier, un droit historique ou un blocage Auth doit être documenté avant de poursuivre.

## Contrôles SQL du travail D2

Avant le scellement, conserver les identifiants et versions des cinq objets dans un emplacement protégé hors Git. Cette requête repose sur la référence documentaire, pas sur le nom du compte qui a importé le fichier.

```sql
select distinct o.bucket_id, o.id, o.version
from billing_internal.dossier_erasure_paths() p
join storage.objects o on (o.bucket_id, o.name) = (p.bucket, p.path)
where p.dossier_id = 'a9d47038-7fc2-42a6-a009-8c775966a707'::uuid
order by o.bucket_id, o.id;
```

Après retrait, remplacer une seule fois `00000000-0000-0000-0000-000000000000` par l’identifiant du travail. Le travail doit avoir une date de clôture, zéro objet restant, 24 événements et trois fiches de retrait bancaire conservés. Comparer les cinq identifiants relevés avec `storage.objects` et vérifier séparément l’absence physique via l’API.

```sql
select j.id, j.completed_at, j.audit_count, j.audit_digest,
       (select count(*) from billing_internal.dossier_erasure_objects m where m.job_id=j.id) as objets_restants,
       (select count(*) from public.document_operation_events e join public.document_operations o on o.id=e.operation_id
         where o.dossier_erasure_job_id=j.id) as evenements_conserves,
       (select count(*) from public.bank_statement_file_retirements b where b.dossier_erasure_job_id=j.id) as retraits_bancaires_conserves
from billing_internal.dossier_erasure_jobs j
where j.id='00000000-0000-0000-0000-000000000000'::uuid;
```
