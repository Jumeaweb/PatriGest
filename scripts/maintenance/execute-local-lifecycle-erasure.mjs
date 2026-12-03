import { createClient } from "@supabase/supabase-js";
import { Resend } from "resend";
import { z } from "zod";
import { executeLifecycleErasure } from "../../src/domains/subscriptions/lifecycle-erasure-worker.ts";

async function main() {
  if (process.argv.length !== 3) throw new Error("ERASURE_JOB_REQUIRED");
  const job = z.uuid().parse(process.argv[2]);
  const url = process.env.PAT_ERASURE_LOCAL_URL;
  const serviceKey = process.env.PAT_ERASURE_LOCAL_SERVICE_KEY;
  const mailUrl = new URL(process.env.PAT_ERASURE_LOCAL_MAIL_URL ?? "");
  const key = Buffer.from(process.env.PAT_ERASURE_CONFIRMATION_KEY ?? "", "base64url");
  if (url !== "http://127.0.0.1:60321" || !serviceKey || key.length !== 32
    || mailUrl.protocol !== "http:" || mailUrl.hostname !== "127.0.0.1" || !mailUrl.port
    || mailUrl.username || mailUrl.password || mailUrl.pathname !== "/" || mailUrl.search || mailUrl.hash) {
    throw new Error("ERASURE_LOCAL_TARGET_REQUIRED");
  }
  const admin = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } });
  const resend = new Resend("re_fixture", { baseUrl: mailUrl.origin });
  const result = await executeLifecycleErasure(admin, job, {
    key,
    inspect: async () => "unavailable",
    send: async ({ idempotencyKey, ...message }) => {
      const { data } = await resend.emails.send({ from: "PatriGest <noreply@fixture.example>", ...message }, { idempotencyKey });
      return data?.id ?? null;
    },
  });
  console.log(result);
}

main().catch(() => {
  console.error("Traitement local interrompu. Consultez l’état de la candidature avant toute reprise.");
  process.exitCode = 1;
});
