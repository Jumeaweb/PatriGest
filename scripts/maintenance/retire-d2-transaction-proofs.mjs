import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import { exactTransactionProofRemoval, retireTransactionProof } from "../../src/domains/transactions/services/transaction-proof-retirement.ts";

const [mode, personId, ...ids] = process.argv.slice(2);
const target = "https://qtabsjeldxyrmozyybho.supabase.co";
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (mode !== "--execute" || !z.uuid().safeParse(personId).success
    || !z.array(z.uuid()).length(3).safeParse(ids).success || new Set(ids).size !== 3
    || process.env.NEXT_PUBLIC_SUPABASE_URL !== target || !serviceRoleKey) {
  throw new Error("Indiquez --execute, le dossier fictif et les trois identifiants distincts validés pour patrigest-dev.");
}

const admin = createClient(target, serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false } });
const dossier = await admin.from("protected_persons").select("id")
  .eq("id", personId).eq("first_name", "Camille").eq("last_name", "PAT-STRIPE-RECETTE").maybeSingle();
if (dossier.error || dossier.data?.id !== personId) throw new Error("Le dossier fictif n’a pas pu être confirmé.");

const removeExact = exactTransactionProofRemoval(target, serviceRoleKey);
for (const [index, id] of ids.entries()) {
  await retireTransactionProof({ admin, personId, id, byOperation: false, removeExact });
  console.log(`Retrait ${index + 1}/3 confirmé.`);
}
