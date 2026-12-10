import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { getAccountView } from "../domains/account/account-navigation.ts";
import { requiresApplicationAccess } from "./supabase/proxy-route-policy.ts";

test("les anciennes URL Stripe n’ont plus de gestionnaire ni d’exception d’accès public", () => {
  for (const route of ["webhook", "webhook/live", "recovery", "recovery/live", "lifecycle", "erasure"]) {
    assert.equal(existsSync(new URL("../app/api/stripe/" + route + "/route.ts", import.meta.url)), false);
    assert.equal(requiresApplicationAccess("/api/stripe/" + route, false), true);
  }
  const proxy = readFileSync(new URL("./supabase/proxy.ts", import.meta.url), "utf8");
  assert.doesNotMatch(proxy, /Stripe|SubscriptionLifecycleCron|LifecycleErasureCron/);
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
