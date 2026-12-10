# PatriGest — Décisions commerciales pour la v1.0.0

> **Archive.** La décision du 9 décembre 2026 a abandonné la commercialisation. Ce texte retrace les arbitrages de l’ancien projet commercial. La procédure en vigueur est [le retrait des intégrations commerciales](PAT-PERSO-02C.md).

Référentiel établi le 5 décembre 2026 à partir de la v0.9.7. Les ventes publiques, l’activation automatique des nouveaux comptes et les suppressions automatiques restent désactivées. Toute ouverture commerciale exige l’autorisation explicite du propriétaire du projet.

### Décision 1 — Ouverture commerciale

Effectuer une recette privée avec Stripe Live avant l'ouverture publique.

L'ouverture commerciale nécessite une autorisation explicite du propriétaire du projet.

### Décision 2 — Comptes personnels existants

Conserver le compte administrateur et le compte autonome personnel du propriétaire.

Préserver intégralement ses dossiers, documents, opérations, historiques et comptes de gestion.

Le propriétaire souhaite souscrire un véritable abonnement Essentiel payant avec Stripe Live.

Une éventuelle attribution administrative existante ne doit prendre fin qu'après confirmation du paiement et sans interruption des droits.

Aucun traitement spécial fondé sur son adresse e-mail.

### Décision 3 — Nettoyage avant commercialisation

Supprimer les données et comptes fictifs utilisés pour les développements et recettes.

Préserver les données réelles, les configurations, les migrations, les versions et l'environnement Stripe Test nécessaire aux futurs développements.

Inventorier précisément les données et dépendances avant toute suppression.

Obtenir une autorisation explicite avant exécution.

### Décision 4 — Offres commerciales

Seule l'offre Essentiel est visible publiquement et dans les offres proposées aux utilisateurs.

Conserver Confort et Premium dans les fondations techniques et administratives, sans les commercialiser.

### Décision 5 — Tarification et périodicité

Essentiel :

- 3 € par mois.
- 30 € par an.
- Deux dossiers actifs maximum.
- Renouvellement automatique clairement annoncé.
- Aucune périodicité présélectionnée.
- 30 jours d'essai gratuit sans carte bancaire obligatoire.

Permettre les changements mensuel vers annuel et annuel vers mensuel à la prochaine échéance de la période en cours.

Aucun prorata, remboursement intermédiaire ou interruption des droits.

Afficher la date d'effet et le prochain montant.

Privilégier les mécanismes natifs Stripe lorsqu'ils respectent ces règles.

### Décision 6 — Résiliation et réabonnement

Permettre la résiliation autonome depuis Mon compte.

Ajouter un accès public « Résilier mon abonnement ».

Afficher la date effective de résiliation avant confirmation.

Permettre d'annuler une résiliation programmée avant son échéance.

Après expiration, permettre un réabonnement pendant la période de conservation de 12 mois, avec restauration des données et des partages encore valides après paiement confirmé.

Aucun nouvel essai lors de la réactivation d'un compte existant.

Respecter les obligations françaises de résiliation électronique, à vérifier dans PAT-STRIPE-09B.

### Décision 7 — Rétractation et remboursements

Respecter les droits légaux de rétractation applicables.

Ne pas considérer que l'essai gratuit supprime automatiquement ces droits.

Distinguer rétractation légale, résiliation ordinaire, erreur de facturation, paiement en double et remboursement exceptionnel.

Réutiliser les mécanismes Stripe et la supervision des incidents existants.

Prévoir la traçabilité, les notifications et les avoirs lorsque nécessaires.

Faire vérifier les conditions juridiques exactes dans PAT-STRIPE-09B.

### Décision 8 — Marché

Commercialisation initiale destinée au marché français.

Interface et communications en français.

Facturation en euros.

Vérifier les particularités territoriales et fiscales applicables.

### Décision 9 — Assistance

Créer avant la v1.0.0 un module d'assistance intégré.

Adresse : support@jumeaweb.fr.

Formulaire public de contact et espace privé d'assistance avec historique et traitement administratif.

Notifications lors des demandes et réponses.

Accessible aux utilisateurs en essai et aux comptes suspendus.

Pas de pièces jointes, téléphone ou assistance à distance en v1.

Ne pas solliciter de données médicales, bancaires ou patrimoniales confidentielles inutiles.

Pas de conseil juridique, fiscal ou patrimonial personnalisé.

### Décision 10 — Maintenance

Prévenir les utilisateurs des interruptions planifiées, idéalement 48 heures avant lorsque possible.

Permettre les interventions urgentes de sécurité.

Prévoir un mode maintenance administrable avec motif, durée estimée et protection des écritures.

Préserver autant que possible la réception durable des événements Stripe.

Pas de garantie contractuelle chiffrée de disponibilité au lancement.

Adapter progressivement les environnements et procédures au nombre réel de clients.

Ne pas imposer immédiatement une infrastructure distante supplémentaire.

### Décision 11 — Sauvegardes

Sauvegardes quotidiennes de la base de données et des fichiers Storage.

Rétention glissante de 30 jours.

Sauvegardes sécurisées et accès limités.

