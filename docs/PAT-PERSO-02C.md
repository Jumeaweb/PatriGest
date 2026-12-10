# PAT-PERSO-02C — Retrait des intégrations commerciales

## Clôture technique — 10 décembre 2026

PAT-PERSO-02C et la transition PAT-PERSO sont clôturés. Le commit `8782f71` concorde entre le dépôt local, GitHub main et Vercel Production Ready. PatriGest reste en v0.9.8. Aucune migration n’a accompagné cette publication.

Les 228 tests ciblés avaient réussi avec TypeScript, ESLint, Webpack et `git diff --check`. Le responsable a validé la première recette à 12/12, la recette après redéploiement sans variables Stripe à 6/6, les contrôles Cron à 4/4, les contrôles Vault à 5/5 et la recette fonctionnelle finale à 14/14. Les tests acquis n’ont pas été relancés pendant la clôture.

### Contrôles finaux en lecture seule

| Contrôle | Résultat |
| --- | --- |
| Configurations commerciales | Absence confirmée des 20 noms Vercel Production listés ci-dessous, des deux jobs Supabase Cron et des deux secrets Vault. Seuls les noms et cibles ont été vérifiés. |
| Dossier réel | Les sept empreintes correspondent à la référence 02B3. Un dossier, 12 comptes financiers, 646 opérations, 113 relevés, 113 rapprochements, trois CRG et les métadonnées de 269 objets Storage. |
| Comptes et migrations | Les deux comptes protégés et le rôle administrateur sont présents. Les 144 versions de migration locales et distantes concordent. |
| Archives Stripe Test | Les six clients détachés identifiés auparavant sont présents, avec huit tentatives Checkout, trois abonnements historiques, trois factures, trois périodes acceptées et 42 événements. |
| Audit D2 | Les 24 événements sont présents avec une empreinte conforme au registre. Les trois fiches de retrait bancaire conservées sont présentes. |
| Verrous et protections | Les indicateurs commerciaux, J30/J60 et la purge globale restent désactivés. Les trois contraintes de mode privé sont validées. RLS est active sur les tables contrôlées et Storage conserve ses politiques et triggers de protection, dont la protection native de suppression. Les droits des RPC d’effacement ciblé restent séparés entre décision administrative et exécution Storage. |

Les historiques, tables et migrations de l’ancien dispositif restent conservés à titre historique. Le prochain jalon est PAT-RELEASE-099, après validation explicite du responsable.

## Périmètre

Le lot retire du code les six routes Stripe, les exceptions correspondantes dans le proxy, Checkout, le portail, la facturation, les essais, les abonnements, les changements d’échéance, les relances, les notifications commerciales et les interfaces administratives associées. Les scripts Node et tests de validation propres à ces intégrations sont retirés. Les anciennes URL de navigation `/tarifs`, `/resilier-mon-abonnement` et `/administration/incidents-paiement` restent de simples redirections vers les écrans privés ou publics appropriés. Mes données reste accessible.

Les écrans de dossiers et la génération des PDF restent soumis aux droits privés existants. L’interface de quota est retirée et les messages résiduels qui renvoyaient à un abonnement parlent des droits effectifs. Les codes historiques restent interprétés par les adaptateurs de création et de restauration. Le précontrôle administratif conserve la lecture des dépendances de facturation, nécessaire à la protection des périodes payées historiques. Les notifications privées, Resend, la supervision des quatre fournisseurs, les invitations, les collaborateurs, la suspension administrative et l’effacement ciblé sont conservés.

Le SDK npm `stripe` est retiré du manifeste et du lockfile. Les migrations historiques, tables, historiques, RPC SQL encore nécessaires aux droits et à la traçabilité, RLS et Storage sont conservés. Les assertions SQL historiques qui concernent ces garanties restent disponibles. La migration du mode privé rend déjà inactifs les indicateurs commerciaux, les échéances automatiques et la purge globale. L’ancien exécuteur commercial est retiré du code après constat qu’aucun travail commercial ne restait dans `billing_purge_jobs`. La procédure d’effacement ciblé d’un dossier et son script de maintenance sont indépendants. **Aucune migration nouvelle.**

## Inventaire historique des configurations retirées

Les 20 noms suivants avaient été recensés dans Vercel **Production** avant leur retrait.

