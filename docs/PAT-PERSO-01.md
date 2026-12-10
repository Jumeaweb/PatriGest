# PAT-PERSO-01 — Passage à l’usage privé

Candidat v0.9.8 du 10 décembre 2026. La version v0.9.9 relève d’une publication séparée après la recette fonctionnelle. Le propriétaire a confirmé la clôture du compte Stripe et l’arrêt des tâches Cron commerciales. Le contrôle agrégé confirme 141 migrations distantes avant publication et aucun des deux anciens jobs actif.

## Effets du lot

- L’administrateur émet un lien nominatif valable sept jours depuis Administration → Inscriptions à valider et le transmet au destinataire. Ce dernier fixe son mot de passe, confirme son e-mail, puis l’administrateur valide son compte. Les anciennes demandes sont conservées. Les anciens liens autonomes ne donnent plus droit à une inscription.
- Les collaborateurs suivent le parcours d’invitation au dossier. Le rôle provient du partage et son acceptation est explicite. Supabase vérifie l’invitation à la création Auth. Un compte suspendu reste conservé et ne reçoit plus d’accès métier. Le motif, l’auteur, la date et le rétablissement sont tracés.
- Les verrous sont appliqués à la configuration SQL et aux entrées applicatives. Les comptes confirmés, actifs et éligibles disposent du périmètre de leur rôle sans quota commercial. Les comptes enregistrés dans le périmètre Stripe Test restent conservés et exclus de l’accès privé. Les cas non identifiés comme données de recette restent à inventorier dans PAT-PERSO-02.
- L’interface publique présente le service privé et conserve la connexion, les informations légales transitoires et l’historique des versions. Les anciennes pages commerciales redirigent vers l’accueil, Mon compte ou Administration. Aucun nouveau texte juridique définitif.
- Les tables, données historiques, versions de fichiers, factures et migrations antérieures restent disponibles pour l’inventaire. PAT-PERSO-02 doit rapprocher les comptes de recette non identifiés, les réservations et éventuels effacements scellés, les paramètres d’intégration, les migrations, les jobs, les dépendances SQL et les obligations d’archivage avant toute suppression.

## Publication groupée et points d’arrêt

Exécuter les commandes depuis le dépôt Windows. Vérifier la branche et l’index avant intervention. Le dry-run doit annoncer uniquement `20261210100000_enable_private_application_mode.sql`. Appliquer le SQL puis publier le commit applicatif dans la même intervention. Durant la transition, l’ancien code ne transmet pas la nouvelle preuve d’inscription. Cette fenêtre touche le parcours de création de compte. Si le déploiement échoue après migration, privilégier un correctif applicatif qui conserve le contrôle d’accès privé.

```powershell
Set-Location -LiteralPath 'C:\Users\jerom\Documents\PatriGest'
if ((git branch --show-current) -ne 'main' -or (git diff --cached --name-only)) {
    throw 'Vérifier la branche main et vider uniquement votre propre index avant publication.'
}
$lot = @(Get-Content -LiteralPath 'docs/PAT-PERSO-01.md' | Where-Object { $_ -match '^(docs|src|supabase)/\S+$' })
if ($lot.Count -ne 55) { throw 'Manifeste PAT-PERSO-01 incomplet.' }
foreach ($path in $lot) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Chemin introuvable : $path" }
}
$target = 'qtabsjeldxyrmozyybho'
$migration = '20261210100000_enable_private_application_mode.sql'
$dry = npx.cmd supabase db push "--remote=$target" --dry-run --skip-vault --output-format json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $dry.target.project_ref -ne $target -or $dry.dryRun -ne $true -or @($dry.migrations).Count -ne 1 -or $dry.migrations[0] -ne $migration) {
    throw 'Dry-run différent du lot attendu.'
}
npx.cmd supabase db push "--remote=$target" --skip-vault
if ($LASTEXITCODE -ne 0) { throw 'Échec de la migration. Suspendre la publication.' }

$registry = npx.cmd supabase migration list "--remote=$target" --output-format json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $registry.target.project_ref -ne $target -or @($registry.migrations).Count -ne 142 -or @($registry.migrations | Where-Object { $_.local -ne $_.remote }).Count) {
    throw 'Registre des 142 migrations non concordant.'
}
git add -- $lot
if ($LASTEXITCODE -ne 0) { throw 'Échec de l’indexation.' }
$indexed = @(git diff --cached --name-only)
if ($LASTEXITCODE -ne 0 -or $indexed.Count -ne $lot.Count -or (Compare-Object $lot $indexed)) { throw 'Index hors périmètre.' }
git diff --cached --check
if ($LASTEXITCODE -ne 0) { throw 'Diff indexé non conforme.' }
git commit -m 'feat: run PatriGest as a private non-commercial application'
if ($LASTEXITCODE -ne 0) { throw 'Échec du commit.' }
git push origin main
if ($LASTEXITCODE -ne 0) { throw 'Échec du push.' }
```

