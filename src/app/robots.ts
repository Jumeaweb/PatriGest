import type { MetadataRoute } from "next";

const siteUrl = "https://www.patrigest.fr";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: ["/", "/tarifs", "/mentions-legales"],
      disallow: [
        "/administration",
        "/tableau-de-bord",
        "/dossiers",
        "/mon-compte",
        "/parametres",
        "/acces-en-attente",
        "/historique-versions",
        "/invitation",
        "/invitations",
        "/auth",
        "/api",
        "/navigation-scroll-diagnostic",
        "/connexion",
        "/inscription",
        "/demande-acces",
        "/mot-de-passe-oublie",
        "/nouveau-mot-de-passe",
        "/changement-adresse-email",
      ],
    },
    sitemap: `${siteUrl}/sitemap.xml`,
    host: siteUrl,
  };
}
