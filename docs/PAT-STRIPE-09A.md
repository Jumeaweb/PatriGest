# PAT-STRIPE-09A — Qualification et publication groupée

PatriGest reste en v0.9.7. Le [référentiel commercial](PAT-COMMERCIALISATION-V1.md) fixe les 18 décisions. Ce lot prépare Stripe Live avec les ventes, l’activation automatique, les notifications commerciales et les effacements automatiques désactivés. La recette privée avec paiement réel relève de PAT-LANCEMENT-01, sur décision du propriétaire.

## Traitements raccordés

- Essentiel seul, à 3 €/mois ou 30 €/an, avec choix explicite. Le Checkout, la préparation du moyen de paiement, la première échéance d’essai, la souscription immédiate et le portail utilisent le même moteur en Test et en Live.
- Le changement de cadence est réservé sur le contrat et sur la fin exacte de la période payée. Stripe conserve la phase courante et programme le nouveau tarif sans prorata. La période suivante et le nouveau prix ne sont projetés qu’après vérification de la facture, du paiement et du calendrier.
- Stripe a effectivement émis une facture `subscription_update` pendant la recette. PatriGest la traite comme renouvellement uniquement pour la première période au tarif, à la date et sur le calendrier consentis. Une facture ordinaire de modification de contrat reste exclue.
- Quand le changement est programmé, la résiliation garde la phase payée, retire la phase future et met le calendrier à `cancel` dans le même appel Stripe. La reprise du renouvellement conserve le tarif en cours. Les interruptions avant confirmation peuvent être reprises par le traitement périodique. Une demande encore non confirmée par Stripe près de l’échéance doit être examinée avant toute nouvelle intervention.
- Le traitement des webhooks, les reprises, la projection des droits, les incidents, la file de notifications, la supervision et la vérification Stripe avant effacement réutilisent les règles communes. Les routes Live utilisent leurs propres secrets et le registre Supabase conserve l’isolation par contexte. L’activation des effacements reste distincte.
- Un réabonnement avant la date limite de conservation utilise un nouveau paiement admissible. L’ancien contrat, le rôle d’un partage conservé et l’historique de l’essai restent tracés. Les partages révoqués restent exclus.

## Preuves de qualification

| Contrôle | Preuve |
|---|---|
| Mensuel → annuel | API Stripe Test, une facture de 30 € à l’échéance, sans prorata ni facture immédiate. |
| Annuel → mensuel | API Stripe Test, une facture de 3 € à l’échéance, sans prorata ni facture immédiate. |
| Échec de paiement à la bascule et reprise | API Stripe Test, la même facture passe de 0 € encaissé à 30 €, avec un seul paiement réussi. |
| Annulation d’une résiliation simple | API Stripe Test, reprise confirmée et aucune facture supplémentaire. |
| Résiliation avec changement de périodicité en attente | API Stripe Test, contrat résilié à échéance et aucune facture au tarif futur. |
| Réabonnement | API Stripe Test, un nouveau contrat et un paiement fictif de 3 €, tandis que l’ancien contrat reste résilié. PostgreSQL confirme la capacité Essentiel, le maintien des éléments conservés et l’annulation de la purge réversible. |
| Vérification des objets réels d’une facture de transition | Le vérificateur de PatriGest a relu une facture Stripe Test `subscription_update`, son règlement, le contrat et le calendrier. L’adaptateur SQL de ce test était simulé. Le projecteur SQL et l’idempotence ont été qualifiés séparément sur PostgreSQL. |
| 336 heures, réactivation et ancienne facture | Preuves Stripe Test et PostgreSQL acquises dans PAT-STRIPE-08. Le rapport du 5 décembre confirme la suspension à la frontière exacte et `CONTRACT_NOT_ADMISSIBLE` pour la facture ancienne. Aucun rejeu supplémentaire. |
| Isolation et non-régression | 81 tests applicatifs ciblés et 150 assertions pgTAP dans cinq fichiers. Le test SQL d’isolation couvre notamment le refus d’un bail Test pour projeter une facture Live du même compte Stripe. |

La préparation Live n’a déclenché aucun paiement réel. Les trois migrations ont été rejouées sur la pile Supabase isolée dans une transaction annulée. Les essais Stripe Test ont utilisé des clients dédiés, conservés pour référence. Le réabonnement API et la vérification SQL ont été qualifiés séparément. La configuration Live effective et la recette privée restent à effectuer lors du lancement autorisé.

TypeScript, ESLint ciblé, le build de production Webpack et `git diff --check` sont conformes. Le dossier est publiable avec les traitements Live désactivés et le changement de périodicité Test réservé au banc de recette. La préparation des identifiants et le précontrôle Live peuvent suivre. Les deux autorisations d’ouverture restent distinctes.