Vérifier la restauration avant commercialisation, puis périodiquement.

Conserver séparément les archives comptables de Jumeaweb.

Tenir compte des suppressions légitimes de données lors des restaurations.

Proposer une solution proportionnée aux coûts et demander une autorisation avant toute dépense supplémentaire.

### Décision 12 — Hébergement et confidentialité

Privilégier la France, puis l'Union européenne lorsque nécessaire.

Vérifier les localisations, sous-traitants, contrats et transferts de données des prestataires existants.

Ne pas engager de refonte d'hébergement injustifiée.

Ne transmettre aucune donnée patrimoniale à Stripe ou Resend.

Aucune exploitation publicitaire ou utilisation des données patrimoniales pour entraîner une intelligence artificielle.

Aucun accès administratif ordinaire au contenu des dossiers.

Tout accès technique exceptionnel doit être justifié, limité, sécurisé et tracé.

### Décision 13 — Fermeture volontaire du compte

Distinguer résiliation de l'abonnement, fermeture volontaire du compte et exercice des droits RGPD.

Permettre la récupération des données avant fermeture volontaire.

Développer les exports ZIP avant cette fonctionnalité.

Prévoir une confirmation renforcée, le traitement de l'abonnement Stripe, la suppression sécurisée et la confirmation après suppression effective.

Préserver les archives comptables légalement nécessaires de Jumeaweb.

L'export préalable ne doit pas constituer un obstacle à l'exercice des droits RGPD.

Maintenir les restrictions commerciales d'export pendant l'essai et la suspension, sans faire obstacle aux droits légaux d'accès et de portabilité.

### Décision 14 — Exports ZIP

Créer deux possibilités :

- Export individuel d'un dossier.
- Export global des dossiers appartenant au titulaire.

Inclure selon les fonctionnalités effectivement disponibles :

- Informations du dossier et mesure de protection.
- Patrimoine, comptes, valorisations, immobilier et dettes.
- Opérations financières, relevés et rapprochements.
- Comptes de gestion et PDF existants.
- Budget.
- Documents et justificatifs originaux.
- Historiques métier exportables.
- Document explicatif du contenu et de la date d'export.

Utiliser des formats indépendants de PatriGest, notamment CSV compatibles Excel et documents originaux.

Exclure les secrets, jetons, données techniques confidentielles et dossiers appartenant à des tiers.

Ne pas modifier les données lors de l'export.

Prévoir une génération sécurisée, temporaire et compatible avec les volumes documentaires.

### Décision 15 — Stockage

Ne pas instaurer de quota documentaire individuel au lancement.

L'offre Supabase actuelle est considérée comme limitée à environ 1 Go de stockage de fichiers, à vérifier précisément.

Distinguer les limites Storage, base de données et autres ressources Supabase.

Réutiliser Administration > Infrastructure pour afficher la consommation réelle.

Prévoir une surveillance automatique quotidienne et des alertes par e-mail à support@jumeaweb.fr via Resend :

- 70 % : vigilance.
- 80 % : avertissement.
- 90 % : critique.
- 95 % : urgence.

Éviter les notifications répétitives pour un même franchissement de seuil.

Maintenir les limites documentaires individuelles existantes.

Aucune suppression automatique pour libérer de l'espace.

Ne pas promettre commercialement un stockage illimité.

### Décision 16 — Communication commerciale

Aucun budget publicitaire initial.

Privilégier le référencement naturel, le bouche-à-oreille et une communication progressive.

Conserver le slogan officiel :

« La gestion des personnes protégées, en toute simplicité. »

Identifier clairement dès la page d'accueil les quatre mesures de protection :

- Tutelle.
- Curatelle.
- Habilitation familiale.
- Mandat de protection future.

Présenter les fonctionnalités réelles de PatriGest, l'essai gratuit et les tarifs.

Ne pas promettre une conformité juridique absolue ou une validation automatique des comptes de gestion par les autorités.

### Décision 17 — SEO et documentation

Créer quatre pages publiques dédiées :

- /tutelle
- /curatelle
- /habilitation-familiale
- /mandat-de-protection-future

Adapter réellement chaque contenu aux particularités de la mesure concernée.

Respecter les différences d'obligations de gestion et de reddition des comptes.

Compléter les métadonnées, le sitemap et le maillage interne sans recommencer les travaux SEO existants.

Créer une rubrique publique « Aide et guides », avec quelques guides essentiels avant commercialisation puis enrichissement progressif.

### Décision 18 — Feuille de route

Les chantiers validés sont :

1. PAT-STRIPE-09A : Stripe Live et gestion des abonnements.
2. PAT-STRIPE-09B : conformité juridique et commerciale.
3. PAT-UX-02 : navigation, ergonomie, corrections, présentation publique, SEO et guides.
4. PAT-SERVICES-01 : assistance, exports et fermeture volontaire.
5. PAT-INFRA-01 : sauvegardes, surveillance, alertes et maintenance.
6. PAT-LANCEMENT-01 : nettoyage, recette privée Live et commercialisation.

La version v1.0.0 correspondra à l'ouverture commerciale officielle.
