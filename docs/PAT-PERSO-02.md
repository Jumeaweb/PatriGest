# PAT-PERSO-02 — Nettoyage ciblé après le passage au mode privé

## État au 10 décembre 2026

La publication du mode privé sur `9cca57c` et sa recette à 17/17 sont confirmées par le responsable. PatriGest reste en v0.9.8. PAT-PERSO-02A a délimité quatre comptes fictifs, un dossier D2 et cinq objets documentaires. Les comptes réels et les intégrations sont protégés du nettoyage.

## Opération distante 02B

Le périmètre du compte Stripe immédiat a été revérifié. Une unique période Stripe Test référençait l’attribution de ce compte, ce qui empêchait sa suppression par la clé étrangère. Le seul lien à l’attribution a été détaché. La référence de reprise est protégée par DPAPI hors dépôt. L’API Auth a confirmé la suppression, puis l’absence du compte. Le contrôle SQL ne trouve plus son profil, son autorisation ou son attribution. La facture vérifiée, la période acceptée, le consentement, le client désormais détaché et les sept événements Stripe subsistent. Les quatre clients Test déjà détachés subsistent également.

Les empreintes avant et après intervention concordent pour sept ensembles du dossier réel. Elles portent sur le dossier, douze comptes financiers, 646 opérations, 113 relevés, 113 rapprochements, trois CRG et les métadonnées de 269 objets sous le préfixe du dossier. Les deux comptes protégés et le compte administrateur confirmé ont été contrôlés. Le registre reste à 142 migrations. Les verrous globaux, J30/J60 et les deux verrous Live sont désactivés. Aucun job de facturation ou d’effacement n’est actif.

## Clôture PAT-PERSO-02B3

Le 10 décembre 2026, le responsable a autorisé l’effacement ciblé du dossier fictif D2 et de ses trois comptes. Le registre de patrigest-dev contenait 144 migrations, dont `20261210120000`. Le contrôle préalable a confirmé le périmètre métier, les cinq objets référencés, les 24 événements d’audit et l’absence de rattachement à un dossier réel.

Le travail `bc148ea3-2f31-43d6-85d1-0e24aed23cf7` a été autorisé puis scellé avec l’empreinte d’inventaire `448031d7a81a63ffc390ddd4db0e36cfaad68fd1d11289e171289750eca49b06`. Le collecteur recensait 99 lignes dans le périmètre, dont les traces conservées. Le worker a retiré cinq PDF via l’API Storage, répartis en un relevé, un CRG et trois justificatifs. L’API a confirmé leur absence et le contrôle SQL retrouve zéro ancienne référence documentaire. Le travail est clôturé sans bail ni manifeste restant. Les 24 événements minimisés et les trois anciennes fiches de retrait bancaire sont conservés. L’empreinte des événements, recalculée après scellement, concorde avec le registre du travail.

Après clôture et revue des dépendances résiduelles, l’API Auth a confirmé les suppressions dans l’ordre Lecteur, Gestionnaire puis Propriétaire D2. Les recherches après suppression n’ont retrouvé aucun des trois utilisateurs, profils, accès ni autorisations. Le client Stripe Test du propriétaire est conservé sans lien Auth, avec ses trois tentatives et ses neuf événements. Les cinq autres clients Test déjà détachés subsistent.

Les sept empreintes du dossier réel concordent avant et après. Les deux comptes protégés et le rôle administrateur sont présents. Les 144 migrations, les verrous commerciaux, J30/J60 et la désactivation de la purge globale sont confirmés. La recette 02B3 est validée à 6/6.

## Clôture de la transition PAT-PERSO

PAT-PERSO-02C est publié sur `8782f71`. Les 24 éléments de configuration commerciale ont été retirés et la recette finale est validée à 14/14. Les données, les protections et les historiques ont été vérifiés en lecture seule. La transition PAT-PERSO est clôturée en v0.9.8. PAT-RELEASE-099 attend une validation explicite. [Bilan détaillé](PAT-PERSO-02C.md#clôture-technique--10-décembre-2026)

## Blocage D2 constaté pendant PAT-PERSO-02B

Le mécanisme de conservation et la procédure de reprise sont décrits dans [PAT-PERSO-02B2](PAT-PERSO-02B2.md). L’effacement distant D2 nécessite une autorisation distincte.

Lors de 02B, le dossier, ses trois comptes et ses cinq objets ont été laissés en place. Les 24 événements d’audit dépendaient des opérations du dossier par clés étrangères restrictives. Le moteur d’effacement alors disponible aurait supprimé ces journaux et demandé l’activation de la purge globale. 02B2 a qualifié le détachement des traces et le retrait via l’API Storage, avant l’exécution ciblée 02B3.

## Correctif administratif publié

Le précontrôle de la liste et le contrôle serveur avant suppression consultent une RPC de lecture réservée aux administrateurs. Une dépendance de facturation ou une vérification indisponible bloque la suppression. En cas de refus Auth, un second contrôle permet de donner le motif métier si la dépendance est apparue entre-temps. La contrainte SQL demeure intacte. La migration additive `20261210110000_detect_administrative_user_paid_history_dependencies.sql` est la seule annoncée par le dry-run. Après application validée par le responsable, le registre attendu est de 143 migrations, puis le déploiement applicatif peut suivre.

Quatorze tests applicatifs ciblés et quatorze assertions pgTAP ont réussi. La qualification SQL a utilisé une fixture synthétique et une transaction annulée sur la pile locale PAT-DOC-TRANSPORT-01B. TypeScript, ESLint ciblé et le build de production Webpack sont passés. Le build Turbopack a rencontré un refus Windows lors de la création d’une jonction `pdfkit`.