| Groupe | Noms confirmés |
| --- | --- |
| Test | `STRIPE_TEST_ACCOUNT_ID`, `STRIPE_TEST_SECRET_KEY`, `STRIPE_TEST_CHECKOUT_ENABLED`, `STRIPE_TEST_WEBHOOK_SECRET`, `STRIPE_TEST_WEBHOOK_ENABLED`, `STRIPE_TEST_TRIAL_SCHEDULE_ENABLED`, `STRIPE_TEST_BILLING_ENABLED`, `STRIPE_TEST_PORTAL_CONFIGURATION_ID` |
| Live | `STRIPE_LIVE_ACCOUNT_ID`, `STRIPE_LIVE_SECRET_KEY`, `STRIPE_LIVE_WEBHOOK_SECRET`, `STRIPE_LIVE_PORTAL_CONFIGURATION_ID`, `STRIPE_LIVE_CRON_SECRET`, `STRIPE_LIVE_CHECKOUT_ENABLED`, `STRIPE_LIVE_WEBHOOK_ENABLED`, `STRIPE_LIVE_TRIAL_SCHEDULE_ENABLED`, `STRIPE_LIVE_BILLING_ENABLED`, `STRIPE_LIVE_CADENCE_ENABLED`, `STRIPE_LIVE_ERASURE_REVIEW_ENABLED` |
| Cron historique | `CRON_SECRET` |

`STRIPE_TEST_CADENCE_ENABLED`, `LIFECYCLE_ERASURE_EXECUTOR_ENABLED` et `LIFECYCLE_ERASURE_CONFIRMATION_KEY` figuraient dans la configuration d’exemple, mais ne figurent pas dans les variables Vercel relevées. Les consommateurs de `CRON_SECRET` étaient la reprise Test et les anciens points d’entrée de cycle de vie ou d’effacement commercial. Ceux de `LIFECYCLE_ERASURE_EXECUTOR_ENABLED` et de la clé de confirmation concernaient l’exécuteur commercial. Le dispositif ciblé 02B2 utilise exclusivement ses propres RPC et la clé serveur Supabase.

Sur Supabase `patrigest-dev`, les deux jobs étaient inactifs avant leur retrait. `patrigest-stripe-test-recovery` et `patrigest-subscription-lifecycle` référençaient tous deux `patrigest_stripe_recovery_secret`. Aucun job ne référençait `patrigest_stripe_live_cron_secret` et aucune fonction SQL ne référençait directement ces deux noms.

### Procédure suivie, conservée pour l’historique

