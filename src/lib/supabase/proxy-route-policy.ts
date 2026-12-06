const PRIVATE_ROUTE_PREFIXES = [
  "/tableau-de-bord",
  "/dossiers",
  "/administration",
  "/parametres",
  "/mon-compte",
  "/invitations",
  "/api",
] as const;

const PUBLIC_RELEASE_HISTORY_PATH = "/historique-versions";

export function isStripeWebhookPost(pathname: string, method: string) {
  return method === "POST" && (pathname === "/api/stripe/webhook" || pathname === "/api/stripe/webhook/live");
}

export function isStripeScheduledRecovery(pathname: string, method: string) {
  return method === "GET" && (pathname === "/api/stripe/recovery" || pathname === "/api/stripe/recovery/live");
}

export function isSubscriptionLifecycleCron(pathname: string, method: string) {
  return pathname === "/api/stripe/lifecycle" && method === "GET";
}

export function isLifecycleErasureCron(pathname: string, method: string) {
  return pathname === "/api/stripe/erasure" && method === "POST";
}

export function isProtectedApplicationRoute(pathname: string) {
  return PRIVATE_ROUTE_PREFIXES.some((path) => pathname.startsWith(path));
}

export function requiresApplicationAccess(pathname: string, authenticated: boolean) {
  return isProtectedApplicationRoute(pathname)
    || (authenticated && pathname === PUBLIC_RELEASE_HISTORY_PATH);
}

export function requiresBusinessRedirectForAdministrator(pathname: string) {
  return pathname.startsWith("/dossiers") || pathname.startsWith("/parametres/categories");
}

export function isSuspendedApplicationRoute(
  pathname: string,
  view: string | null,
  commercialRestricted: boolean | null,
  trialRestricted: boolean,
) {
  const accountPage = pathname === "/parametres/compte";
  if (commercialRestricted === null) {
    return trialRestricted && !(accountPage && ["abonnement", "factures", "resiliation"].includes(view ?? ""));
  }
  return commercialRestricted && !accountPage && pathname !== "/mon-compte";
}

