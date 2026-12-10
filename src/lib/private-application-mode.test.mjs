import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { GET as runLifecycle } from "../app/api/stripe/lifecycle/route.ts";
import { POST as runErasure } from "../app/api/stripe/erasure/route.ts";
import { getAccountView } from "../domains/account/account-navigation.ts";
import { stripeModeConfig } from "../domains/subscriptions/stripe-mode.ts";

test("les fonctions Stripe restent fermées même si des anciennes variables sont présentes", () => {
  for (const mode of ["test", "live"]) {
    const prefix = "STRIPE_" + mode.toUpperCase();
    for (const feature of ["CHECKOUT", "WEBHOOK", "BILLING", "TRIAL_SCHEDULE", "CADENCE", "ERASURE_REVIEW"]) {
      assert.equal(stripeModeConfig(mode, feature, {
        [prefix + "_" + feature + "_ENABLED"]: "true",
        [prefix + "_SECRET_KEY"]: "rk_" + mode + "_fixture",
        [prefix + "_ACCOUNT_ID"]: "acct_fixture",
      }), null);
    }
  }
  assert.equal(runLifecycle().status, 503);
  assert.equal(runErasure().status, 503);
});

test("les anciennes vues de compte reviennent au profil et Mes données reste accessible", () => {
  for (const oldView of ["abonnement", "factures", "resiliation"]) assert.equal(getAccountView(oldView), "profile");
  assert.equal(getAccountView("donnees"), "data");
  assert.equal(getAccountView("securite"), "security");
});

test("les actions d’inscription refusent l’absence d’invitation avant l’appel Auth", () => {
  const action = readFileSync(new URL("../app/(auth)/actions.ts", import.meta.url), "utf8");
  const signup = action.slice(action.indexOf("export async function signupAction"), action.indexOf("export async function forgotPasswordAction"));
  const signupCall = signup.indexOf("supabase.auth.signUp(");
  assert.ok(signupCall > 0);
  assert.match(signup.slice(0, signupCall), /if \(!invitationToken.success\) return/);
  assert.match(signup.slice(0, signupCall), /if \(!invitation\) return/);
  assert.match(signup.slice(0, signupCall), /adresse email associée/);
  assert.match(signup.slice(signupCall), /patrigest_signup_proof: createHash/);
  assert.doesNotMatch(signup, /trialTermsAccepted/);
});
