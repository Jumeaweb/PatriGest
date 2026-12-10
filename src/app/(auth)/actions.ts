"use server";

import { redirect } from "next/navigation";
import { createHash } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { getAuthErrorMessage } from "@/lib/auth/errors";
import {
  getAuthCallbackOrigin,
  getPasswordRecoveryRedirectUrl,
  getSafeNextPath,
} from "@/lib/auth/redirects";
import { getDossierInvitationPath, getDossierInvitationTokenFromPath } from "@/lib/auth/invitation-destination";
import {
  INVITATION_RECOVERY_COOKIE,
  INVITATION_RECOVERY_COOKIE_MAX_AGE,
  INVITATION_RECOVERY_COOKIE_PATH,
} from "@/lib/auth/invitation-recovery";
import { shouldRecoverInvitedAuthAccount } from "@/lib/auth/invited-signup-recovery";
import type { AuthActionState } from "@/lib/auth/state";
import { createClient } from "@/lib/supabase/server";
import { validateSignupInvitation } from "@/domains/access/actions";
import { getInvitationPreview, hasRecoverableDossierInvitations } from "@/domains/access/services";
import { trySendPendingRegistrationNotification } from "@/domains/administration/services/registration-review-notification-service";

const emailSchema = z.email("Saisissez une adresse email valide.").trim();
const passwordSchema = z.string("Saisissez votre mot de passe.").min(8, "Le mot de passe doit contenir au moins 8 caractères.").max(72, "Le mot de passe ne peut pas dépasser 72 caractères.");
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1, "Saisissez votre mot de passe.") });
const signupSchema = z.object({
  email: emailSchema,
  firstName: z.string("Saisissez votre prénom.").trim().min(1, "Saisissez votre prénom.").max(80, "Le prénom ne peut pas dépasser 80 caractères."),
  lastName: z.string("Saisissez votre nom.").trim().min(1, "Saisissez votre nom.").max(80, "Le nom ne peut pas dépasser 80 caractères."),
  password: passwordSchema,
  passwordConfirmation: z.string("Confirmez votre mot de passe."),
}).refine((data) => data.password === data.passwordConfirmation, {
  message: "Les mots de passe ne correspondent pas.",
  path: ["passwordConfirmation"],
});
const resetPasswordSchema = z.object({ email: emailSchema });
const updatePasswordSchema = z.object({
  password: passwordSchema,
  passwordConfirmation: z.string(),
}).refine((data) => data.password === data.passwordConfirmation, {
  message: "Les mots de passe ne correspondent pas.",
  path: ["passwordConfirmation"],
});

function validationError(error: z.ZodError): AuthActionState {
  return { status: "error", message: "Vérifiez les informations saisies.", fieldErrors: error.flatten().fieldErrors };
}

async function rememberInvitationRecovery(invitationId: string) {
  const cookieStore = await cookies();
  cookieStore.set(INVITATION_RECOVERY_COOKIE, invitationId, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: INVITATION_RECOVERY_COOKIE_PATH,
    maxAge: INVITATION_RECOVERY_COOKIE_MAX_AGE,
  });
}

export async function loginAction(_state: AuthActionState, formData: FormData): Promise<AuthActionState> {
  const parsed = loginSchema.safeParse({ email: formData.get("email"), password: formData.get("password") });
  if (!parsed.success) return validationError(parsed.error);

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword(parsed.data);
  if (error) {
    return { status: "error", message: getAuthErrorMessage(error, "Connexion impossible. Vérifiez vos informations et réessayez.") };
  }
  if (data.user) await trySendPendingRegistrationNotification(data.user.id);
  const requestedNext = typeof formData.get("next") === "string" ? String(formData.get("next")) : null;
  const safeNext = getSafeNextPath(requestedNext, "");
  if (safeNext) redirect(safeNext);
  let hasInvitationRecovery = false;
  if (data.user) {
    try {
      hasInvitationRecovery = await hasRecoverableDossierInvitations(data.user.id);
    } catch {
      // Le parcours Auth normal reste disponible si la reprise d’invitation est indisponible.
    }
  }
  if (hasInvitationRecovery) redirect("/invitations");
  redirect("/tableau-de-bord");
}