## Configuration manuelle Live à préparer

1. **Stripe Live.** Relever le compte `acct_`, le produit Essentiel `prod_`, le tarif mensuel `price_` à 300 centimes et le tarif annuel `price_` à 3 000 centimes, en EUR, récurrents par unité. Créer une configuration de portail `bpc_` distincte avec factures, moyen de paiement et résiliation à échéance sans prorata. Laisser désactivés les changements d’offre dans le portail et son accès public.
2. **Stripe Live après le déploiement.** Destination Snapshot dédiée, compte propre, API `2026-11-18.endive`, URL `https://www.patrigest.fr/api/stripe/webhook/live`. Préparer les 29 événements ci-dessous. Conserver la destination inactive tant que le traitement Live est désactivé.
3. **Vercel.** Préparer `STRIPE_LIVE_ACCOUNT_ID`, `STRIPE_LIVE_SECRET_KEY`, `STRIPE_LIVE_WEBHOOK_SECRET`, `STRIPE_LIVE_PORTAL_CONFIGURATION_ID` et un `STRIPE_LIVE_CRON_SECRET` distinct. Saisir les secrets dans Vercel. Laisser à `false` les six réglages `STRIPE_LIVE_CHECKOUT_ENABLED`, `STRIPE_LIVE_WEBHOOK_ENABLED`, `STRIPE_LIVE_TRIAL_SCHEDULE_ENABLED`, `STRIPE_LIVE_BILLING_ENABLED`, `STRIPE_LIVE_CADENCE_ENABLED` et `STRIPE_LIVE_ERASURE_REVIEW_ENABLED`. Conserver les réglages Stripe Test existants. `STRIPE_TEST_CADENCE_ENABLED` reste à `false` hors banc de recette.
4. **Supabase.** Après la migration, préparer un contexte dans `public.billing_stripe_contexts` avec `mode='live'` et les identifiants vérifiés dans Stripe Live. Créer sa ligne dans `billing_internal.live_stripe_settings` avec `processing_enabled=false` et `private_checkout_enabled=false`. Préparer les deux correspondances Essentiel dans `public.billing_price_mappings` pour ce contexte, avec `sale_enabled=false`. Aucune inscription nominative Live à ce stade. Le futur Cron Live appelle uniquement `GET /api/stripe/recovery/live`, avec son jeton via Vault. Conserver ce job inactif. Les deux autorisations d’ouverture restent réservées au propriétaire.

```text
checkout.session.completed
checkout.session.expired
setup_intent.created
setup_intent.requires_action
setup_intent.setup_failed
setup_intent.succeeded
setup_intent.canceled
payment_method.attached
payment_method.detached
customer.subscription.created
customer.subscription.updated
customer.subscription.deleted
customer.subscription.paused
customer.subscription.resumed
subscription_schedule.created
subscription_schedule.updated
subscription_schedule.completed
subscription_schedule.canceled
subscription_schedule.aborted
subscription_schedule.released
invoice.finalized
invoice.paid
invoice.payment_failed
invoice.voided
invoice.marked_uncollectible
charge.refunded
charge.dispute.created
charge.dispute.updated
charge.dispute.closed
```

Le précontrôle `scripts/maintenance/check-stripe-live-readiness.mjs` accepte une clé Live de lecture et les variables `STRIPE_LIVE_ACCOUNT_ID`, `STRIPE_LIVE_ESSENTIAL_PRODUCT_ID`, `STRIPE_LIVE_ESSENTIAL_MONTHLY_PRICE_ID`, `STRIPE_LIVE_ESSENTIAL_ANNUAL_PRICE_ID`, `STRIPE_LIVE_PORTAL_CONFIGURATION_ID` et, facultativement, `STRIPE_LIVE_WEBHOOK_ENDPOINT_ID`. Renseigner les identifiants dans la session PowerShell et saisir la clé localement. Éviter les traces de terminal et les fichiers du dépôt.

```powershell
$patLive = Read-Host 'Clé Stripe Live de lecture seule' -AsSecureString
try {
    $env:STRIPE_LIVE_SECRET_KEY = [System.Net.NetworkCredential]::new('', $patLive).Password
    node.exe --use-system-ca scripts/maintenance/check-stripe-live-readiness.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Précontrôle Stripe Live en échec.' }
}
finally {
    Remove-Item Env:STRIPE_LIVE_SECRET_KEY -ErrorAction SilentlyContinue
    $patLive.Dispose()
    Remove-Variable patLive
}
```