1. Vérifier la référence `5467e26`, indexer le manifeste du lot ci-dessous et publier le code. Attendre Vercel Ready. Le registre Supabase attendu reste à **144 migrations**.
2. Effectuer la recette ciblée ci-dessous. Ensuite, après autorisation distincte, retirer uniquement les 20 entrées Production dans Vercel > Settings > Environment Variables du projet PatriGest. Redéployer ce même commit et refaire le contrôle de connexion et de routes retirées. Ne pas utiliser `env pull`. [Gestion Vercel des variables](https://vercel.com/docs/cli/env)
3. Sur Supabase > patrigest-dev (`qtabsjeldxyrmozyybho)) > Cron > Jobs, confirmer que les deux jobs désignés sont toujours inactifs et qu’aucun autre job ne référence les secrets. Après autorisation, retirer les deux jobs par leur nom. Les exécutions historiques restent consultables. [Suppression d’un job Cron](https://supabase.com/docs/guides/cron/quickstart)
4. Ensuite seulement, dans Supabase Vault, retirer `patrigest_stripe_recovery_secret` et `patrigest_stripe_live_cron_secret` après validation du projet et des noms. Vérifier que les verrous, les historiques et les autres secrets sont conservés. [Gestion de Vault](https://supabase.com/docs/guides/database/vault)

### Recette après publication

- Vérifier accueil, connexion, tableau de bord, déconnexion et refus de l’inscription publique sans invitation.
- Vérifier sur le dossier réel la consultation des opérations, rapprochements, relevés, justificatifs et PDF de CRG. Utiliser une fixture isolée pour valider la génération ou la finalisation sans écriture sur le dossier réel.
- Vérifier les écrans privés Mon compte et Mes données, l’absence d’offre ou de quota commercial, l’absence d’accès aux anciennes routes Stripe et les redirections des anciennes pages.
- Vérifier avec les rôles existants ou des fixtures isolées la création par invitation administrative, le rôle de collaborateur, la suspension et le refus d’accès aux dossiers et documents non autorisés.
- Vérifier Administration, Infrastructure, les notifications privées et les contrôles d’effacement ciblé. L’effacement réel reste soumis à sa propre autorisation.
- Comparer les sept empreintes du dossier réel. Vérifier les deux comptes protégés, le rôle administrateur, les historiques Test et les 144 migrations. Vérifier que Stripe, J30/J60 et la purge globale sont désactivés.

## Qualification

- 228 tests applicatifs ciblés réussis. Ils couvrent l’inscription par invitation, le parcours collaborateur, l’administration privée, les protections de suppression, l’effacement ciblé et les parcours bancaires et CRG.
- Build de production Webpack et TypeScript vérifiés dans un candidat isolé sans fichier d’environnement ni variable Stripe. ESLint ciblé et `git diff --check` réussis.
- Test HTTP local réussi avec des comptes synthétiques. Connexion et déconnexion, six vues métier, trois vues d’administration, refus de l’inscription sans invitation, route Stripe retirée, droits CRG, suspension puis rétablissement du compte.
- Génération réelle des deux formats PDF, projet et définitif, à partir d’un instantané synthétique. La recette distante de publication vérifiera l’ouverture des PDF historiques depuis le dossier réel.
- Contrôles distants en lecture seule. Sept empreintes réelles identiques, deux comptes protégés présents dont l’administrateur, 144 migrations, six clients Stripe Test détachés conservés. Indicateurs globaux, J30/J60 et purge globale désactivés.

L’ancien référentiel commercial et le rapport PAT-STRIPE-09A restent des archives historiques. Le chantier préserve la modification locale de PAT-STRIPE-09A.

## Manifeste historique du lot publié

Le lot comprend 110 fichiers. Les suppressions sont indexées uniquement pour les chemins littéraux du manifeste.

```powershell
Set-Location 'C:\Users\jerom\Documents\PatriGest'
if (@(git diff --cached --name-only).Count) { throw 'Index Git non vide' }
$patManifest = @(
  # Ajout
  'docs/PAT-PERSO-02C.md'
  # Modifications
  '.env.example'
  'docs/02-roadmap.md'
  'docs/ETAT-DU-PROJET.md'
  'docs/HISTORIQUE-DEVELOPPEMENT.md'
  'docs/PAT-COMMERCIALISATION-V1.md'
  'docs/PAT-PERSO-02.md'
  'package-lock.json'
  'package.json'
  'src/app/api/dossiers/[protectedPersonId]/comptes-de-gestion/[reportId]/document/route.ts'
  'src/app/parametres/compte/page.tsx'
  'src/components/layout/private-navigation.tsx'
  'src/domains/account/account-navigation.test.mjs'
  'src/domains/account/account.test.mjs'
  'src/domains/account/components/account-service-views.tsx'
  'src/domains/administration/administration-ux.test.mjs'
  'src/domains/administration/administrative-collaborator-access-counts.test.mjs'
  'src/domains/administration/infrastructure-monitoring.test.mjs'
  'src/domains/administration/registration-rejection-notification.test.mjs'
  'src/domains/administration/registration-rejection-notification.ts'
  'src/domains/administration/services/administration-service.ts'
  'src/domains/administration/services/infrastructure-service.ts'
  'src/domains/protected-persons/archive-lifecycle.ts'
  'src/domains/protected-persons/components/empty-dossier-onboarding.test.mjs'
  'src/domains/protected-persons/components/protected-person-list.tsx'
  'src/domains/subscriptions/billing-dossier-quotas.test.mjs'
  'src/domains/subscriptions/dossier-capacity.test.mjs'
  'src/domains/subscriptions/dossier-capacity.ts'
  'src/domains/trials/signup-validation.test.mjs'
  'src/lib/private-application-mode.test.mjs'
  'src/lib/supabase/proxy-route-policy.ts'
  'src/lib/supabase/proxy.ts'
  # Suppressions
  'scripts/maintenance/check-stripe-live-readiness.mjs'
  'scripts/maintenance/execute-local-lifecycle-erasure.mjs'
  'scripts/maintenance/qualify-stripe-cadence-test.mjs'
  'scripts/maintenance/reconcile-stripe-test-events.mjs'
  'scripts/maintenance/review-local-lifecycle-erasure.mjs'
  'src/app/api/stripe/erasure/route.ts'
  'src/app/api/stripe/lifecycle/route.ts'
  'src/app/api/stripe/recovery/live/route.ts'
  'src/app/api/stripe/recovery/route.ts'
  'src/app/api/stripe/webhook/live/route.ts'
  'src/app/api/stripe/webhook/route.ts'
  'src/components/marketing/pricing-page.test.mjs'
  'src/components/marketing/pricing-selector.tsx'
  'src/domains/account/account-dossier-capacity.test.mjs'
  'src/domains/account/account-dossier-capacity.ts'
  'src/domains/account/components/account-billing-controls.tsx'
  'src/domains/account/components/account-checkout-form.tsx'
  'src/domains/account/components/account-dossier-capacity.tsx'
  'src/domains/account/components/account-trial-schedule.tsx'
  'src/domains/account/components/subscription-lifecycle-notice.tsx'
  'src/domains/account/components/subscription-warning.tsx'
  'src/domains/administration/administration-user-subscription-editor.test.mjs'
  'src/domains/administration/administration-user-subscription-editor.ts'
  'src/domains/administration/administrative-entitlement-actions.test.mjs'
  'src/domains/administration/administrative-entitlement-actions.ts'
  'src/domains/administration/billing-operations-actions.ts'
  'src/domains/administration/billing-operations-health.ts'
  'src/domains/administration/components/administration-user-entitlement-editor.tsx'
  'src/domains/administration/components/billing-operation-review-counts.tsx'
  'src/domains/administration/components/billing-operation-review-form.tsx'
  'src/domains/administration/components/billing-operations-panel.tsx'
  'src/domains/administration/components/billing-operations-summary.tsx'
  'src/domains/administration/components/payment-incident-summary.tsx'
  'src/domains/administration/components/payment-incidents-panel.tsx'
  'src/domains/administration/payment-incidents-actions.ts'
  'src/domains/administration/services/payment-incidents-service.ts'
  'src/domains/subscriptions/billing-account-service.ts'
  'src/domains/subscriptions/cadence-cancellation.ts'
  'src/domains/subscriptions/cadence-change.test.mjs'
  'src/domains/subscriptions/cadence-change.ts'
  'src/domains/subscriptions/checkout-actions.ts'
  'src/domains/subscriptions/checkout-service.ts'
  'src/domains/subscriptions/checkout.test.mjs'
  'src/domains/subscriptions/checkout.ts'
  'src/domains/subscriptions/commercial-readiness.test.mjs'
  'src/domains/subscriptions/entitlements.ts'
  'src/domains/subscriptions/lifecycle-email-transport.test.mjs'
  'src/domains/subscriptions/lifecycle-erasure-dispatch.test.mjs'
  'src/domains/subscriptions/lifecycle-erasure-dispatch.ts'
  'src/domains/subscriptions/lifecycle-erasure-review.ts'
  'src/domains/subscriptions/lifecycle-erasure-worker.ts'
  'src/domains/subscriptions/payment-incident-emails.test.mjs'
  'src/domains/subscriptions/payment-incident-emails.ts'
  'src/domains/subscriptions/renewal-resumption.ts'
  'src/domains/subscriptions/services.ts'
  'src/domains/subscriptions/stripe-http.ts'
  'src/domains/subscriptions/stripe-mode.ts'
  'src/domains/subscriptions/stripe-payment-incidents.test.mjs'
  'src/domains/subscriptions/stripe-payment-incidents.ts'
  'src/domains/subscriptions/stripe-test-billing.test.mjs'
  'src/domains/subscriptions/stripe-test-billing.ts'
  'src/domains/subscriptions/stripe-test-webhook.test.mjs'
  'src/domains/subscriptions/stripe-test-webhook.ts'
  'src/domains/subscriptions/subscription-entitlements.test.mjs'
  'src/domains/subscriptions/subscription-lifecycle-emails.ts'
  'src/domains/subscriptions/subscription-lifecycle-service.ts'
  'src/domains/subscriptions/subscription-lifecycle.test.mjs'
  'src/domains/subscriptions/subscription-lifecycle.ts'
  'src/domains/subscriptions/trial-schedule.test.mjs'
  'src/domains/subscriptions/trial-schedule.ts'
  'src/domains/trials/constants.ts'
  'src/domains/trials/registration-flow.test.mjs'
  'src/domains/trials/services.ts'
  'src/domains/trials/trial-state.test.mjs'
  'src/domains/trials/trial-state.ts'
  'src/lib/pricing.ts'
  'supabase/tests/lifecycle_account_erasure_integration.mjs'
  'supabase/tests/stripe_foundations_http_integration.mjs'
)
git --literal-pathspecs add -- @patManifest
if ($LASTEXITCODE -ne 0) { throw 'Indexation non confirmée' }
if (Compare-Object ($patManifest | Sort-Object) (git -c core.quotepath=false diff --cached --name-only | Sort-Object) -CaseSensitive) { throw 'Périmètre indexé inattendu' }
git diff --cached --name-status
git diff --cached --check
if ($LASTEXITCODE -ne 0) { throw 'Erreurs dans le diff indexé' }
git commit -m 'chore: retire Stripe commercial integrations'
git push origin main
```