## Recette sur patrigest.fr

1. Vérifier le déploiement Vercel Ready sur le commit publié et l’accueil privé sur ordinateur et téléphone. Vérifier la connexion, l’historique public, la redirection de l’ancien tarif et le refus d’inscription directe sans invitation.
2. Avec le compte réel, consulter les dossiers existants, un CRG et un justificatif sans modifier les données patrimoniales. Mon compte doit proposer uniquement les fonctions personnelles et les données.
3. Avec des données fictives autorisées, vérifier l’invitation autonome et l’activation après confirmation, le troisième dossier actif, le PDF provisoire, les accès collaborateur et le refus inter-dossiers. Tester une suspension motivée et son rétablissement sur le même compte fictif.
4. Vérifier les anciennes routes commerciales et la désactivation des traitements Stripe. Contrôler que les jobs restent inactifs et qu’aucune suppression n’a été déclenchée. Signaler toute divergence avant un nouveau lot.

## Manifeste exact du lot

```text
docs/02-roadmap.md
docs/ETAT-DU-PROJET.md
docs/HISTORIQUE-DEVELOPPEMENT.md
docs/PAT-PERSO-01.md
docs/REGISTRE-DECISIONS.md
src/app/(auth)/actions.ts
src/app/(auth)/inscription/page.tsx
src/app/acces-en-attente/page.tsx
src/app/administration/demandes/page.tsx
src/app/administration/incidents-paiement/page.tsx
src/app/administration/infrastructure/page.tsx
src/app/administration/utilisateurs/page.tsx
src/app/api/stripe/erasure/route.ts
src/app/api/stripe/lifecycle/route.ts
src/app/auth/callback/route.ts
src/app/dossiers/[protectedPersonId]/page.tsx
src/app/dossiers/gestion/page.tsx
src/app/dossiers/nouveau/page.tsx
src/app/dossiers/page.tsx
src/app/mentions-legales/page.tsx
src/app/page.tsx
src/app/parametres/compte/page.tsx
src/app/resilier-mon-abonnement/page.tsx
src/app/sitemap.ts
src/app/tableau-de-bord/page.tsx
src/app/tarifs/page.tsx
src/components/auth/auth-forms.tsx
src/components/layout/private-navigation.tsx
src/components/layout/private-shell.tsx
src/components/marketing/application-entry-points.test.mjs
src/components/marketing/public-footer.tsx
src/components/marketing/public-header.tsx
src/domains/access/actions.ts
src/domains/access/collaborator-routing.test.mjs
src/domains/access/components/account-request-form.tsx
src/domains/account/account-navigation.test.mjs
src/domains/account/account-navigation.ts
src/domains/account/components/account-navigation.tsx
src/domains/account/components/account-service-views.tsx
src/domains/administration/components/administration-dashboard.tsx
src/domains/administration/components/administration-users-table.tsx
src/domains/administration/components/private-account-forms.tsx
src/domains/administration/private-account-actions.ts
src/domains/administration/services/administration-service.ts
src/domains/administration/services/infrastructure-service.ts
src/domains/administration/services/private-access-context.ts
src/domains/management-reports/report-document-actions.tsx
src/domains/protected-persons/actions.ts
src/domains/subscriptions/stripe-mode.ts
src/domains/trials/signup-validation.test.mjs
src/lib/private-application-mode.test.mjs
src/lib/supabase/proxy.ts
src/types/database.ts
supabase/migrations/20261210100000_enable_private_application_mode.sql
supabase/tests/private_application_mode_test.sql
```

Le suivi local PAT-STRIPE-09A modifié avant ce chantier et les répertoires internes exclus de Git restent hors de ce commit.
