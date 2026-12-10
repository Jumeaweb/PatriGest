# PAT-PERSO-02 — Nettoyage ciblé après le passage au mode privé

## État au 10 décembre 2026

La publication du mode privé sur `9cca57c` et sa recette à 17/17 sont confirmées par le responsable. PatriGest reste en v0.9.8. PAT-PERSO-02A a délimité quatre comptes fictifs, un dossier D2 et cinq objets documentaires. Les comptes réels et les intégrations sont protégés du nettoyage.

## Opération distante 02B

Le périmètre du compte Stripe immédiat a été revérifié. Une unique période Stripe Test référençait l’attribution de ce compte, ce qui empêchait sa suppression par la clé étrangère. Le seul lien à l’attribution a été détaché. La référence de reprise est protégée par DPAPI hors dépôt. L’API Auth a confirmé la suppression, puis l’absence du compte. Le contrôle SQL ne trouve plus son profil, son autorisation ou son attribution. La facture vérifiée, la période acceptée, le consentement, le client désormais détaché et les sept événements Stripe subsistent. Les quatre clients Test déjà détachés subsistent également.

Les empreintes avant et après intervention concordent pour sept ensembles du dossier réel. Elles portent sur le dossier, douze comptes financiers, 646 opérations, 113 relevés, 113 rapprochements, trois CRG et les métadonnées de 269 objets sous le préfixe du dossier. Les deux comptes protégés et le compte administrateur confirmé ont été contrôlés. Le registre reste à 142 migrations. Les verrous globaux, J30/J60 et les deux verrous Live sont désactivés. Aucun job de facturation ou d’effacement n’est actif.

## Blocage D2

Le mécanisme de conservation et la procédure de reprise sont décrits dans [PAT-PERSO-02B2](PAT-PERSO-02B2.md). L’effacement distant D2 nécessite une autorisation distincte.

Le dossier, ses trois comptes et ses cinq objets restent en place. Les 24 événements d’audit documentaire dépendent des opérations du dossier par clés étrangères restrictives. Le moteur d’effacement existant inclut les journaux liés dans son effacement et son scellement exige des indicateurs de purge activés. La suppression physique des documents est suspendue avant toute opération Storage. La prochaine étape consiste à qualifier un dispositif de conservation des journaux indépendant des données métier supprimables, avec preuve d’intégrité et correspondance des identifiants. Le futur retrait devra utiliser l’API Storage, vérifier l’identité et la version de chaque objet, puis réconcilier l’inventaire après chaque reprise. Les intégrations et les historiques commerciaux hors périmètre restent réservés à PAT-PERSO-02C.

## Correctif administratif à publier

Le précontrôle de la liste et le contrôle serveur avant suppression consultent une RPC de lecture réservée aux administrateurs. Une dépendance de facturation ou une vérification indisponible bloque la suppression. En cas de refus Auth, un second contrôle permet de donner le motif métier si la dépendance est apparue entre-temps. La contrainte SQL demeure intacte. La migration additive `20261210110000_detect_administrative_user_paid_history_dependencies.sql` est la seule annoncée par le dry-run. Après application validée par le responsable, le registre attendu est de 143 migrations, puis le déploiement applicatif peut suivre.

Quatorze tests applicatifs ciblés et quatorze assertions pgTAP ont réussi. La qualification SQL a utilisé une fixture synthétique et une transaction annulée sur la pile locale PAT-DOC-TRANSPORT-01B. TypeScript, ESLint ciblé et le build de production Webpack sont passés. Le build Turbopack a rencontré un refus Windows lors de la création d’une jonction `pdfkit`.
