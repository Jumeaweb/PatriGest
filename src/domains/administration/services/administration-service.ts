import "server-only";
import { notFound } from "next/navigation";
import type { User } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type {
  AccountMode,
  AccountEntitlementAccessSource,
  AccountSubscriptionStatus,
  AccountTrialStateName,
  AdministrativeBillingPeriod,
  AdministrativeDossierCapacityKey,
  AdministrativeEntitlementBlockCode,
  ApplicationUserAuthorizationStatus,
  SubscriptionDossierCapacityKey,
  SubscriptionPlanKey,
} from "@/types/database";
import { sendApplicationActivationEmail } from "../registration-email";
import { trySendRegistrationRejectionNotification } from "./registration-rejection-notification-service";
import { isAdminAccountDeletionDurableNeutralizationEnabled } from "../administrative-account-deletion-durable-availability";
import { deletePlatformUserWithDurableNeutralization } from "../administrative-account-deletion-durable";

export const ADMIN_USERS_PAGE_SIZE = 25;

export async function requirePlatformAdministrator() {
  const supabase = await createClient();
  const { data: claims } = await supabase.auth.getClaims();
  const userId = claims?.claims?.sub;
  if (!userId) notFound();
  const { data } = await supabase.from("platform_administrators").select("user_id").eq("user_id", userId).maybeSingle();
  if (!data) notFound();
  return { supabase, userId };
}

export async function getAccountRequests() {
  const { supabase } = await requirePlatformAdministrator();
  const { data, error } = await supabase.from("account_requests").select("*").order("created_at", { ascending: false });
  if (error) throw new Error("Impossible de charger les demandes.");
  return data;
}

export async function getPendingApplicationRegistrations() {
  await requirePlatformAdministrator();
  const admin = createAdminClient();
  const { data: authorizations, error } = await admin
    .from("application_user_authorizations")
    .select("user_id,status,autonomous_registration_status,created_at")
    .eq("registration_intent", "autonomous")
    .eq("autonomous_registration_status", "pending")
    .order("created_at", { ascending: false });
  if (error) throw new Error("Impossible de charger les inscriptions en attente.");
  if (!authorizations.length) return [];

  const ids = authorizations.map((authorization) => authorization.user_id);
  const [users, { data: profiles, error: profileError }] = await Promise.all([
    getAllAuthUsers(admin),
    admin.from("profiles").select("id,first_name,last_name").in("id", ids),
  ]);
  if (profileError) throw new Error("Impossible de charger les inscriptions en attente.");
  const userById = new Map(users.map((user) => [user.id, user]));
  const profileById = new Map((profiles ?? []).map((profile) => [profile.id, profile]));

  return authorizations.flatMap((authorization) => {
    const user = userById.get(authorization.user_id);
    if (!user?.email_confirmed_at) return [];
    return [{
      userId: authorization.user_id,
      email: user.email ?? "",
      firstName: profileById.get(authorization.user_id)?.first_name ?? "",
      lastName: profileById.get(authorization.user_id)?.last_name ?? "",
      createdAt: user.created_at,
      emailConfirmedAt: user.email_confirmed_at,
      status: authorization.status,
    }];
  });
}