## Manifeste du lot (51 fichiers)

- `.env.example`
- `docs/PAT-COMMERCIALISATION-V1.md`
- `docs/PAT-STRIPE-09A.md`
- `scripts/maintenance/check-stripe-live-readiness.mjs`
- `scripts/maintenance/qualify-stripe-cadence-test.mjs`
- `src/app/api/stripe/erasure/route.ts`
- `src/app/api/stripe/recovery/live/route.ts`
- `src/app/api/stripe/recovery/route.ts`
- `src/app/api/stripe/webhook/live/route.ts`
- `src/app/api/stripe/webhook/route.ts`
- `src/app/resilier-mon-abonnement/page.tsx`
- `src/app/tarifs/page.tsx`
- `src/components/layout/private-shell.tsx`
- `src/components/marketing/pricing-selector.tsx`
- `src/components/marketing/public-footer.tsx`
- `src/domains/access/collaborator-routing.test.mjs`
- `src/domains/account/account-navigation.test.mjs`
- `src/domains/account/components/account-billing-controls.tsx`
- `src/domains/account/components/account-checkout-form.tsx`
- `src/domains/account/components/account-service-views.tsx`
- `src/domains/account/components/account-trial-schedule.tsx`
- `src/domains/administration/administration-ux.test.mjs`
- `src/domains/administration/components/payment-incident-summary.tsx`
- `src/domains/administration/services/payment-incidents-service.ts`
- `src/domains/subscriptions/billing-account-service.ts`
- `src/domains/subscriptions/cadence-cancellation.ts`
- `src/domains/subscriptions/cadence-change.test.mjs`
- `src/domains/subscriptions/cadence-change.ts`
- `src/domains/subscriptions/checkout-actions.ts`
- `src/domains/subscriptions/checkout-service.ts`
- `src/domains/subscriptions/checkout.ts`
- `src/domains/subscriptions/commercial-readiness.test.mjs`
- `src/domains/subscriptions/lifecycle-erasure-review.ts`
- `src/domains/subscriptions/renewal-resumption.ts`
- `src/domains/subscriptions/stripe-http.ts`
- `src/domains/subscriptions/stripe-mode.ts`
- `src/domains/subscriptions/stripe-payment-incidents.ts`
- `src/domains/subscriptions/stripe-test-billing.test.mjs`
- `src/domains/subscriptions/stripe-test-billing.ts`
- `src/domains/subscriptions/stripe-test-webhook.test.mjs`
- `src/domains/subscriptions/stripe-test-webhook.ts`
- `src/domains/subscriptions/trial-schedule.ts`
- `src/lib/pricing.ts`
- `src/lib/supabase/proxy-route-policy.ts`
- `src/lib/supabase/proxy.ts`
- `src/types/database.ts`
- `supabase/migrations/20261206100000_schedule_essential_cadence_changes.sql`
- `supabase/migrations/20261206110000_cancel_scheduled_essential_cadence.sql`
- `supabase/migrations/20261206120000_scope_stripe_operations_to_test_or_live.sql`
- `supabase/tests/stripe_mode_isolation_test.sql`
- `supabase/tests/stripe_test_paid_projection_test.sql`

## Publication manuelle groupée

Le total attendu est de 141 migrations si le registre distant est encore au jalon de 138. Le dry-run doit annoncer uniquement les trois fichiers du manifeste dans l’ordre `20261206100000`, `20261206110000`, puis `20261206120000`. En cas de divergence, arrêter avant l’application. Garder les réglages Live et les indicateurs globaux désactivés.

```powershell
Set-Location -LiteralPath 'C:\Users\jerom\Documents\PatriGest'
npx.cmd --no-install supabase migration list --remote=qtabsjeldxyrmozyybho
if ($LASTEXITCODE -ne 0) { throw 'Lecture du registre impossible.' }
npx.cmd --no-install supabase db push --remote=qtabsjeldxyrmozyybho --skip-vault --dry-run
if ($LASTEXITCODE -ne 0) { throw 'Dry-run non conforme.' }
```

Après contrôle du dry-run et autorisation d’appliquer, exécuter les deux commandes suivantes. Vérifier les 141 migrations avant la publication Vercel.

```powershell
npx.cmd --no-install supabase db push --remote=qtabsjeldxyrmozyybho --skip-vault
if ($LASTEXITCODE -ne 0) { throw 'Migration interrompue.' }
npx.cmd --no-install supabase migration list --remote=qtabsjeldxyrmozyybho
if ($LASTEXITCODE -ne 0) { throw 'Contrôle du registre impossible.' }
```

