import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseConfig } from "./config";
import {
  isProtectedApplicationRoute,
  isStripeWebhookPost,
  isStripeScheduledRecovery,
  isSubscriptionLifecycleCron,
  isLifecycleErasureCron,
  requiresApplicationAccess,
  requiresBusinessRedirectForAdministrator,
} from "./proxy-route-policy";
import type { Database } from "@/types/database";

export async function updateSession(request: NextRequest) {
  if (isStripeWebhookPost(request.nextUrl.pathname, request.method)
    || isStripeScheduledRecovery(request.nextUrl.pathname, request.method)
    || isSubscriptionLifecycleCron(request.nextUrl.pathname, request.method)
    || isLifecycleErasureCron(request.nextUrl.pathname, request.method)) {
    return NextResponse.next({ request });
  }
  let response = NextResponse.next({ request });
  const { supabaseUrl, supabaseAnonKey } = getSupabaseConfig();

  const supabase = createServerClient<Database>(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, cacheHeaders) {
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value),
        );

        response = NextResponse.next({ request });

        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
        Object.entries(cacheHeaders).forEach(([name, value]) =>
          response.headers.set(name, value),
        );
      },
    },
  });

  const { data } = await supabase.auth.getClaims();
  const pathname = request.nextUrl.pathname;
  const isAccessWaitingRoute = pathname.startsWith("/acces-en-attente");
  const isInvitationRecoveryRoute = pathname === "/invitations";
  const isProtectedRoute = isProtectedApplicationRoute(pathname);

  if (isProtectedRoute && !data?.claims) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/connexion";
    loginUrl.search = "";
    if (isInvitationRecoveryRoute) loginUrl.searchParams.set("next", "/invitations");
    return NextResponse.redirect(loginUrl);
  }

  if (data?.claims) {
    const userId = data.claims.sub;
    const requiresAuthorizedAccess = requiresApplicationAccess(pathname, true);
    const [{ data: administrator }, access] = await Promise.all([
      supabase.from("platform_administrators").select("user_id").eq("user_id", userId).maybeSingle(),
      supabase.rpc("get_private_application_access"),
    ]);
    const hasApplicationAccess = access.data === "active";

    if (requiresAuthorizedAccess && !hasApplicationAccess && !(isInvitationRecoveryRoute && access.data === "pending")) {
      if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Accès refusé." }, { status: 403 });
      const waitingUrl = request.nextUrl.clone();
      waitingUrl.pathname = "/acces-en-attente";
      waitingUrl.search = "";
      return NextResponse.redirect(waitingUrl);
    }

    if (isAccessWaitingRoute && hasApplicationAccess) {
      const dashboardUrl = request.nextUrl.clone();
      dashboardUrl.pathname = "/tableau-de-bord";
      dashboardUrl.search = "";
      return NextResponse.redirect(dashboardUrl);
    }

    if (administrator && requiresBusinessRedirectForAdministrator(pathname)) {
      const administrationUrl = request.nextUrl.clone();
      administrationUrl.pathname = "/administration";
      administrationUrl.search = "";
      return NextResponse.redirect(administrationUrl);
    }
  }

  return response;
}