export async function reviewApplicationRegistration(userId: string, decision: "active" | "rejected") {
  const { supabase } = await requirePlatformAdministrator();
  const admin = createAdminClient();
  const [{ data: targetResult, error: targetError }, { data: profile, error: profileError }] = await Promise.all([
    admin.auth.admin.getUserById(userId),
    admin.from("profiles").select("first_name,last_name").eq("id", userId).maybeSingle(),
  ]);
  if (targetError || !targetResult.user || profileError) throw new Error("Inscription introuvable.");
  if (!targetResult.user.email_confirmed_at) throw new Error("L’adresse e-mail doit être confirmée avant validation.");

  const { error } = await supabase.rpc("review_application_user_registration", {
    p_user_id: userId,
    p_decision: decision,
  });
  if (error) {
    if (error.message.includes("déjà été traitée")) {
      if (decision === "rejected") {
        const notificationStatus = await trySendRegistrationRejectionNotification(userId, { allowCreate: false });
        return { emailSent: notificationStatus !== "failed" };
      }
      throw new Error("Cette inscription a déjà été traitée.");
    }
    if (error.code === "P4M03") {
      throw new Error("Ce compte ne peut pas être activé en mode autonome tant qu’une invitation collaborateur est active pour cette adresse. Utilisez une adresse électronique distincte ou refusez l’invitation.");
    }
    throw new Error("Impossible de traiter cette inscription.");
  }

  if (decision === "rejected") {
    const notificationStatus = await trySendRegistrationRejectionNotification(userId, { allowCreate: true });
    return { emailSent: notificationStatus === "sent" };
  }
  try {
    await sendApplicationActivationEmail({
      email: targetResult.user.email ?? "",
      firstName: profile?.first_name ?? "",
      lastName: profile?.last_name ?? "",
    });
    return { emailSent: true };
  } catch {
    return { emailSent: false };
  }
}

function canResendActivationNotification(
  user: Pick<User, "email" | "banned_until">,
  authorization: { status: ApplicationUserAuthorizationStatus; account_mode: AccountMode | null } | null | undefined,
  isPlatformAdmin: boolean,
) {
  return authorization?.status === "active"
    && authorization.account_mode === "autonomous"
    && !isPlatformAdmin
    && Boolean(user.email)
    && (!user.banned_until || Date.parse(user.banned_until) <= Date.now());
}

export async function resendApplicationActivationEmail(userId: string) {
  const { supabase } = await requirePlatformAdministrator();
  const admin = createAdminClient();
  const [target, authorization, profile, administrator, access] = await Promise.all([
    admin.auth.admin.getUserById(userId),
    admin.from("application_user_authorizations").select("status,account_mode").eq("user_id", userId).maybeSingle(),
    admin.from("profiles").select("first_name,last_name").eq("id", userId).maybeSingle(),
    admin.from("platform_administrators").select("user_id").eq("user_id", userId).maybeSingle(),
    supabase.rpc("get_private_account_suspensions", { p_user_ids: [userId] }),
  ]);
  if (target.error || !target.data.user || authorization.error || profile.error) throw new Error("Compte utilisateur introuvable.");
  if (administrator.error || access.error) throw new Error("Impossible de vérifier l’éligibilité à la notification.");
  const user = target.data.user;
  if (!user.email) throw new Error("Aucune adresse e-mail n’est disponible pour ce compte.");
  if (!canResendActivationNotification(user, authorization.data, Boolean(administrator.data)) || access.data?.[0]?.restricted !== false) {
    throw new Error("Le renvoi de la notification est réservé aux comptes autonomes actifs et non suspendus.");
  }
  await sendApplicationActivationEmail({ email: user.email, firstName: profile.data?.first_name ?? "", lastName: profile.data?.last_name ?? "" });
}

