import { z } from "zod";

const templates = {
  payment_refund_partial: ["Remboursement partiel", false],
  payment_refund_historical: ["Remboursement total d’une ancienne période", false],
  payment_refund_current: ["Remboursement total de la période courante", true],
  payment_dispute_open: ["Nouveau litige Stripe", false],
  payment_dispute_won: ["Litige Stripe remporté", false],
  payment_dispute_lost: ["Litige Stripe perdu", true],
  payment_fraud: ["Signalement Stripe de fraude", true],
  payment_reply_reminder: ["Rappel avant l’échéance de réponse au litige", false],
} as const;

export const paymentIncidentNotificationJobs = z.array(z.object({
  id: z.uuid(), lease: z.uuid(), key: z.uuid(), email: z.email(), mode: z.enum(["test", "live"]),
  code: z.enum(Object.keys(templates) as [keyof typeof templates, ...(keyof typeof templates)[]]),
  deadline: z.iso.datetime({ offset: true }).nullable(),
})).max(8);

export function paymentIncidentNotificationRecipient(env: NodeJS.ProcessEnv) {
  if (env.PAYMENT_INCIDENT_NOTIFICATIONS_ENABLED !== "true") return null;
  return z.email().parse(env.PAYMENT_INCIDENT_NOTIFICATIONS_TO?.trim() || "support@jumeaweb.fr");
}

const date = new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris" });
const url = "https://www.patrigest.fr/administration/incidents-paiement";

export function paymentIncidentNotificationMessage(job: z.infer<typeof paymentIncidentNotificationJobs>[number]) {
  const [title, actionable] = templates[job.code];
  const environment = job.mode === "test" ? "Test" : "Production";
  const deadline = job.deadline ? `Échéance de réponse le ${date.format(new Date(job.deadline))}, heure de Paris.` : null;
  const action = actionable ? "Une décision administrative est nécessaire." : null;
  const paragraphs = [`${title} dans l’environnement Stripe ${environment}.`, action, deadline].filter(Boolean);
  return {
    to: job.email,
    subject: `PatriGest [${environment}] — ${title}`,
    text: [...paragraphs, `Consulter les incidents de paiement ${url}`].join("\n\n"),
    html: `${paragraphs.map(paragraph => `<p>${paragraph}</p>`).join("")}<p><a href="${url}">Consulter les incidents de paiement</a></p>`,
    idempotencyKey: `patrigest-payment-incident/${job.key}`,
  };
}
