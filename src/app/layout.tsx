import type { Metadata } from "next";
import { Geist } from "next/font/google";
import { APP_NAME, APP_PUBLISHER_NAME } from "@/lib/app";
import "./globals.css";

const siteUrl = "https://www.patrigest.fr";
const siteDescription =
  "PatriGest centralise les comptes, opérations, relevés, justificatifs et patrimoine d'une personne protégée, et facilite la préparation du compte de gestion. Pour les particuliers exerçant une mesure de protection.";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  applicationName: APP_NAME,
  publisher: APP_PUBLISHER_NAME,
  title: {
    default: "PatriGest — Gestion des dossiers de personnes protégées",
    template: `%s | ${APP_NAME}`,
  },
  description: siteDescription,
  keywords: [
    "personne protégée",
    "curatelle",
    "tutelle",
    "sauvegarde de justice",
    "compte de gestion",
    "mandataire judiciaire",
    "gestion patrimoine",
    "PatriGest",
  ],
  category: "finance",
  alternates: {
    canonical: `${siteUrl}/`,
  },
  openGraph: {
    title: "PatriGest — Gestion des dossiers de personnes protégées",
    description: siteDescription,
    url: `${siteUrl}/`,
    siteName: APP_NAME,
    locale: "fr_FR",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "PatriGest — Gestion des dossiers de personnes protégées",
    description: siteDescription,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  appleWebApp: {
    title: APP_NAME,
    statusBarStyle: "default",
  },
};

const organizationJsonLd = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "Jumeaweb",
  url: "https://www.jumeaweb.fr",
  description: "Jumeaweb conçoit des applications web simples et utiles.",
};

const softwareJsonLd = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "PatriGest",
  applicationCategory: "BusinessApplication",
  operatingSystem: "Web",
  url: siteUrl,
  description: siteDescription,
  inLanguage: "fr-FR",
  publisher: {
    "@type": "Organization",
    name: "Jumeaweb",
    url: "https://www.jumeaweb.fr",
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="fr"
      className={`${geistSans.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(organizationJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }}
        />
        {children}
      </body>
    </html>
  );
}