```powershell
$patFiles = @(
    '.env.example'
    'docs/PAT-COMMERCIALISATION-V1.md'
    'docs/PAT-STRIPE-09A.md'
    'scripts/maintenance/check-stripe-live-readiness.mjs'
    'scripts/maintenance/qualify-stripe-cadence-test.mjs'
    'src/app/api/stripe/erasure/route.ts'
    'src/app/api/stripe/recovery/live/route.ts'
    'src/app/api/stripe/recovery/route.ts'
    'src/app/api/stripe/webhook/live/route.ts'
    'src/app/api/stripe/webhook/route.ts'
    'src/app/resilier-mon-abonnement/page.tsx'
    'src/app/tarifs/page.tsx'
    'src/components/layout/private-shell.tsx'
    'src/components/marketing/pricing-selector.tsx'
    'src/components/marketing/public-footer.tsx'
    'src/domains/access/collaborator-routing.test.mjs'
    'src/domains/account/account-navigation.test.mjs'
    'src/domains/account/components/account-billing-controls.tsx'
    'src/domains/account/components/account-checkout-form.tsx'
    'src/domains/account/components/account-service-views.tsx'
    'src/domains/account/components/account-trial-schedule.tsx'
    'src/domains/administration/administration-ux.test.mjs'
    'src/domains/administration/components/payment-incident-summary.tsx'
    'src/domains/administration/services/payment-incidents-service.ts'
    'src/domains/subscriptions/billing-account-service.ts'
    'src/domains/subscriptions/cadence-cancellation.ts'
    'src/domains/subscriptions/cadence-change.test.mjs'
    'src/domains/subscriptions/cadence-change.ts'
    'src/domains/subscriptions/checkout-actions.ts'
    'src/domains/subscriptions/checkout-service.ts'
    'src/domains/subscriptions/checkout.ts'
    'src/domains/subscriptions/commercial-readiness.test.mjs'
    'src/domains/subscriptions/lifecycle-erasure-review.ts'
    'src/domains/subscriptions/renewal-resumption.ts'
    'src/domains/subscriptions/stripe-http.ts'
    'src/domains/subscriptions/stripe-mode.ts'
    'src/domains/subscriptions/stripe-payment-incidents.ts'
    'src/domains/subscriptions/stripe-test-billing.test.mjs'
    'src/domains/subscriptions/stripe-test-billing.ts'
    'src/domains/subscriptions/stripe-test-webhook.test.mjs'
    'src/domains/subscriptions/stripe-test-webhook.ts'
    'src/domains/subscriptions/trial-schedule.ts'
    'src/lib/pricing.ts'
    'src/lib/supabase/proxy-route-policy.ts'
    'src/lib/supabase/proxy.ts'
    'src/types/database.ts'
    'supabase/migrations/20261206100000_schedule_essential_cadence_changes.sql'
    'supabase/migrations/20261206110000_cancel_scheduled_essential_cadence.sql'
    'supabase/migrations/20261206120000_scope_stripe_operations_to_test_or_live.sql'
    'supabase/tests/stripe_mode_isolation_test.sql'
    'supabase/tests/stripe_test_paid_projection_test.sql'
)
if (git diff --cached --name-only) { throw "L’index contient déjà des fichiers." }
git add -- $patFiles
if ($LASTEXITCODE -ne 0) { throw "Échec de l’indexation." }
$patStaged = @(git diff --cached --name-only)
if ($LASTEXITCODE -ne 0 -or @(Compare-Object $patFiles $patStaged).Count -ne 0) { throw "Index différent du manifeste." }
git diff --cached --name-status
git diff --cached --check
if ($LASTEXITCODE -ne 0) { throw 'Diff indexé non conforme.' }
git commit -m 'feat: prepare Stripe Live and Essential subscription changes'
if ($LASTEXITCODE -ne 0) { throw 'Échec du commit.' }
git push origin main
```

## Recette courte après publication

- Contrôler Tarifs et le retour à Résiliation après connexion depuis le lien public.
- Avec un compte de recette Test, contrôler le parcours existant Mon compte, Factures et portail Test. Indicateurs Live, J30/J60 et effacements automatiques toujours désactivés.
- Vérifier le refus du webhook Live lorsque sa configuration est désactivée et le refus d’une reprise Live sans jeton. Confirmer les compteurs administratifs par environnement.
- Avant la recette privée Live, revalider la configuration, les renouvellements et le traitement d’une résiliation dont le fournisseur n’a pas confirmé le résultat avant l’échéance. Conserver le lecteur de factures de transition si un retour arrière applicatif est nécessaire après la création d’un changement de tarif.
