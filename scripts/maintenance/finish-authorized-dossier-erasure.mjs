import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { finishAuthorizedDossierErasure } from "../../src/domains/administration/dossier-erasure-storage.ts";

async function main() {
  const [target, job, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error("DOSSIER_ERASURE_ARGUMENTS");
  z.uuid().parse(job);
  const url = new URL(target);
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port;
  const remote = url.protocol === "https:" && url.hostname === "qtabsjeldxyrmozyybho.supabase.co" && !url.port;
  if ((!local && !remote) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("DOSSIER_ERASURE_TARGET");
  }
  const key = process.env.PAT_DOSSIER_ERASURE_SERVICE_KEY;
  if (!key) throw new Error("DOSSIER_ERASURE_CREDENTIAL_REQUIRED");
  const admin = createClient(url.origin, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const result = await finishAuthorizedDossierErasure(admin, job);
  console.log(result);
  if (result === "busy" || result === "incomplete") process.exitCode = 2;
}

main().catch(() => {
  console.error("Retrait non confirmé. Reprendre uniquement le même dossier et le même identifiant d’autorisation.");
  process.exitCode = 1;
});