export type PlatformUserSummary = {
  id: string;
  email: string;
  createdAt: string;
  firstName: string;
  lastName: string;
  emailConfirmed: boolean;
  ownedDossiers: number;
  activeOwnedDossiers: number;
  authorizationStatus: ApplicationUserAuthorizationStatus | undefined;
  accountMode: AccountMode | null;
  isPlatformAdmin: boolean;
  accountAccessKind: "platform_administrator" | "commercial_subscription" | "trial_active" | "trial_expired" | "legacy_access" | "trial_pending" | "not_authorized";
  trial: {
    state: AccountTrialStateName;
    startedAt: string | null;
    endsAt: string | null;
    deletionEligibleAt: string | null;
  } | null;
  subscription: {
    id: string;
    planKey: SubscriptionPlanKey | null;
    dossierCapacityKey: SubscriptionDossierCapacityKey | null;
    customActiveDossierLimit: number | null;
    status: AccountSubscriptionStatus;
    currentPeriodStartedAt: string | null;
    currentPeriodEndsAt: string | null;
    canceledAt: string | null;
  } | null;
  entitlements: {
    accessSource: AccountEntitlementAccessSource;
    basePlanKey: SubscriptionPlanKey | null;
    effectivePlanKey: SubscriptionPlanKey | null;
    baseActiveDossierLimit: number | null;
    effectiveActiveDossierLimit: number | null;
    activeDossierCount: number;
    planAssignmentBlockCode: AdministrativeEntitlementBlockCode | null;
    entitlementOverrideBlockCode: AdministrativeEntitlementBlockCode | null;
    administrativeAssignment: {
      id: string;
      revision: number;
      planKey: SubscriptionPlanKey;
      billingPeriod: AdministrativeBillingPeriod;
      dossierCapacityKey: AdministrativeDossierCapacityKey;
    } | null;
    administrativeOverride: {
      id: string;
      revision: number;
      baseSource: "commercial" | "administrative";
      featurePlanKey: SubscriptionPlanKey | null;
      dossierCapacityKey: Exclude<AdministrativeDossierCapacityKey, "included"> | null;
    } | null;
  } | null;
  sharedAccessCount: number | null;
  effectiveSharedAccess: { total: number; manager: number; readOnly: number } | null;
  canResendActivationEmail: boolean;
  canDelete: boolean;
  deletionBlockReasons: string[];
};

