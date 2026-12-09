<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Versionnement de l’application

À chaque nouvelle release :

1. incrémenter `APP_VERSION` ;
2. ajouter une entrée correspondante dans `src/lib/releases.ts` ;
3. rédiger les nouveautés en français ;
4. créer le tag Git correspondant après validation.

## Maintenance de la documentation générale

À la clôture de chaque chantier PatriGest, actualiser les documents concernés.

- [Feuille de route](docs/02-roadmap.md) pour le statut et la prochaine étape.
- [Historique du développement](docs/HISTORIQUE-DEVELOPPEMENT.md) pour les travaux réalisés et les validations.
- [Registre des décisions](docs/REGISTRE-DECISIONS.md) pour les nouvelles décisions et les décisions remplacées.
- [État du projet](docs/ETAT-DU-PROJET.md) pour la situation actuelle et la reprise.

Référencer les rapports détaillés sans les répéter. Limiter les vérifications au périmètre modifié. Distinguer les résultats constatés, les confirmations communiquées, les objectifs et les propositions. Enregistrer une publication, une migration distante ou une validation utilisateur comme réalisée après confirmation. Préserver les exclusions Git et les informations confidentielles.
