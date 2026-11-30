import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getProofWriteDenial } from "./transaction-proof-access.ts";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const service = source("./transaction-proof-service.ts");
const durableService = source("./transaction-proof-durable.ts");
const reservation = source("./transaction-proof-durable-reservation.ts");
const route = source("../../../app/api/dossiers/[protectedPersonId]/operations/[transactionId]/justificatif/route.ts");
const action = source("../actions.ts");
const form = source("../components/transaction-form.tsx");
const nextConfig = source("../../../../next.config.ts");
const allowed = { personId: "dossier", transactionPersonId: "dossier", transactionType: "expense", transferId: null, proofReference: "2026-0001", role: "owner", closed: false };

test("owner et manager peuvent écrire, read_only est refusé", () => {
  assert.equal(getProofWriteDenial(allowed), null);
  assert.equal(getProofWriteDenial({ ...allowed, role: "manager" }), null);
  assert.equal(getProofWriteDenial({ ...allowed, role: "read_only" }), "read_only");
});

test("autre dossier, recette et virement ne peuvent recevoir le justificatif", () => {
  assert.equal(getProofWriteDenial({ ...allowed, transactionPersonId: "autre" }), "not_found");
  assert.equal(getProofWriteDenial({ ...allowed, transactionType: "income" }), "not_found");
  assert.equal(getProofWriteDenial({ ...allowed, transferId: "virement" }), "not_found");
});

test("un exercice clôturé interdit ajout et remplacement côté service", () => {
  assert.equal(getProofWriteDenial({ ...allowed, closed: true }), "closed");
  assert.match(service, /getProofWriteDenial\(/);
  assert.match(service, /isDateInClosedPeriod\(context\.transaction\.transaction_date, context\.person\.managementPeriods\)/);
  assert.match(service, /if \(denial === "closed"\)[\s\S]*?await executeDurableTransactionProofOperation/);
  assert.match(reservation, /rpc\(\s*"reserve_transaction_proof_for_storage"/);
  assert.match(durableService, /rpc\("finalize_transaction_proof_version"/);
});

test("la route API existante utilise les validations et le service partagés", () => {
  assert.match(route, /const formData = await request\.formData\(\)/);
  assert.match(route, /await saveTransactionProof\(protectedPersonId, transactionId, proof,/);
  assert.match(route, /getTransactionProofDescriptor\(protectedPersonId, transactionId/);
  assert.match(route, /listTransactionProofHistory\(protectedPersonId, transactionId\)/);
  assert.match(service, /await executeDurableTransactionProofOperation\(/);
  assert.match(durableService, /\.upload\(\s*reservation\.storagePath,\s*input\.file\.bytes,/);
  assert.match(durableService, /upsert: false/);
  assert.doesNotMatch(service, /\.from\("transaction_documents"\)|\.storage\.from\(/);
  assert.match(route, /await deleteTransactionProof\(protectedPersonId, transactionId\)/);
});

test("le champ fichier existe seulement pour une dépense en création", () => {
  assert.match(form, /mode === "expense" && !transaction && <ProofFileField/);
  assert.match(form, /id="proofFile" name="proofFile" type="file"/);
  assert.match(form, /accept="application\/pdf,image\/jpeg,image\/png"/);
  assert.match(form, /un seul PDF, JPEG ou PNG de 10 Mo maximum/);
  assert.doesNotMatch(form, /mode === "income"[^\n]+name="proofFile"/);
  assert.doesNotMatch(form, /mode === "transfer"[^\n]+name="proofFile"/);
  assert.match(nextConfig, /bodySizeLimit: "11mb"/);
});

test("le formulaire sans justificatif garde l’action existante et le formulaire avec justificatif utilise le transport direct", () => {
  assert.match(action, /formData\.has\("proofFile"\)[\s\S]*await createTransaction\(/);
  assert.match(form, /uploadReservedProof\(.*depense-avec-justificatif/);
  assert.match(form, /router\.push\(returnHref\)/);
});

test("une erreur récupérable conserve les champs et le fichier du formulaire", () => {
  assert.match(form, /const \[state, formAction, pending\] = useActionState/);
  assert.match(form, /const submit = \(event: FormEvent<HTMLFormElement>\)/);
  assert.match(form, /event\.preventDefault\(\);[\s\S]*const formData = new FormData\(event\.currentTarget\);[\s\S]*startTransition\(\(\) => formAction\(formData\)\)/);
  assert.match(form, /<form className="grid gap-3 sm:grid-cols-2" onSubmit=\{submit\}/);
  assert.doesNotMatch(form, /<form action=\{formAction\}/);
  assert.match(form, /disabled=\{pending \|\| Boolean\(uploadPhase\)\}/);
  assert.doesNotMatch(form, /\.reset\(|reset\(/);

});

test("le justificatif facultatif est mono-fichier, remplaçable et retirable avant création", () => {
  assert.match(form, /const \[proofFile, setProofFile\] = useState<File \| null>\(null\)/);
  assert.match(form, /event\.target\.files\?\.\[0\] \?\? null/);
  assert.doesNotMatch(form, /multiple/);
  assert.match(form, /file\?\.name \?\? "Aucun fichier sélectionné"/);
  assert.match(form, /file \? "Remplacer" : "Choisir"/);
  assert.match(form, /aria-label=\{`Retirer le justificatif \$\{file\.name\}`\}/);
  assert.match(form, /inputRef\.current\.value = ""/);
  assert.match(form, /formData\.delete\("proofFile"\)/);
});