export async function getPlatformUsers(requestedPage = 1) {
  const { supabase, userId: currentUserId } = await requirePlatformAdministrator();
  const admin = createAdminClient();
  const firstResult = await admin.auth.admin.listUsers({ page: requestedPage, perPage: ADMIN_USERS_PAGE_SIZE });
  if (firstResult.error) throw new Error("Impossible de charger les utilisateurs.");
  const page = firstResult.data.lastPage > 0 && requestedPage > firstResult.data.lastPage ? firstResult.data.lastPage : requestedPage;
  const pageResult = page === requestedPage
    ? firstResult
    : await admin.auth.admin.listUsers({ page, perPage: ADMIN_USERS_PAGE_SIZE });
  if (pageResult.error) throw new Error("Impossible de charger les utilisateurs.");
  const users = pageResult.data.users;
  const ids = users.map((user) => user.id);
  const emails = users.flatMap((user) => user.email ? [user.email.trim().toLowerCase()] : []);
  const now = new Date().toISOString();
  const [effectiveSharesResult, billingDependenciesResult, ...results] = await Promise.all([
    ids.length
      ? Promise.resolve(supabase.rpc("list_administrative_collaborator_access_counts", { p_user_ids: ids })).catch(() => ({ data: null, error: true }))
      : Promise.resolve({ data: [], error: null }),
    ids.length
      ? supabase.rpc("list_administrative_user_paid_history_dependencies", { p_user_ids: ids })
      : Promise.resolve({ data: [], error: null }),
    ids.length ? admin.from("profiles").select("id,first_name,last_name").in("id", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("protected_persons").select("id,owner_id,status").in("owner_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("platform_administrators").select("user_id,appointed_by").in("user_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("platform_administrators").select("user_id,appointed_by").in("appointed_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("application_user_authorizations").select("user_id,status,account_mode").in("user_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? supabase.rpc("list_administrative_account_trial_states", { p_user_ids: ids }) : Promise.resolve({ data: [] }),
    ids.length ? supabase.rpc("list_administrative_account_entitlement_states", { p_user_ids: ids }) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("account_subscriptions").select("id,owner_id,plan_key,dossier_capacity_key,custom_active_dossier_limit,status,current_period_started_at,current_period_ends_at,canceled_at").in("owner_id", ids).is("ended_at", null) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("protected_person_access").select("user_id").in("user_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("protected_person_invitations").select("invited_by,email").in("invited_by", ids).is("accepted_at", null).is("revoked_at", null).gt("expires_at", now) : Promise.resolve({ data: [] }),
    emails.length ? admin.from("protected_person_invitations").select("invited_by,email").in("email", emails).is("accepted_at", null).is("revoked_at", null).gt("expires_at", now) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("categories").select("owner_id").in("owner_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("transaction_documents").select("created_by").in("created_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("bank_statements").select("created_by").in("created_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_reports").select("created_by").in("created_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_report_documents").select("generated_by").in("generated_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_report_transmissions").select("declared_by").in("declared_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_report_approvals").select("declared_by").in("declared_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_report_difficulties").select("declared_by").in("declared_by", ids) : Promise.resolve({ data: [] }),
    ids.length ? admin.from("management_report_account_selections").select("created_by").in("created_by", ids) : Promise.resolve({ data: [] }),
  ]);
  if (results.some((result) => "error" in result && result.error)) throw new Error("Impossible de charger les informations des utilisateurs.");
  const [profilesResult, ownedResult, administratorsResult, appointedResult, authorizationsResult, trialsResult, entitlementsResult, subscriptionsResult, accessesResult, invitationsByUserResult, invitationsByEmailResult, ...businessResults] = results;
  const profiles = profilesResult.data ?? [];
  const owned = ownedResult.data ?? [];
  const administrators = administratorsResult.data ?? [];
  const appointed = appointedResult.data ?? [];
  const authorizations = authorizationsResult.data ?? [];
  const accesses = accessesResult.data ?? [];
  const sharedAccessCounts = new Map<string, number>();
  for (const access of accesses) sharedAccessCounts.set(access.user_id, (sharedAccessCounts.get(access.user_id) ?? 0) + 1);
  const effectiveSharesByUserId = new Map(
    (effectiveSharesResult.error ? [] : effectiveSharesResult.data ?? []).map((counts) => [counts.user_id, counts]),
  );
  const usersWithPaidHistory = new Set((billingDependenciesResult.data ?? []).map((row) => row.user_id));

  const profileById = new Map((profiles ?? []).map((profile) => [profile.id, profile]));
  const counts = new Map<string, number>();
  const activeCounts = new Map<string, number>();
  for (const person of owned ?? []) counts.set(person.owner_id, (counts.get(person.owner_id) ?? 0) + 1);
  for (const person of owned ?? []) {
    if (person.status === "active") activeCounts.set(person.owner_id, (activeCounts.get(person.owner_id) ?? 0) + 1);
  }
  const administratorIds = new Set((administrators ?? []).map((administrator) => administrator.user_id));
  const appointedByIds = new Set((appointed ?? []).flatMap((administrator) => administrator.appointed_by ? [administrator.appointed_by] : []));
  const authorizationById = new Map((authorizations ?? []).map((authorization) => [authorization.user_id, authorization]));
  const trialByUserId = new Map((trialsResult.data ?? []).map((trial) => [trial.user_id, trial]));
  const entitlementByUserId = new Map((entitlementsResult.data ?? []).map((entitlement) => [entitlement.user_id, entitlement]));
  const subscriptionByOwnerId = new Map((subscriptionsResult.data ?? []).map((subscription) => [subscription.owner_id, subscription]));
  const activeInvitationUserIds = new Set((invitationsByUserResult.data ?? []).flatMap((invitation) => invitation.invited_by ? [invitation.invited_by] : []));
  const activeInvitationEmails = new Set((invitationsByEmailResult.data ?? []).map((invitation) => invitation.email.trim().toLowerCase()));
  const businessUserIds = new Set<string>();
  for (const result of businessResults) {
    for (const row of result.data ?? []) {
      const value = "owner_id" in row ? row.owner_id : "created_by" in row ? row.created_by : "generated_by" in row ? row.generated_by : row.declared_by;
      if (value) businessUserIds.add(value);
    }
  }

  const summaries: PlatformUserSummary[] = users.map((user) => {
    const authorization = authorizationById.get(user.id);
    const trial = trialByUserId.get(user.id);
    const subscription = subscriptionByOwnerId.get(user.id);
    const entitlement = entitlementByUserId.get(user.id);
    const isPlatformAdmin = administratorIds.has(user.id);
    const isCollaborator = authorization?.account_mode === "collaborator";
    const sharedAccessCount = sharedAccessCounts.get(user.id) ?? 0;
    const effectiveShares = effectiveSharesByUserId.get(user.id);
    const validEffectiveShares = effectiveShares
      && [effectiveShares.total_count, effectiveShares.manager_count, effectiveShares.read_only_count]
        .every((count) => Number.isSafeInteger(count) && count >= 0)
      && effectiveShares.total_count === effectiveShares.manager_count + effectiveShares.read_only_count;
    const reasons = new Set<string>();
    if (user.id === currentUserId) reasons.add("Compte administrateur actuellement connecté");
    if (administratorIds.has(user.id)) reasons.add("Administrateur PatriGest");
    if (appointedByIds.has(user.id)) reasons.add("Relation d’administration conservée");
    if ((counts.get(user.id) ?? 0) > 0) reasons.add("Dossier possédé");
    if (sharedAccessCount > 0) reasons.add("Accès à un dossier partagé");
    if (activeInvitationUserIds.has(user.id) || (user.email && activeInvitationEmails.has(user.email.trim().toLowerCase()))) reasons.add("Invitation de partage active");
    if (businessUserIds.has(user.id)) reasons.add("Données métier associées");
    if (billingDependenciesResult.error) reasons.add("Vérification de l’historique de facturation indisponible");
    if (usersWithPaidHistory.has(user.id)) reasons.add(PAID_HISTORY_DELETION_BLOCK);
    return {
      id: user.id,
      email: user.email ?? "",
      createdAt: user.created_at,
      firstName: profileById.get(user.id)?.first_name ?? "",
      lastName: profileById.get(user.id)?.last_name ?? "",
      emailConfirmed: Boolean(user.email_confirmed_at),
      ownedDossiers: counts.get(user.id) ?? 0,
      activeOwnedDossiers: activeCounts.get(user.id) ?? 0,
      authorizationStatus: authorization?.status,
      accountMode: authorization?.account_mode ?? null,
      isPlatformAdmin,
      accountAccessKind: isPlatformAdmin
        ? "platform_administrator"
        : trial?.state === "subscribed"
          ? "commercial_subscription"
          : trial?.state === "active"
            ? "trial_active"
            : trial?.state === "suspended" || trial?.state === "deletion_due"
              ? "trial_expired"
              : trial?.state === "legacy_access"
                ? "legacy_access"
                : trial?.state === "terms_required" || trial?.state === "awaiting_activation"
                  ? "trial_pending"
                  : "not_authorized",
      trial: trial ? {
        state: trial.state,
        startedAt: trial.started_at,
        endsAt: trial.ends_at,
        deletionEligibleAt: trial.deletion_eligible_at,
      } : null,
      subscription: subscription ? {
        id: subscription.id,
        planKey: subscription.plan_key,
        dossierCapacityKey: subscription.dossier_capacity_key,
        customActiveDossierLimit: subscription.custom_active_dossier_limit,
        status: subscription.status,
        currentPeriodStartedAt: subscription.current_period_started_at,
        currentPeriodEndsAt: subscription.current_period_ends_at,
        canceledAt: subscription.canceled_at,
      } : null,
      entitlements: entitlement ? {
        accessSource: entitlement.access_source,
        basePlanKey: entitlement.base_plan_key,
        effectivePlanKey: entitlement.effective_plan_key,
        baseActiveDossierLimit: entitlement.base_active_dossier_limit,
        effectiveActiveDossierLimit: entitlement.effective_active_dossier_limit,
        activeDossierCount: entitlement.active_dossier_count,
        planAssignmentBlockCode: entitlement.plan_assignment_block_code,
        entitlementOverrideBlockCode: entitlement.entitlement_override_block_code,
        administrativeAssignment: entitlement.administrative_assignment_id
          && entitlement.administrative_assignment_revision !== null
          && entitlement.administrative_plan_key
          && entitlement.administrative_billing_period
          && entitlement.administrative_dossier_capacity_key
          ? {
              id: entitlement.administrative_assignment_id,
              revision: entitlement.administrative_assignment_revision,
              planKey: entitlement.administrative_plan_key,
              billingPeriod: entitlement.administrative_billing_period,
              dossierCapacityKey: entitlement.administrative_dossier_capacity_key,
            }
          : null,
        administrativeOverride: entitlement.administrative_override_id
          && entitlement.administrative_override_revision !== null
          && entitlement.administrative_override_base_source
          ? {
              id: entitlement.administrative_override_id,
              revision: entitlement.administrative_override_revision,
              baseSource: entitlement.administrative_override_base_source,
              featurePlanKey: entitlement.administrative_override_feature_plan_key,
              dossierCapacityKey: entitlement.administrative_override_dossier_capacity_key,
            }
          : null,
      } : null,
      sharedAccessCount: isCollaborator ? null : sharedAccessCount,
      effectiveSharedAccess: isCollaborator && validEffectiveShares
        ? { total: effectiveShares.total_count, manager: effectiveShares.manager_count, readOnly: effectiveShares.read_only_count }
        : null,
      canResendActivationEmail: canResendActivationNotification(user, authorization, isPlatformAdmin),
      canDelete: reasons.size === 0,
      deletionBlockReasons: [...reasons],
    };
  });

  return {
    users: summaries,
    page,
    total: pageResult.data.total,
    totalPages: Math.max(1, pageResult.data.lastPage || Math.ceil(pageResult.data.total / ADMIN_USERS_PAGE_SIZE)),
  };
}

const PAID_HISTORY_DELETION_BLOCK = "Une période payée de l’historique de facturation dépend encore de l’attribution de ce compte.";

export async function deletePlatformUser(userId: string, input: { attemptId: string; reason: string }) {
  const { supabase, userId: currentUserId } = await requirePlatformAdministrator();
  if (userId === currentUserId) throw new Error("Vous ne pouvez pas supprimer votre propre compte administrateur.");
  const admin = createAdminClient();
  const { data: targetResult, error: targetError } = await admin.auth.admin.getUserById(userId);
  if (targetError || !targetResult.user) {
    if (isAdminAccountDeletionDurableNeutralizationEnabled()) {
      return deletePlatformUserWithDurableNeutralization(
        supabase,
        admin,
        {
          administratorUserId: currentUserId,
          targetUserId: userId,
          attemptId: input.attemptId,
          reason: input.reason,
        },
      );
    }
    throw new Error("Utilisateur introuvable.");
  }
  const email = targetResult.user.email ?? "";
  const now = new Date().toISOString();
  const blockingRelations = await Promise.all([
    admin.from("platform_administrators").select("user_id").or(`user_id.eq.${userId},appointed_by.eq.${userId}`).limit(1),
    admin.from("protected_persons").select("id").eq("owner_id", userId).limit(1),
    admin.from("protected_person_access").select("id").eq("user_id", userId).limit(1),
    admin.from("protected_person_invitations").select("id").eq("invited_by", userId).is("accepted_at", null).is("revoked_at", null).gt("expires_at", now).limit(1),
    email ? admin.from("protected_person_invitations").select("id").ilike("email", email).is("accepted_at", null).is("revoked_at", null).gt("expires_at", now).limit(1) : Promise.resolve({ data: [], error: null }),
    admin.from("categories").select("id").eq("owner_id", userId).limit(1),
    admin.from("transaction_documents").select("id").eq("created_by", userId).limit(1),
    admin.from("bank_statements").select("id").eq("created_by", userId).limit(1),
    admin.from("management_reports").select("id").eq("created_by", userId).limit(1),
    admin.from("management_report_documents").select("id").eq("generated_by", userId).limit(1),
    admin.from("management_report_transmissions").select("id").eq("declared_by", userId).limit(1),
    admin.from("management_report_approvals").select("id").eq("declared_by", userId).limit(1),
    admin.from("management_report_difficulties").select("id").eq("declared_by", userId).limit(1),
    admin.from("management_report_account_selections").select("id").eq("created_by", userId).limit(1),
  ]);
  if (blockingRelations.some((result) => result.error)) throw new Error("Impossible de vérifier les dépendances de cet utilisateur.");
  if (blockingRelations[0].data?.length) throw new Error("Cet utilisateur possède encore une relation d’administration et ne peut pas être supprimé.");
  if (blockingRelations.slice(1).some((result) => result.data?.length)) {
    throw new Error("Cet utilisateur ne peut pas être supprimé tant qu’il possède un dossier ou dispose encore d’un accès ou de données métier associées.");
  }
  const billingDependencies = await supabase.rpc("list_administrative_user_paid_history_dependencies", { p_user_ids: [userId] });
  if (billingDependencies.error || !billingDependencies.data) {
    throw new Error("Impossible de vérifier l’historique de facturation de cet utilisateur.");
  }
  if (billingDependencies.data.length > 0) throw new Error(PAID_HISTORY_DELETION_BLOCK);
  if (isAdminAccountDeletionDurableNeutralizationEnabled()) {
    return deletePlatformUserWithDurableNeutralization(
      supabase,
      admin,
      {
        administratorUserId: currentUserId,
        targetUserId: userId,
        attemptId: input.attemptId,
        reason: input.reason,
      },
    );
  }
  const { error } = await admin.auth.admin.deleteUser(userId);
  if (error) {
    const latestDependencies = await supabase.rpc("list_administrative_user_paid_history_dependencies", { p_user_ids: [userId] });
    if (!latestDependencies.error && latestDependencies.data?.length) throw new Error(PAID_HISTORY_DELETION_BLOCK);
    throw new Error("Impossible de supprimer cet utilisateur.");
  }
  return { accountDeleted: true as const, alreadyAbsent: false as const };
}

export type AdministrationDashboardData = {
  usersCount: number;
  pendingRequestsCount: number;
  pendingInvitationsCount: number;
  pendingRequests: Awaited<ReturnType<typeof getAccountRequests>>;
  pendingRegistrations: Awaited<ReturnType<typeof getPendingApplicationRegistrations>>;
};

export async function getAdministrationDashboardData(): Promise<AdministrationDashboardData> {
  const { supabase } = await requirePlatformAdministrator();
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const [usersResult, requestsResult, invitationsResult, pendingRegistrations] = await Promise.all([
    admin.auth.admin.listUsers({ page: 1, perPage: 1 }),
    supabase.from("account_requests").select("*").eq("status", "pending").order("created_at", { ascending: false }),
    admin.from("protected_person_invitations").select("id", { count: "exact", head: true }).is("accepted_at", null).is("revoked_at", null).gt("expires_at", now),
    getPendingApplicationRegistrations(),
  ]);

  if (usersResult.error || requestsResult.error || invitationsResult.error) {
    throw new Error("Impossible de charger le tableau de bord d’administration.");
  }

  return {
    usersCount: usersResult.data.total,
    pendingRequestsCount: pendingRegistrations.length,
    pendingInvitationsCount: invitationsResult.count ?? 0,
    pendingRequests: requestsResult.data.slice(0, 5),
    pendingRegistrations: pendingRegistrations.slice(0, 5),
  };
}

async function getAllAuthUsers(admin: ReturnType<typeof createAdminClient>) {
  const users: User[] = [];
  const perPage = 1000;

  for (let page = 1; ; page += 1) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error("Impossible de charger les utilisateurs.");
    users.push(...data.users);
    if (data.users.length < perPage) return users;
  }
}
