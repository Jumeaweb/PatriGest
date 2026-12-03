import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import { lifecycleNotificationMessage } from "./subscription-lifecycle-emails.ts";

test("transporte l’avis avec le SDK Resend vers une boîte de recette en boucle locale", async () => {
  const fixture = lifecycleNotificationMessage({
    email: "billing@fixture.example", code: "renewal_restored", deadline: null,
    key: "9a992f28-6db7-4115-97ba-03aaeef417f1",
  });
  const deliveries = new Map();
  const attempts = [];
  const mailbox = createServer(async (request, response) => {
    let payload = "";
    for await (const chunk of request) payload += chunk;
    const key = request.headers["idempotency-key"];
    attempts.push({ key, method: request.method, url: request.url, payload });
    const alreadyDelivered = deliveries.has(key);
    if (!alreadyDelivered) deliveries.set(key, JSON.parse(payload));
    response.writeHead(alreadyDelivered ? 200 : 503, { "Content-Type": "application/json" });
    response.end(JSON.stringify(alreadyDelivered ? { id: "email_fixture" } : { name: "application_error", message: "fixture" }));
  });
  mailbox.listen(0, "127.0.0.1");
  await once(mailbox, "listening");
  const env = { key: process.env.RESEND_API_KEY, base: process.env.RESEND_BASE_URL };
  process.env.RESEND_API_KEY = "re_fixture_not_a_secret";
  process.env.RESEND_BASE_URL = `http://127.0.0.1:${mailbox.address().port}`;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      if (specifier === "@/lib/app") return { url: new URL("../../lib/app.ts", import.meta.url).href, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try {
    const { sendEmailWithResend } = await import("../../lib/email/resend-transport.ts");
    await assert.rejects(() => sendEmailWithResend(fixture), /Échec/);
    assert.deepEqual(await sendEmailWithResend(fixture), { providerMessageId: "email_fixture" });
    assert.equal(deliveries.size, 1);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    assert.equal(attempts[0].method, "POST");
    assert.equal(attempts[0].url, "/emails");
    assert.equal(deliveries.get(fixture.idempotencyKey).to, "billing@fixture.example");
  } finally {
    hooks.deregister();
    if (env.key === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = env.key;
    if (env.base === undefined) delete process.env.RESEND_BASE_URL;
    else process.env.RESEND_BASE_URL = env.base;
    await new Promise(resolve => mailbox.close(resolve));
  }
});
