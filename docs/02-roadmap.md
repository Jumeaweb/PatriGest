# PatriGest — Feuille de route

## Feuille de route de référence — 10 décembre 2026

Depuis la décision du 9 décembre, PatriGest vise un usage personnel, privé et gratuit. La feuille de route commerciale est conservée plus bas comme historique. L’ouverture publique, PAT-LANCEMENT-01 et la v1.0 commerciale sont abandonnés. Les travaux juridiques utiles à l’usage privé restent à adapter.

| Ordre | Chantier | État et dépendances |
| --- | --- | --- |
| 1 | PAT-PERSO-01 · Accès privé | Publié sur `9cca57c`. Recette privée validée à 17/17 par le responsable. |
| 2 | PAT-PERSO-02 · Nettoyage et retrait de Stripe | Clôturé sur `8782f71`. Dossier D2 et comptes de recette effacés, 24 éléments de configuration commerciale retirés. Les traces et historiques Stripe Test sont préservés. [Bilan](PAT-PERSO-02C.md#clôture-technique--10-décembre-2026) |
| 3 | PAT-RELEASE-099 · Version du passage à l’usage privé | Clôturé. PatriGest v0.9.9 publiée le 10 décembre 2026 sur `22bee71`. Tag annoté `v0.9.9` publié et concordant. Tests techniques 24/24 et recette de production 10/10. |
| 4 | PAT-UX-02 · Ergonomie et navigation | Prochain chantier, à réaliser sur le parcours privé. |
| 5 | PAT-EXPORT-01 · Exports CSV et ZIP | À réaliser selon les droits des dossiers, sans dépendance à une offre. |
| 6 | PAT-INFRA-01 · Sauvegardes et suivi des ressources | À réaliser, notamment la restauration et la surveillance du stockage et des quotas techniques. |
| 7 | Améliorations métier | À reprendre selon les besoins d’usage, sans calendrier annoncé. |

### Feuille de route commerciale archivée — 9 décembre 2026

Point de départ. PatriGest v0.9.8 est publiée. L’ouverture commerciale reste fermée. Voir [état du projet](ETAT-DU-PROJET.md), [historique](HISTORIQUE-DEVELOPPEMENT.md), [registre des décisions](REGISTRE-DECISIONS.md) et [référentiel commercial v1.0](PAT-COMMERCIALISATION-V1.md).

Les statuts distinguent le travail livré, le traitement techniquement prêt mais inactif et les points encore à confirmer. Les références locales exclues de Git sont signalées dans l’état du projet.

### Acquis et sujets à sécuriser avant v1.0.0

| Chantier | Objectif | Statut | Priorité et dépendances | Livraison ou travail restant |
| --- | --- | --- | --- | --- |
| PAT-CRG-01 et PAT-CRG-DETTES-01–05 | Restituer les exercices historiques, y compris les périodes non civiles et le patrimoine à la date du CRG | Terminé | Acquis métier | Sélecteur et corrections livrés en novembre 2026, repris dans la base v0.9.8. Préserver les CRG définitifs. [Historique](HISTORIQUE-DEVELOPPEMENT.md) |
| PAT-RELEVES-01C–F, PAT-DOC-TRANSPORT-01 et PAT-DOC-RETRAIT-01 | Versionner, transférer et retirer les PDF en sécurité | Terminé | Acquis de sécurité | Versionnement livré avant v0.9.3 et lot de transport/retrait intégré à v0.9.4. [Historique](HISTORIQUE-DEVELOPPEMENT.md) |
| PAT-STRIPE-02 à 08 et PAT-ADMIN-SUPERVISION-01 | Essais, paiements et incidents Test, notifications et supervision | Terminé | Acquis pour la recette privée Live | v0.9.4 à v0.9.7. Les qualifications Test et les preuves locales sont réutilisables. [Versions publiées](../src/lib/releases.ts) |
| PAT-STRIPE-09A | Préparer Stripe Live et la gestion avancée des abonnements | Terminé | Prérequis de la recette privée | v0.9.8. Clôturé en configuration inactive. [Qualification 09A](PAT-STRIPE-09A.md) |
| Activation commerciale, notifications globales, application J30/J60 et effacement périodique | Appliquer les règles après autorisation | Préparé mais désactivé | Décision distincte, selon le traitement et les prérequis juridiques | Garder les verrous fermés. Valider séparément chaque activation et la procédure de reprise. |
| PAT-STRIPE-09B | Finaliser le cadre juridique et commercial | En cours | Prochaine étape immédiate | Inventaire 09B-A réalisé. Exploiter le référentiel juridique local, rédiger et faire vérifier les textes, préparer preuves et support durable, rétractation, renouvellements, remboursements et procédures RGPD. Désigner le médiateur avant ouverture. [État du projet](ETAT-DU-PROJET.md) |
| PAT-UX-02 | Navigation, ergonomie, accessibilité, présentation, SEO et aide | À réaliser | Avant lancement, après cadrage 09B | Harmoniser les messages et créer les quatre pages par mesure de protection et les premiers guides. Le site et les acquis UX/SEO servent de base. [Plan UX historique](plan-directeur-ux-v0.9.0.md) |
| PAT-SERVICES-01 | Assistance, export et fermeture volontaire | À réaliser | Avant lancement, après cadrage juridique | Formulaire public et tickets privés accessibles en essai/suspension. Préparer données CSV et ZIP individuel/global avant la fermeture volontaire, avec séparation des archives comptables. [Décisions 9, 13 et 14](PAT-COMMERCIALISATION-V1.md) |
| PAT-INFRA-01 | Sauvegardes, restauration, surveillance et maintenance | À réaliser | Avant lancement, en s’appuyant sur la supervision existante | Sauvegardes quotidiennes base et Storage, rétention cible 30 jours, restauration vérifiée, alertes de seuil avec déduplication et maintenance administrable. [Décisions 10–12 et 15](PAT-COMMERCIALISATION-V1.md) |
| PAT-SEC-SUPPRESSION-01 | Examiner une défense SQL complémentaire contre les suppressions accidentelles | À vérifier | Arbitrage de sécurité avant lancement, à coordonner avec Services et Infrastructure | Qualifier les protections déjà livrées, les cascades, la concurrence et les preuves requises avant de décider d’un complément. |
| PAT-LANCEMENT-01 | Nettoyage ciblé, recette privée Live et ouverture | À réaliser | Après 09B, UX, Services, Infra et contrôles de sécurité | Inventorier et faire autoriser le nettoyage. Protéger les données réelles. Qualifier la recette privée payante avec le compte personnel autorisé. Obtenir une autorisation distincte pour ouvrir au public. [Décisions 1–3 et 18](PAT-COMMERCIALISATION-V1.md) |
| v1.0.0 | Publication officielle | À réaliser | Dernière étape, après validation explicite de l’ouverture | Publication, historique et tag selon les conventions. Aucune date annoncée. |

### Après v1.0.0 ou sans engagement de livraison

| Sujet | Objectif | Statut | Priorité, dépendances et suite |
| --- | --- | --- | --- |
| Confort et Premium | Élargir les offres | Reporté | Revoir la demande et les règles de capacité et de tarification après les premiers clients. Fondations techniques conservées. |
| OCR, import documentaire et bancaire assisté, suggestions de classement | Réduire la saisie | À vérifier | Pistes historiques. Distinguer classification existante et assistance future. Qualifier confidentialité, validation utilisateur et coûts avant tout choix. |
| Centre d’aide, assistance et infrastructure | Étendre les services au-delà du socle de lancement | Reporté | Prioriser selon les usages et les preuves d’exploitation. Toute dépense supplémentaire requiert un accord. |
| Budget et anciens sujets exploratoires | Établir le périmètre réel des modules envisagés | À vérifier | Le budget apparaît dans le périmètre indicatif des exports. Aucun module autonome n’a été identifié. Signature, synchronisation bancaire, statistiques avancées et application native restent des pistes historiques sans priorité ni version assignée. |

## Plan initial conservé pour l’historique

Les sections ci-dessous décrivent la conception d’origine. Les prévisions anciennes sont à rapprocher du statut courant ci-dessus. Le dépôt de justificatifs, le partage et le rapprochement ont notamment été livrés depuis.

Version du plan initial : 1.0

---

# Philosophie

Le dÃ©veloppement de PatriGest est rÃ©alisÃ© par Ã©tapes.

Chaque phase doit Ãªtre :

- entiÃ¨rement dÃ©veloppÃ©e ;
- testÃ©e ;
- validÃ©e ;
- documentÃ©e ;
- sauvegardÃ©e dans Git.

Aucune nouvelle phase ne dÃ©bute tant que la prÃ©cÃ©dente n'est pas entiÃ¨rement terminÃ©e.

---

# Phase 0 â€“ Conception

## Objectif

DÃ©finir complÃ¨tement le projet avant d'Ã©crire la premiÃ¨re ligne de code.

## Livrables

- PrÃ©sentation
- Cahier des charges
- Roadmap
- ModÃ¨le de donnÃ©es
- SÃ©curitÃ©
- Design et navigation
- Rapports
- Design System
- Conventions de dÃ©veloppement

## RÃ©sultat attendu

Toute l'architecture fonctionnelle est validÃ©e.

---

# Phase 1 â€“ Fondation technique

## Objectif

CrÃ©er le socle de PatriGest.

## FonctionnalitÃ©s

- DÃ©pÃ´t GitHub
- Projet Next.js
- TypeScript
- Tailwind CSS
- Supabase
- PostgreSQL
- Authentification
- Design System
- Site public
- DÃ©ploiement Vercel

## RÃ©sultat attendu

Une application accessible en ligne avec authentification fonctionnelle.

---

# Phase 2 â€“ Gestion des dossiers

## Objectif

CrÃ©er les dossiers des personnes protÃ©gÃ©es.

## FonctionnalitÃ©s

- CrÃ©ation
- Modification
- Archivage
- Recherche
- Historique des mesures de protection

## RÃ©sultat attendu

Chaque utilisateur peut gÃ©rer plusieurs dossiers.

---

# Phase 3 â€“ Comptes et patrimoine

## Objectif

GÃ©rer les diffÃ©rents supports financiers.

## FonctionnalitÃ©s

- Comptes courants
- Livrets
- Assurances-vie
- Comptes Ã  terme
- Autres placements

## RÃ©sultat attendu

Le patrimoine de chaque personne protÃ©gÃ©e est entiÃ¨rement enregistrÃ©.

---

# Phase 4 â€“ Journal des opÃ©rations

## Objectif

Saisir les relevÃ©s bancaires.

## FonctionnalitÃ©s

- Recettes
- DÃ©penses
- Virements internes
- CatÃ©gories
- Commentaires
- RÃ©fÃ©rences de justificatifs

## RÃ©sultat attendu

Le journal des opÃ©rations est complet.

---

# Phase 5 â€“ Rapprochement bancaire

## Objectif

VÃ©rifier la conformitÃ© des opÃ©rations avec les relevÃ©s bancaires.

## FonctionnalitÃ©s

- Solde du relevÃ© bancaire
- Solde calculÃ© par PatriGest
- VÃ©rification
- Historique des rapprochements
- DÃ©tection des Ã©carts

## RÃ©sultat attendu

Chaque relevÃ© bancaire peut Ãªtre validÃ©.

---

# Phase 6 â€“ Rapports

## Objectif

Produire automatiquement les Ã©tats de gestion.

## FonctionnalitÃ©s

- Journal des opÃ©rations
- Situation des comptes
- Situation patrimoniale
- Recettes
- DÃ©penses
- Mouvements internes
- Ã‰volution du patrimoine

## RÃ©sultat attendu

Tous les rapports sont disponibles Ã  l'Ã©cran.

---

# Phase 7 â€“ PDF

## Objectif

Produire des documents imprimables.

## FonctionnalitÃ©s

- Export PDF
- Impression
- Compte de gestion
- Annexes

## RÃ©sultat attendu

Les rapports sont prÃªts Ã  Ãªtre remis aux autoritÃ©s compÃ©tentes.

---

# Phase 8 â€“ Confort d'utilisation

## Objectif

RÃ©duire le temps de saisie.

## FonctionnalitÃ©s

- CatÃ©gorisation automatique
- Organismes favoris
- Recherche rapide
- Filtres
- Tableaux de bord enrichis

## RÃ©sultat attendu

La saisie devient plus rapide et plus intuitive.

---

# Phase 9 â€“ Version 1.0

## Objectif

Stabiliser l'application.

## Travaux

- Corrections
- Optimisations
- Responsive
- AccessibilitÃ©
- SÃ©curitÃ©
- Documentation
- Validation finale

## RÃ©sultat attendu

Publication officielle de PatriGest Version 1.0.

## PAT-SEC-SUPPRESSION-01 — Sécurisation SQL de la suppression des comptes utilisateurs

Contrôle de sécurité à réaliser avant commercialisation. Étudier une défense SQL supplémentaire contre les suppressions accidentelles, compatible avec les purges légitimes.

- Recenser les protections SQL, les cascades et les dépendances entre Auth et les données métier, notamment les partages détenus par les collaborateurs.
- Distinguer la suppression administrative des purges automatiques autorisées et vérifier la compatibilité avec J60 et la purge après 12 mois de conservation.
- Analyser la concurrence entre la création de dépendances et la suppression, puis définir les exigences de traçabilité.
- Prévoir des tests de non-régression pour les refus, la concurrence, les purges légitimes et la conservation de l’audit.

## PAT-UX-02 — Harmonisation des messages

Harmoniser les couleurs des messages de PatriGest sur ordinateur et mobile. Utiliser le bleu pour les informations, l’orange pour l’attente et la vigilance, le vert pour les confirmations et le rouge pour les erreurs. Associer la couleur à un libellé et, si nécessaire, à une icône. Vérifier les contrastes et les annonces accessibles.

---

# Ã‰volutions futures

Les versions suivantes pourront intÃ©grer :

- Import automatique des relevÃ©s bancaires (CSV, OFX, QIF...)
- DÃ©pÃ´t des justificatifs
- OCR des relevÃ©s
- Partage sÃ©curisÃ© d'un dossier
- Signature Ã©lectronique
- Synchronisation bancaire
- Statistiques avancÃ©es
- Calendrier des Ã©chÃ©ances
- GÃ©nÃ©ration des formulaires officiels
- Application mobile

---

# MÃ©thode de travail

Chaque fonctionnalitÃ© suit toujours le mÃªme cycle.

1. Conception
2. DÃ©veloppement
3. Tests
4. Corrections
5. Validation
6. Commit Git
7. Documentation

Une fonctionnalitÃ© n'est considÃ©rÃ©e comme terminÃ©e que lorsque :

- elle fonctionne ;
- elle respecte le Design System ;
- elle est responsive ;
- `npm run lint` est vert ;
- `npm run typecheck` est vert ;
- `npm run build` est vert ;
- elle a Ã©tÃ© testÃ©e manuellement.