export async function signupAction(_state: AuthActionState, formData: FormData): Promise<AuthActionState> {
  const invitationToken = z.string().min(32).max(128).safeParse(formData.get("invitationToken"));
  if (!invitationToken.success) return { status: "error", message: "Une invitation valide est nécessaire pour créer un compte." };
  const invitation = await validateSignupInvitation(invitationToken.data);
  if (!invitation) return { status: "error", message: "Cette invitation est invalide ou a expiré." };
  const registrationIntent = invitation.kind === "dossier" ? "collaborator" : "autonomous";
  const parsed = signupSchema.safeParse({
    email: formData.get("email"),
    firstName: formData.get("firstName"),
    lastName: formData.get("lastName"),
    password: formData.get("password"),
    passwordConfirmation: formData.get("passwordConfirmation"),
  });
  if (!parsed.success) return validationError(parsed.error);
  const normalizedEmail = parsed.data.email.toLowerCase();
  if (invitation && parsed.data.email.toLowerCase() !== invitation.email.toLowerCase()) return { status: "error", message: "Utilisez l’adresse email associée à cette invitation." };

  const origin = await getAuthCallbackOrigin();
  const supabase = await createClient();
  const { data: signupData, error } = await supabase.auth.signUp({
    email: parsed.data.email,
    password: parsed.data.password,
    options: {
      emailRedirectTo: `${origin}/auth/callback${invitation?.kind === "dossier" && invitationToken?.success ? `?next=${encodeURIComponent(getDossierInvitationPath(invitationToken.data))}` : ""}`,
      data: {
        first_name: parsed.data.firstName,
        last_name: parsed.data.lastName,
        patrigest_registration_intent: registrationIntent,
        patrigest_signup_proof: createHash("sha256").update(invitationToken.data).digest("hex"),
      },
    },
  });

  const shouldRecoverInvitedAccount = shouldRecoverInvitedAuthAccount({
    isDossierInvitation: invitation?.kind === "dossier" && Boolean(invitationToken?.success),
    signUpErrorCode: error?.code,
    identityCount: signupData.user?.identities?.length ?? null,
  });
  if (invitation?.kind === "dossier" && (!error || shouldRecoverInvitedAccount)) {
    await rememberInvitationRecovery(invitation.id);
  }
  if (shouldRecoverInvitedAccount && invitationToken?.success) {
    const redirectTo = await getPasswordRecoveryRedirectUrl(getDossierInvitationPath(invitationToken.data));
    const { error: recoveryError } = await supabase.auth.resetPasswordForEmail(normalizedEmail, { redirectTo });
    if (recoveryError && recoveryError.code !== "over_email_send_rate_limit") {
      console.error("[PatriGest] Échec de récupération d’un compte invité existant", { code: recoveryError.code });
    }
    return { status: "success", message: "Vérifiez votre messagerie pour poursuivre votre inscription.", email: normalizedEmail };
  }
  if (error?.code === "user_already_exists") {
    return { status: "success", message: "Vérifiez votre messagerie pour poursuivre votre inscription.", email: normalizedEmail };
  }
  if (error) {
    return { status: "error", message: getAuthErrorMessage(error, "Impossible de créer le compte. Réessayez dans quelques instants.") };
  }
  return {
    status: "success",
    message: registrationIntent === "autonomous"
      ? "Confirmez votre adresse e-mail. L’administrateur pourra ensuite activer votre accès."
      : "Confirmez votre adresse e-mail pour poursuivre l’acceptation de votre invitation.",
    email: normalizedEmail,
  };
}

export async function forgotPasswordAction(_state: AuthActionState, formData: FormData): Promise<AuthActionState> {
  const parsed = resetPasswordSchema.safeParse({ email: formData.get("email") });
  if (!parsed.success) return validationError(parsed.error);

  const nextPath = getSafeNextPath(typeof formData.get("next") === "string" ? String(formData.get("next")) : null, "/tableau-de-bord");
  const invitationToken = getDossierInvitationTokenFromPath(nextPath);
  if (invitationToken) {
    const invitation = await getInvitationPreview(invitationToken);
    if (invitation.status === "pending" && invitation.invitation.email.toLowerCase() === parsed.data.email.toLowerCase()) {
      await rememberInvitationRecovery(invitation.invitation.id);
    }
  }
  const redirectTo = await getPasswordRecoveryRedirectUrl(nextPath);
  const supabase = await createClient();
  const { error } = await supabase.auth.resetPasswordForEmail(parsed.data.email, {
    redirectTo,
  });
  if (error?.code === "over_email_send_rate_limit") {
    return { status: "error", message: getAuthErrorMessage(error, "Réessayez dans quelques minutes.") };
  }
  return { status: "success", message: "Si un compte correspond à cette adresse, un email de réinitialisation vient d’être envoyé." };
}

export async function updatePasswordAction(_state: AuthActionState, formData: FormData): Promise<AuthActionState> {
  const parsed = updatePasswordSchema.safeParse({ password: formData.get("password"), passwordConfirmation: formData.get("passwordConfirmation") });
  if (!parsed.success) return validationError(parsed.error);

  const supabase = await createClient();
  const { data: claimsData } = await supabase.auth.getClaims();
  if (!claimsData?.claims) {
    return { status: "error", message: "Ce lien de réinitialisation est invalide ou a expiré. Demandez un nouvel email." };
  }
  const { error } = await supabase.auth.updateUser({ password: parsed.data.password });
  if (error) {
    return { status: "error", message: getAuthErrorMessage(error, "Impossible de modifier le mot de passe. Demandez un nouveau lien.") };
  }
  return { status: "success", message: "Votre mot de passe a été modifié.", redirectTo: getSafeNextPath(typeof formData.get("next") === "string" ? String(formData.get("next")) : null, "/tableau-de-bord") };
}

export async function logoutAction() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/");
}
