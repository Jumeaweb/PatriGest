# PatriGest — État du projet

## Orientation courante — 10 décembre 2026

Le 9 décembre, le responsable a abandonné la commercialisation et engagé la cessation de l’activité de Jumeaweb. PatriGest est destiné à un usage personnel, privé et gratuit, avec le compte réel, les collaborateurs invités et les utilisateurs autonomes explicitement autorisés.

Le responsable confirme la publication du mode privé sur `9cca57c` et la recette à 17/17. Le correctif administratif `53005a3` a été validé à 7/7. PAT-PERSO-02B3 a effacé le dossier D2, ses cinq objets et ses trois comptes en conservant 24 événements minimisés. La recette D2 est validée à 6/6. PAT-PERSO-02C et la transition PAT-PERSO sont clôturés. Les 24 éléments de configuration commerciale ont été retirés. Les 144 migrations concordent et les sept empreintes du dossier réel sont identiques. [Bilan du retrait Stripe](PAT-PERSO-02C.md#clôture-technique--10-décembre-2026)

PAT-RELEASE-099 est clôturé. PatriGest v0.9.9, « Réorientation vers un usage personnel et privé », est publiée depuis le 10 décembre 2026 sur `22bee71`. Le tag annoté `v0.9.9` local et distant pointe sur ce commit. Le responsable confirme Vercel Production Ready, les tests techniques à 24/24 et la recette de production à 10/10. La publication a conservé les 144 migrations Supabase et les données distantes.

PAT-UX-02 est le prochain chantier, suivi de PAT-EXPORT-01 pour les exports CSV et ZIP, puis de PAT-INFRA-01 pour les sauvegardes et la restauration. Les mentions d’édition, le contact et la confidentialité restent à adapter. [Feuille de route](02-roadmap.md)

## Situation commerciale archivée — 9 décembre 2026

**Situation au 9 décembre 2026. Version publiée v0.9.8, « Préparation de la commercialisation et gestion avancée des abonnements ». Chantier courant PAT-STRIPE-09B, juridique et commercial.** PatriGest aide les particuliers à gérer le patrimoine d’une personne protégée et à préparer leurs comptes de gestion. La version v1.0.0 marquera l’ouverture commerciale après autorisation explicite.

## Référence et environnements

| Élément | Vérifié localement ou dernier état connu |
| --- | --- |
| Version et Git | `APP_VERSION=0.9.8`, entrée du 8 décembre 2026. `main`, HEAD, référence locale `origin/main` et tag local v0.9.8 pointent sur `8cf9642`. Le responsable confirme le tag poussé. [Historique applicatif](../src/lib/releases.ts) |
| Déploiement public | Dernier état communiqué par le responsable : Vercel Ready pour la v0.9.8. Aucune nouvelle interrogation de Vercel ou GitHub pendant cette consolidation. |
| Données et migrations | 141 fichiers SQL de migration comptés localement. Dernier état Supabase distant attesté : 141 migrations concordantes sur patrigest-dev lors de la clôture 09A. Aucune nouvelle lecture de la base distante lors de ce chantier. |
| Architecture | Next.js App Router, TypeScript et Tailwind. Supabase assure PostgreSQL, Auth et Storage. Vercel héberge l’application, GitHub le dépôt, Stripe les paiements, Resend les envois applicatifs et Gandi le domaine/DNS et les services de messagerie concernés. Les régions et garanties par flux restent à documenter en 09B/PAT-INFRA-01. |
| Environnements de travail | Dépôt Windows local, piles Supabase locales isolées pour les qualifications ciblées et patrigest-dev pour la base distante de l’application. Stripe Test sert aux recettes. Live dispose de son contexte et de paramètres distincts. Aucune pile ni tâche distante n’a été lancée pour ce chantier. |

## Périmètre opérationnel

- **Gestion patrimoniale et financière.** Dossiers, mesures de protection, exercices, comptes et placements, valorisations, recettes, dépenses, virements, catégories, immobilier, dettes, situations et historique des corrections.
- **Documents et comptes de gestion.** Dépôt et remplacement des relevés et justificatifs PDF, contrôle et validation des rapprochements, correction documentaire des relevés validés avec historique, comptes de gestion sur exercices historiques ou non civils, aperçu et PDF, conservation des instantanés définitifs.
- **Accès et supervision.** Inscription autonome et invitations collaborateur, partage gestionnaire/lecture seule, navigation et administration, supervision des incidents et anomalies, historique public des versions, tarifs et mentions légales. La présence d’une page juridique n’établit pas à elle seule sa conformité.
- **Stripe Test.** Paiements immédiat et à l’échéance, renouvellements, impayés, incidents, résiliation, réabonnement et reprise d’événements qualifiés dans les périmètres consignés. Notifications qualifiées sur une cible de recette dédiée. La qualification Test n’établit pas une activation des ventes Live.

## Préparé et désactivé

Le contexte Stripe Live, le catalogue Essentiel, le portail, le webhook, les variables de production et le secret Vault dédié à la future reprise ont été préparés. Le traitement Live, le Checkout privé, les ventes publiques et le job de reprise Live sont restés inactifs au dernier contrôle. Le rapprochement direct des valeurs Vault et Vercel est resté indisponible au rôle de lecture. La présence de l’entrée Vault, le fonctionnement de l’authentification de la route Vercel et la saisie identique déclarée par le responsable ont été consignés.

Les indicateurs globaux commerciaux, les notifications globales, les échéances automatiques J30/J60, l’activation automatique des comptes et les purges sont fermés au dernier état connu. L’effacement supervisé dispose de qualifications locales. Son exécution distante reste inactive.

## Reprendre ici

1. **PAT-STRIPE-09B.** Inventaire 09B-A achevé. Une copie locale de travail du référentiel juridique du 8 décembre existe dans `docs/legal/PAT-STRIPE-09B-referentiel.md`. Elle documente **13 arbitrages validés sur 14**. Le choix du médiateur est le seul sujet reporté dans ce décompte et reste obligatoire avant ouverture. Plusieurs décisions validées restent sous réserve juridique, fiscale ou technique. La version de travail ChatGPT Work et sa concordance avec cette copie locale restent à établir si un rapprochement devient nécessaire.
2. **Prochaine action.** S’appuyer sur cette copie et les études internes pour définir le lot juridique à produire ou corriger, les mécanismes de preuve et les contrôles externes. Priorités : CGU/CGV, politique de confidentialité et notice des personnes protégées, rétractation distincte de la résiliation, preuve sur support durable, avis de renouvellement, fiscalité et médiateur. Jumeaweb déclare le régime micro-entreprise et la franchise en base de TVA. Vérifier les justificatifs et mentions exactes avant publication juridique.
3. **Suite validée.** PAT-UX-02, PAT-SERVICES-01, PAT-INFRA-01, puis PAT-LANCEMENT-01, recette privée Live et ouverture autorisée, suivie de la v1.0.0. Voir la [feuille de route](02-roadmap.md) pour les dépendances.
4. **Dernières clôtures.** PAT-STRIPE-08 et PAT-ADMIN-SUPERVISION-01, PAT-STRIPE-09A en configuration inactive, puis publication v0.9.8. L’[historique général](HISTORIQUE-DEVELOPPEMENT.md) indique les commits et preuves principales. Le [registre](REGISTRE-DECISIONS.md) indique les décisions applicables et celles remplacées.

## Écarts et précautions de reprise

- L’inscription publique indique que l’essai comprend les exports. L’interface indique que l’export ZIP est à venir. Clarifier ce texte au chantier concerné et livrer les ZIP avant le parcours de fermeture volontaire.
- Le référentiel juridique du 8 décembre distingue contact général, assistance/RGPD et numéro professionnel complémentaire. Il actualise les formulations antérieures de contact unique et précise la portée de l’assistance écrite de la v1.
- Les objectifs anciens de conservation après clôture d’un dossier et d’inactivité sont à distinguer des règles validées après fin des droits payants ou administratifs. Le délai des dossiers clôturés reste à justifier.
- Le [README](../README.md) décrit encore le gabarit Next.js. Les documents numérotés et le [plan de suite](plan-suite-patrigest.md) conservent le cadrage d’origine ou des états antérieurs. Utiliser la [feuille de route](02-roadmap.md) pour les priorités actuelles. Les anciens audits UX restent des sources de détail, avec des sujets déjà livrés à requalifier avant toute reprise.
- Les textes contractuels, mécanismes RGPD, exports complets, assistance intégrée, restauration et surveillance automatisée du stockage restent des conditions de préparation de l’ouverture. Aucun nettoyage de données de recette avant inventaire et autorisation.

## Sources et confidentialité

Les quatre documents généraux sont des synthèses destinées à la reprise. Leur contenu peut être proposé au versionnement après revue. Les dossiers locaux `docs/legal/`, `docs/stripe/` et `docs/audits/` restent exclus. Des fichiers déjà suivis, dont le suivi [PAT-STRIPE-09A](PAT-STRIPE-09A.md) et l’ancien audit ergonomique, contiennent des éléments internes. Relire le périmètre avant tout commit et conserver la modification locale antérieure de PAT-STRIPE-09A hors de ce lot. Les rapports de recette, identifiants opérationnels et données de dossiers ne font pas partie de cette synthèse.
