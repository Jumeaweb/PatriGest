import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { getAdministrationUsersPageHref, parseAdministrationUsersPage } from "./administration-user-pagination.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const navigation = read("../../components/layout/private-navigation.tsx");
const dashboardPage = read("../../app/administration/page.tsx");
const dashboard = read("./components/administration-dashboard.tsx");
const requests = read("../../app/administration/demandes/page.tsx");
const usersPage = read("../../app/administration/utilisateurs/page.tsx");
const usersTable = read("./components/administration-users-table.tsx");
const communicationPage = read("../../app/administration/communication/page.tsx");
const infrastructurePage = read("../../app/administration/infrastructure/page.tsx");
const incidentsPage = read("../../app/administration/incidents-paiement/page.tsx");
const service = read("./services/administration-service.ts");
const registrationActions = read("./components/registration-review-actions.tsx");
const deletion = read("./components/delete-user-button.tsx");
const releasePanel = read("./components/release-notification-panel.tsx");
const actions = read("./actions.ts");

test("le menu privé conserve l’administration et retire les incidents commerciaux", () => {
  const labels = ["Tableau de bord", "Inscriptions à valider", "Comptes utilisateurs", "Communication utilisateurs", "Infrastructure"];
  let previous = -1;
  for (const label of labels) {
    const index = navigation.indexOf(`label: "${label}"`, previous + 1);
    assert.ok(index > previous, label);
    previous = index;
  }
  assert.doesNotMatch(navigation, /Incidents de paiement|incidents-paiement/);
  assert.match(incidentsPage, /redirect\("\/administration"\)/);
});

test("utilise le menu gauche sans onglets redondants et sans breadcrumb à la racine", () => {
  assert.doesNotMatch(dashboardPage, /AppBreadcrumb/);
  for (const source of [dashboardPage, requests, usersPage, communicationPage, infrastructurePage]) {
    assert.doesNotMatch(source, /role="tablist"|NavigationTabs|AdministrationTabs/);
  }
});

test("conserve les trois indicateurs et qualifie les invitations de partage en attente", () => {
  assert.match(dashboard, /Comptes utilisateurs/);
  assert.match(dashboard, /Inscriptions à valider/);
  assert.match(dashboard, /Invitations en attente/);
  assert.match(dashboard, /partages valides et non acceptés/);
  assert.match(service, /from\("protected_person_invitations"\)[\s\S]*?is\("accepted_at", null\)[\s\S]*?is\("revoked_at", null\)[\s\S]*?gt\("expires_at", now\)/);
  assert.doesNotMatch(dashboard, /ReleaseNotificationPanel/);
});

test("affiche uniquement des libellés français pour l’historique des inscriptions", () => {
  assert.match(requests, /Approuvée/);
  assert.match(requests, /Refusée/);
  assert.doesNotMatch(requests, />Approved<|>Rejected</);
});

test("l’administration privée conserve les accès et le contrôle de l’historique avant suppression", () => {
  assert.match(service, /list_administrative_collaborator_access_counts/);
  assert.match(service, /list_administrative_user_paid_history_dependencies/);
  assert.doesNotMatch(service, /list_administrative_account_trial_states|list_administrative_account_entitlement_states|from\("account_subscriptions"\)/);
  assert.match(usersPage, /get_private_account_suspensions/);
  assert.match(usersTable, /PrivateAccountSuspensionForm/);
  assert.match(usersTable, /Dossiers accessibles/);
  assert.doesNotMatch(usersTable, /Essai gratuit|Abonnement commercial|Attribution administrative/);
});

test("pagine Auth côté serveur et charge les dépendances de la page en lots", () => {
  assert.match(service, /ADMIN_USERS_PAGE_SIZE = 25/);
  assert.match(service, /listUsers\(\{ page: requestedPage, perPage: ADMIN_USERS_PAGE_SIZE \}\)/);
  assert.match(service, /\.in\("id", ids\)/);
  assert.match(service, /\.in\("user_id", ids\)/);
  assert.doesNotMatch(service.match(/export async function getPlatformUsers[\s\S]*?\n}\n\nexport async function deletePlatformUser/)?.[0] ?? "", /getAllAuthUsers/);
  assert.equal(parseAdministrationUsersPage(undefined), 1);
  assert.equal(parseAdministrationUsersPage("3"), 3);
  assert.equal(parseAdministrationUsersPage("0"), 1);
  assert.equal(getAdministrationUsersPageHref(1), "/administration/utilisateurs");
  assert.equal(getAdministrationUsersPageHref(4), "/administration/utilisateurs?page=4");
});

test("expose les motifs backend connus avant de proposer la suppression", () => {
  for (const reason of ["Administrateur PatriGest", "Relation d’administration conservée", "Dossier possédé", "Accès à un dossier partagé", "Invitation de partage active", "Données métier associées"]) {
    assert.match(service, new RegExp(reason));
  }
  assert.match(usersTable, /Suppression indisponible/);
  assert.match(usersTable, /deletionBlockReasons\.join/);
  assert.match(deletion, /button-danger/);
  assert.match(deletion, /cancelLabel=\{succeeded \? "Fermer" : "Annuler"\}/);
  assert.match(deletion, /actions=\{succeeded \? null : <DeleteSubmitButton/);
  assert.match(deletion, /Motif de la suppression/);
  assert.match(deletion, /name="confirmation" required/);
  assert.match(deletion, /attemptId\.current \?\?= crypto\.randomUUID\(\)/);
  assert.match(actions, /reason: z\.string\(\)\.trim\(\)\.min\(1/);
});

test("confirme le renvoi d’activation et conserve seulement Fermer après réussite", () => {
  assert.match(registrationActions, /Renvoyer la notification d’activation<\/button>/);
  assert.match(registrationActions, /Renvoyer la notification d’activation \?/);
  assert.match(registrationActions, /subject=\{email\}/);
  assert.match(registrationActions, /cancelLabel=\{succeeded \? "Fermer" : "Annuler"\}/);
  assert.match(registrationActions, /actions=\{succeeded \? null : <ResendSubmit/);
  assert.match(service, /canResendActivationNotification\(user, authorization\.data, Boolean\(administrator\.data\)\)/);
});

test("déplace la communication de release sans toucher à ses règles", () => {
  assert.match(communicationPage, /getReleaseNotificationDashboard\(APP_VERSION\)/);
  assert.match(communicationPage, /<ReleaseNotificationPanel/);
  assert.match(releasePanel, /sendTestReleaseNotificationAction/);
  assert.match(releasePanel, /sendGlobalReleaseNotificationsAction/);
  assert.match(releasePanel, /cancelLabel=\{succeeded \? "Fermer" : "Annuler"\}/);
});
