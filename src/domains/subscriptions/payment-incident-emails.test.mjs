import assert from "node:assert/strict";
import test from "node:test";
import { paymentIncidentNotificationJobs, paymentIncidentNotificationMessage, paymentIncidentNotificationRecipient } from "./payment-incident-emails.ts";

const id = "94311ec6-1b0e-4e8d-a5a2-e575dc9bfe1a";

test("l’envoi administratif exige une activation serveur et valide le destinataire", () => {
  assert.equal(paymentIncidentNotificationRecipient({}), null);
  assert.equal(paymentIncidentNotificationRecipient({ PAYMENT_INCIDENT_NOTIFICATIONS_ENABLED: "true" }), "support@jumeaweb.fr");
  assert.equal(paymentIncidentNotificationRecipient({ PAYMENT_INCIDENT_NOTIFICATIONS_ENABLED: "true", PAYMENT_INCIDENT_NOTIFICATIONS_TO: " ops@example.test " }), "ops@example.test");
  assert.throws(() => paymentIncidentNotificationRecipient({ PAYMENT_INCIDENT_NOTIFICATIONS_ENABLED: "true", PAYMENT_INCIDENT_NOTIFICATIONS_TO: "invalid" }));
});

test("un avis Test conserve sa clé, son échéance et un lien administratif sans données de paiement", () => {
  const [job] = paymentIncidentNotificationJobs.parse([{
    id, lease: id, key: id, email: "ops@example.test", mode: "test", code: "payment_fraud",
    deadline: "2027-01-05T05:30:00+00:00", customer: "PRIVATE_CUSTOMER", card: "PRIVATE_CARD",
  }]);
  const mail = paymentIncidentNotificationMessage(job);
  assert.match(mail.subject, /\[Test\].*fraude/);
  assert.match(mail.text, /Une décision administrative est nécessaire/);
  assert.match(mail.text, /Échéance de réponse/);
  assert.match(mail.html, /\/administration\/incidents-paiement/);
  assert.doesNotMatch(JSON.stringify(mail), /PRIVATE_CUSTOMER|PRIVATE_CARD/);
  assert.equal(mail.idempotencyKey, paymentIncidentNotificationMessage({ ...job, lease: "1967a7a5-98fa-4f5c-baf5-04c42d6076ae" }).idempotencyKey);
  assert.match(paymentIncidentNotificationMessage({ ...job, mode: "live" }).subject, /\[Production\]/);
});
