# PAT-SEC-NEXT-01 — Mise à jour de sécurité Next.js

## État au 10 décembre 2026

Correctif qualifié localement sur la branche `main`, référence `8408f07`, pour PatriGest v0.9.9. Publication en attente de validation. PAT-IMPORT-01B demeure distinct et ses fichiers restent dans le répertoire de travail. [Qualification de l’import bancaire](PAT-IMPORT-01.md)

## Versions et périmètre

| Composant | Avant | Après |
| --- | --- | --- |
| Next.js, configuration ESLint Next et composants Next/SWC verrouillés | 16.3.0 | 16.5.1 |
| React et React DOM | 19.2.8 | 19.2.8 |
| sharp, dépendance optionnelle de Next | 0.35.3 | 0.35.6 |
| source-map-js | 1.2.1 | 1.3.0 |
| Zod, utilisé dans les validations serveur | 4.4.3 | 4.6.6 |
| cross-spawn, développement | 7.0.6 | 7.1.2 |
| js-yaml, développement | 4.3.1 | 4.3.3 |
| typescript-eslint, développement | 8.66.0 | 8.75.0 |

Le verrou contient aussi les résolutions corrigées de brace-expansion et minimatch dans la chaîne de lint. Les plateformes Windows et Linux sont conservées dans le verrou. Les versions et scripts PAT-IMPORT-01B ont été préservés. Les seules déclarations de dépendances directes modifiées concernent Next.js, sa configuration ESLint et Zod. Aucun composant applicatif n’a dû être ajusté. [Version Next.js 16.5.1](https://www.npmjs.com/package/next/v/16.5.1)

## Avis et applicabilité

L’audit initial comptait 14 paquets signalés, dont 4 avec les dépendances de développement omises. Les deux audits finaux retournent zéro vulnérabilité connue. Le candidat de sécurité isolé retourne également zéro dans les deux modes.

- **Next.js.** Le CVE-2026-75604 vise l’hébergement sur un système de fichiers Windows. Il concernait donc le serveur local lorsqu’il était exposé. Ce prérequis est distinct de ceux des avis visant le runtime Linux, l’optimisation d’images ou les Server Actions. Les chemins App Router et Server Actions sont utilisés dans PatriGest. Certains avis sont liés à Cache Components et aux fonctions `use cache`, qui ne sont pas activés ici. PatriGest utilise aussi `unstable_cache` pour des statuts d’infrastructure. Les avis liés à l’auto-hébergement ou au serveur de développement ont des prérequis propres. Aucune exposition distante particulière n’a été testée. [Windows](https://github.com/advisories/GHSA-p293-qw3h-jr36) · [Optimisation d’images](https://github.com/advisories/GHSA-2464-fhr4-w9xw) · [Server Actions](https://github.com/advisories/GHSA-p3m5-59mp-jv5r)
- **Avis Next recensés par npm avant la mise à jour.** GHSA-p293-qw3h-jr36, GHSA-2xp9-vwfh-vxw4, GHSA-vcvr-r3jv-pc5j, GHSA-3w37-wq28-93x7, GHSA-4jqv-mc3x-m676, GHSA-39w2-rjm5-chcv, GHSA-f87g-xv8r-7p7x, GHSA-mcj8-r9mp-w47p, GHSA-cjq9-62q9-8jv4, GHSA-2464-fhr4-w9xw, GHSA-p3m5-59mp-jv5r, GHSA-h694-7cp9-m8p3, GHSA-673q-mjm6-r5xr, GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-pc58-hwjq-p385 et GHSA-rhh4-g77r-r9qj. [Avis officiels Next.js](https://github.com/vercel/next.js/security/advisories)
- **Graphe de production.** Les avis concernant sharp, source-map-js et Zod sont également corrigés. source-map-js provient notamment de PostCSS. Zod valide des collections dans du code serveur, dont une Server Action de réparation documentaire. [sharp](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) · [source-map-js](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) · [Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)
- **Développement.** Les avis cross-spawn, js-yaml, brace-expansion et minimatch ne ressortaient que dans l’audit complet. La mise à jour ciblée de la chaîne ESLint corrige ces avis et les alertes déclarées sur les paquets parents TypeScript ESLint. Le cas cross-spawn est pertinent pour l’outillage Windows. [cross-spawn](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) · [js-yaml](https://github.com/advisories/GHSA-2883-xcg3-v3hh) · [brace-expansion](https://github.com/advisories/GHSA-qhr7-859c-m2p7) · [minimatch](https://github.com/advisories/GHSA-g3hv-75wg-m249)

## Qualification locale

- 27 tests d’authentification et de proxy, 77 tests documentaires et 8 tests du moteur d’import réussis.
- 9 scénarios Edge synthétiques réussis, avec PDF natif, OCR, mixte, limites et annulation. Aucun relevé réel n’a été rouvert.
- TypeScript, ESLint ciblé, build Webpack de production et contrôle Git des espaces conformes.
- 10 contrôles HTTP sur le build de production en boucle locale. Accueil, connexion et historique publics à HTTP 200. Dossier et route documentaire redirigés vers la connexion pour un visiteur anonyme. Workers PDF/OCR, modules WebAssembly et modèle français servis à HTTP 200 avec leur taille attendue. Le build et son serveur de contrôle utilisaient une URL Supabase factice.
- 14 des 16 fichiers de PAT-IMPORT-01B sont identiques octet pour octet. Les deux manifestes npm restent communs aux chantiers. Les versions PDF.js 6.5.438, Tesseract.js 7.0.0 et modèle français 1.0.0 y sont conservées. L’empreinte SHA-256 de `docs/PAT-STRIPE-09A.md` est inchangée.

## Publication séparée

Le correctif n’a pas été indexé. Un patch externe au dépôt, construit à partir des deux manifestes de `8408f07`, contient uniquement les modifications de sécurité des manifestes. Le contrôle `git apply --cached --check` est passé. Les versions de tous les paquets communs concordent avec celles du verrou qualifié. Les dépendances et scripts bancaires sont absents de la variante isolée. Les vérifications navigateur et build ont été faites sur le répertoire de travail combiné.

Lors de la publication, appliquer ce patch à l’index uniquement et y ajouter le présent rapport. Le commit de sécurité laissera les modifications PAT-IMPORT-01B dans le répertoire de travail. Le lot bancaire suit sa propre validation. Aucun changement de version, aucune migration, aucun déploiement et aucun accès à Supabase ont eu lieu pendant la qualification.
