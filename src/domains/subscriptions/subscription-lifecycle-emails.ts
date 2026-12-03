import { z } from "zod";

const templates = {
  trial_started: ["Votre essai gratuit a commencé", "Vous pouvez gérer deux dossiers actifs pendant 30 jours.", "Fin de l’essai"],
  trial_23: ["Votre essai se termine dans 7 jours", "Retrouvez la souscription dans Mon compte.", "Fin de l’essai"],
  trial_27: ["Votre essai se termine dans 3 jours", "Retrouvez la souscription dans Mon compte.", "Fin de l’essai"],
  trial_suspended: ["Votre essai est terminé", "Les dossiers et documents sont suspendus. Vous pouvez encore souscrire depuis Mon compte.", "Date prévisionnelle de suppression"],
  trial_53: ["Rappel concernant votre compte", "Souscrivez dans Mon compte pour reprendre vos accès avant la suppression prévue.", "Date prévisionnelle de suppression"],
  trial_59: ["Dernier rappel concernant votre compte", "Souscrivez dans Mon compte pour reprendre vos accès avant la suppression prévue.", "Date prévisionnelle de suppression"],
  renewal_failed: ["Votre renouvellement est en attente de paiement", "Vos accès sont maintenus pendant le délai de grâce. Vérifiez votre moyen de paiement dans Mon compte.", "Fin du délai de grâce"],
  renewal_7: ["Rappel de paiement de votre renouvellement", "Vérifiez votre moyen de paiement depuis Mon compte.", "Fin du délai de grâce"],
  renewal_13: ["Fin prochaine de votre délai de grâce", "Vérifiez votre moyen de paiement depuis Mon compte pour garder vos accès.", "Fin du délai de grâce"],
  renewal_suspended: ["Vos accès PatriGest sont suspendus", "Vous pouvez consulter votre abonnement et rétablir vos droits depuis Mon compte.", "Date prévisionnelle de suppression"],
  renewal_restored: ["Vos droits PatriGest sont rétablis", "Le paiement de votre renouvellement a été vérifié et vos accès sont rétablis.", null],
  retention_started: ["Vos accès sont suspendus, vos données sont conservées", "Vous pouvez reprendre votre abonnement depuis Mon compte.", "Date prévisionnelle de suppression"],
  retention_30: ["Votre compte est en période de conservation", "Vous pouvez reprendre votre abonnement depuis Mon compte.", "Date prévisionnelle de suppression"],
  retention_7: ["Rappel avant la fin de la conservation", "Vous pouvez reprendre votre abonnement depuis Mon compte.", "Date prévisionnelle de suppression"],
  retention_1: ["Fin prochaine de la conservation de votre compte", "Vous pouvez reprendre votre abonnement depuis Mon compte.", "Date prévisionnelle de suppression"],
  administrative_30: ["Votre attribution administrative arrive à échéance", "Pour toute question sur vos droits, contactez notre équipe.", "Fin de votre attribution"],
  administrative_7: ["Rappel concernant votre attribution administrative", "Pour toute question sur vos droits, contactez notre équipe.", "Fin de votre attribution"],
  administrative_suspended: ["Votre attribution administrative est terminée", "Vos accès aux dossiers sont suspendus. Vous pouvez consulter les possibilités de reprise depuis Mon compte.", "Date prévisionnelle de suppression"],
} as const;

export const lifecycleNotificationJobs = z.array(z.object({
  id: z.uuid(), lease: z.uuid(), key: z.uuid(), email: z.email(),
  code: z.enum(Object.keys(templates) as [keyof typeof templates, ...(keyof typeof templates)[]]),
  deadline: z.iso.datetime({ offset: true }).nullable(),
})).max(8);

const date = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "long", timeStyle: "short", timeZone: "Europe/Paris",
});

export function lifecycleNotificationMessage(job: z.infer<typeof lifecycleNotificationJobs>[number]) {
  const [subject, body, dateLabel] = templates[job.code];
  const deadline = job.deadline && dateLabel ? `${dateLabel} : ${date.format(new Date(job.deadline))}, heure de Paris.` : null;
  const contact = "Une question ? Contactez support@jumeaweb.fr.";
  return {
    to: job.email,
    subject: `PatriGest — ${subject}`,
    text: [body, deadline, contact].filter(Boolean).join("\n\n"),
    html: `<p>${body}</p>${deadline ? `<p>${deadline}</p>` : ""}<p>${contact}</p>`,
    idempotencyKey: `patrigest-lifecycle/${job.key}`,
  };
}
