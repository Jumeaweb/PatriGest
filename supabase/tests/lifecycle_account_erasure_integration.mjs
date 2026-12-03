import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createClient } from "@supabase/supabase-js";
import PDFDocument from "pdfkit";
import { Resend } from "resend";
import { executeLifecycleErasure } from "../../src/domains/subscriptions/lifecycle-erasure-worker.ts";

const stack = "supabase_db_PatriGest-PAT-DOC-TRANSPORT-01B-Final";
const url = process.env.PAT_ERASURE_LOCAL_URL;
assert.ok(["http://127.0.0.1:60321", "http://localhost:60321"].includes(url));
assert.ok(process.env.PAT_ERASURE_LOCAL_SERVICE_KEY);
assert.match(spawnSync("docker.exe", ["port", stack, "5432/tcp"], { encoding: "utf8" }).stdout, /:60322\s*$/);
const real = createClient(url, process.env.PAT_ERASURE_LOCAL_SERVICE_KEY, { auth: { persistSession: false } });

function sql(query) {
  const result = spawnSync("docker.exe", ["exec", "-i", stack, "psql", "-XqAt", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1"], {
    input: query, encoding: "utf8", timeout: 30000,
  });
  if (result.status !== 0) throw new Error(result.stderr.trim());
  return result.stdout.trim();
}

function literal(value) {
  if (value === null) return "null";
  return "'" + String(value).replaceAll("'", "''") + "'";
}
const hash = data => createHash("sha256").update(data).digest("hex");
const flagsOff = () => sql(`select not stripe_sales_enabled and not commercial_access_enabled and not shared_access_enforcement_enabled
  and not notifications_enabled and not purges_enabled and not enforcement_enabled
  from public.billing_runtime_config cross join public.account_trial_runtime_config;`);
assert.equal(flagsOff(), "t");

// Enable the existing gates only within the privileged, isolated test
// transaction. Concurrent sessions never observe enabled global switches.
function fixtureRpc(...input) {
  const [name, args] = input;
  if (name !== "reserve_lifecycle_erasure_review" && name !== "seal_lifecycle_erasure") return real.rpc(...input);
  const call = name === "reserve_lifecycle_erasure_review" ? `public.${name}(${literal(args.p_job)}::uuid)`
    : `public.${name}(${literal(args.p_job)}::uuid,${literal(args.p_review_lease)}::uuid,`
     + `${literal(JSON.stringify(args.p_stripe_subjects))}::jsonb,${literal(args.p_expected_email)},${literal(args.p_confirmation_ciphertext)})`;
  const data = sql(`
    begin;
    update public.billing_runtime_config set purges_enabled=true;
    update public.account_trial_runtime_config set enforcement_enabled=true;
    select coalesce(to_jsonb(${call}),'null'::jsonb);
    update public.billing_runtime_config set purges_enabled=false;
    update public.account_trial_runtime_config set enforcement_enabled=false;
    commit;`);
  return Promise.resolve({ data: JSON.parse(data), error: null });
}

async function newFixture() {
  const email = `purge-${randomUUID()}@fixture.example`;
  const { data, error } = await real.auth.admin.createUser({ email, password: randomBytes(24).toString("base64url"), email_confirm: true });
  assert.ifError(error);
  return { email, id: data.user.id };
}

async function createPdf() {
  const doc = new PDFDocument();
  const chunks = [];
  doc.on("data", chunk => chunks.push(chunk));
  doc.text("Document fictif de recette PAT-STRIPE 06 + 07");
  doc.end();
  await once(doc, "end");
  return Buffer.concat(chunks);
}

const owner = await newFixture();
const other = await newFixture();
const resumed = await newFixture();
const [a,b,c,aid,bid,cid,statement,secondStatement,foreignStatement,reconciliation,foreignReconciliation,operation,report,reportDoc,job,episode,resumedJob,resumedEpisode,context,customer,price,subscription,invoice] =
  Array.from({ length: 23 }, randomUUID);
const correctedVersion = randomUUID();
const bankPath = (dossier, account, item) => `protected-persons/${dossier}/accounts/${account}/statements/${item}/statement`;
const pA = bankPath(a, aid, statement);
const pB = bankPath(b, bid, secondStatement);
const pC = bankPath(c, cid, foreignStatement);
const pB2 = sql(`select public.build_bank_statement_document_version_path('${b}','${bid}','${secondStatement}','${correctedVersion}');`);
const reportPath = `protected-persons/${b}/management-reports/${report}/management-report-draft.pdf`;
const finalPath = `protected-persons/${b}/management-reports/${report}/management-report.pdf`;
const snapshot = status => literal(JSON.stringify({
  report: { id: report, protected_person_id: b, report_year: "2025", period_start: "2025-01-01", period_end: "2025-12-31", status },
  person: { id: b }, amount: 150, statements: [{ statementId: secondStatement }],
}));
const pdf = await createPdf();
const objects = [["bank-statements",pA],["bank-statements",pB],["bank-statements",pB2],
  ["management-reports",reportPath],["management-reports",finalPath]];
for (const [bucket, path] of [...objects,["bank-statements",pC]]) {
  const result = await real.storage.from(bucket).upload(path,pdf,{ contentType: "application/pdf", upsert: false });
  assert.ifError(result.error);
}
const stripeSuffix = job.replaceAll("-", "");
console.log(`Recette isolée, candidature ${job}`);
sql(`
begin;
update public.application_user_authorizations set status='active',registration_intent='autonomous',account_mode='autonomous'
where user_id in ('${owner.id}','${other.id}','${resumed.id}');
insert into public.protected_persons(id,owner_id,first_name,last_name)
values ('${a}','${owner.id}','Fixture','Dossier un'),('${b}','${owner.id}','Fixture','Dossier deux'),
 ('${c}','${other.id}','Fixture','Tiers');
update storage.objects set owner='${owner.id}',owner_id='${owner.id}' where bucket_id='bank-statements' and name='${pC}';
insert into public.financial_accounts(id,protected_person_id,account_type,institution_name,account_name,initial_balance,initial_balance_date,status)
values ('${aid}','${a}','checking','Fixture','Compte un',100,'2025-01-01','active'),
 ('${bid}','${b}','checking','Fixture','Compte deux',150,'2025-01-01','active'),
 ('${cid}','${c}','checking','Fixture','Compte tiers',200,'2025-01-01','active');
insert into public.transactions(id,financial_account_id,transaction_date,transaction_type,label,amount)
values ('${operation}','${aid}','2025-01-15','income','Recette fictive',50);
insert into public.bank_statements(id,financial_account_id,statement_end_date,statement_balance,storage_path,
 original_file_name,mime_type,file_size,created_by)
values ('${statement}','${aid}','2025-01-31',150,'${pA}','fixture-A.pdf','application/pdf',${pdf.length},'${owner.id}'),
 ('${secondStatement}','${bid}','2025-01-31',150,'${pB}','fixture-B.pdf','application/pdf',${pdf.length},'${owner.id}'),
 ('${foreignStatement}','${cid}','2025-01-31',200,'${pC}','fixture-tiers.pdf','application/pdf',${pdf.length},'${owner.id}');
insert into public.bank_statement_document_versions(id,bank_statement_id,version_number,storage_path,path_kind,
 original_file_name,mime_type,file_size,sha256,integrity_status,verified_at,previous_version_id,correction_reason,created_by)
select '${correctedVersion}',v.bank_statement_id,2,'${pB2}','versioned','fixture-B-v2.pdf','application/pdf',${pdf.length},
  '${hash(pdf)}','verified',now(),v.id,'Version fictive de recette','${owner.id}'
from public.bank_statement_document_versions v where v.bank_statement_id='${secondStatement}' and v.version_number=1;
insert into public.bank_reconciliations(id,bank_statement_id,created_by)
values ('${reconciliation}','${statement}','${owner.id}'),('${foreignReconciliation}','${foreignStatement}','${other.id}');
select set_config('request.jwt.claim.sub','${owner.id}',true);
set local role authenticated;
select public.validate_bank_reconciliation('${reconciliation}');
reset role;
select set_config('request.jwt.claim.sub','${other.id}',true);
set local role authenticated;
select public.validate_bank_reconciliation('${foreignReconciliation}');
reset role;
select set_config('request.jwt.claim.sub','',true);
insert into public.management_reports(id,protected_person_id,report_year,period_start,period_end,status,generated_at,created_by)
values ('${report}','${b}',2025,'2025-01-01','2025-12-31','generated',now(),'${owner.id}');
insert into public.management_report_documents(id,management_report_id,document_type,storage_path,file_name,mime_type,file_size,
 preview_snapshot,snapshot_schema_version,generated_by)
values ('${reportDoc}','${report}','management_report_draft','${reportPath}','fixture-CRG.pdf','application/pdf',${pdf.length},
 ${snapshot("generated")}::jsonb,1,'${owner.id}');
insert into public.management_report_final_verifications(storage_object_id,report_id,storage_version,byte_count,sha256)
select o.id,'${report}',o.version,${pdf.length},'${hash(pdf)}' from storage.objects o where o.bucket_id='management-reports' and o.name='${finalPath}';
select set_config('request.jwt.claim.sub','${owner.id}',true);
set local role authenticated;
select public.finalize_management_report('${report}','${finalPath}','définitif.pdf','application/pdf',${pdf.length},${snapshot("finalized")}::jsonb,1);
reset role;
select set_config('request.jwt.claim.sub','',true);
insert into public.account_trials(user_id,terms_version,terms_accepted_at,started_at,ends_at,deletion_eligible_at)
select u,'fixture',now()-interval '61 days',now()-interval '61 days',now()-interval '31 days',now()-interval '1 day'
from unnest(array['${owner.id}'::uuid,'${resumed.id}'::uuid]) u;
insert into public.billing_lifecycle_episodes(id,owner_id,kind,episode_key,starts_at)
values ('${episode}','${owner.id}','trial',gen_random_uuid(),now()-interval '61 days'),
 ('${resumedEpisode}','${resumed.id}','trial',gen_random_uuid(),now()-interval '61 days');
insert into public.billing_purge_jobs(id,owner_id,episode_id,kind,request_key,eligible_at)
select v.job,v.owner,v.episode,'trial',gen_random_uuid(),t.deletion_eligible_at from
 (values ('${job}'::uuid,'${owner.id}'::uuid,'${episode}'::uuid),('${resumedJob}'::uuid,'${resumed.id}'::uuid,'${resumedEpisode}'::uuid)) v(job,owner,episode)
join public.account_trials t on t.user_id=v.owner;
insert into public.billing_stripe_contexts(id,stripe_account_id,mode) values ('${context}','acct_Erasure${stripeSuffix}','test');
insert into public.billing_customers(id,context_id,owner_id,stripe_customer_id)
values ('${customer}','${context}','${owner.id}','cus_Erasure${stripeSuffix}');
insert into public.billing_price_mappings(id,context_id,stripe_price_id,plan_key,billing_cycle,currency,amount_cents)
values ('${price}','${context}','price_Erasure${stripeSuffix}','essential','monthly','eur',300);
insert into public.billing_subscriptions(id,context_id,billing_customer_id,price_mapping_id,stripe_subscription_id,stripe_status,started_at,stripe_ended_at,end_reason)
values ('${subscription}','${context}','${customer}','${price}','sub_Erasure${stripeSuffix}','canceled',now()-interval '450 days',now()-interval '420 days','voluntary');
insert into public.billing_invoice_periods(id,context_id,billing_subscription_id,price_mapping_id,stripe_invoice_id,billing_reason,stripe_status,
 billed_from,billed_until,currency,amount_due_cents,stripe_reported_paid_at,payment_evidence,payment_verified_at,stripe_payment_intent_id)
values ('${invoice}','${context}','${subscription}','${price}','in_Erasure${stripeSuffix}','initial','paid',
 now()-interval '450 days',now()-interval '420 days','eur',300,now()-interval '450 days','stripe_verified',now()-interval '450 days','pi_Erasure${stripeSuffix}');
commit;`);

const foreign = () => sql(`select concat_ws('|',o.id,o.version,v.id,v.integrity_status,r.status)
from storage.objects o join public.bank_statement_document_versions v on v.storage_path=o.name
join public.bank_reconciliations r on r.bank_statement_id=v.bank_statement_id where o.name='${pC}';`);
const foreignBefore = foreign();
assert.ok(foreignBefore.endsWith("|validated"));
assert.equal(sql(`select status from public.management_reports where id='${report}';`),"finalized");
assert.equal(sql(`select count(*) from public.management_report_bank_statement_document_versions p
join public.management_report_documents d on d.id=p.management_report_document_id
where d.management_report_id='${report}' and p.bank_statement_id='${secondStatement}';`),"1");
assert.equal(sql(`select count(*) from public.bank_statement_document_versions where bank_statement_id='${secondStatement}';`),"2");
const ordinary = sql(`begin;
  do $$begin
    delete from public.bank_statement_document_versions where bank_statement_id='${statement}';
    raise exception 'ordinary delete succeeded';
  exception when sqlstate '55000' or foreign_key_violation then null;
  end$$;
  select not has_function_privilege('authenticated','public.seal_lifecycle_erasure(uuid,uuid,jsonb,text,text)','execute');
  rollback;`);
assert.equal(ordinary,"t");

const emailKey = randomBytes(32);
const noSend = async () => { throw Error("Notification prématurée"); };
let providerReviews = 0;
const unavailable = await executeLifecycleErasure({ rpc: fixtureRpc, storage: real.storage, auth: real.auth }, job, {
  key: emailKey, inspect: async () => { providerReviews++; return "unavailable"; }, send: noSend,
});
assert.equal(unavailable,"deferred");
assert.equal(providerReviews,1);
assert.equal(sql(`select irreversible_at is null from public.billing_purge_jobs where id='${job}'`),"t");
console.log("Stripe indisponible : aucune étape irréversible.");

const recovery = await fixtureRpc("reserve_lifecycle_erasure_review",{p_job:resumedJob});
assert.ok(recovery.data.lease);
sql(`insert into public.account_administrative_plan_assignments(owner_id,plan_key,billing_period,dossier_capacity_key,reason,created_by)
values ('${resumed.id}','essential','monthly','included','reprise de recette','${other.id}');`);
assert.equal((await fixtureRpc("seal_lifecycle_erasure",{
  p_job:resumedJob,p_review_lease:recovery.data.lease,p_stripe_subjects:[],p_expected_email:resumed.email,p_confirmation_ciphertext:"unused-fixture-cipher",
})).data,false);
console.log("Attribution avant le point irréversible : purge refusée.");

let interrupted = false;
const interruption = { from: bucket => ({ remove: async paths => {
  const secondWorker=await real.rpc("claim_sealed_lifecycle_erasure",{p_job:job});
  assert.ifError(secondWorker.error);
  assert.equal(secondWorker.data,null);
  const result = await real.storage.from(bucket).remove(paths);
  assert.ifError(result.error);
  interrupted = true;
  throw Error("FIXTURE_INTERRUPTION_AFTER_STORAGE");
} }) };
await assert.rejects(() => executeLifecycleErasure({ rpc: fixtureRpc, storage: interruption, auth: real.auth }, job, {
  key: emailKey, inspect: async () => "clear", send: noSend,
}), /FIXTURE_INTERRUPTION_AFTER_STORAGE/);
assert.equal(interrupted,true);
assert.equal((await real.auth.admin.getUserById(owner.id)).data.user.id,owner.id);
assert.ok((await real.auth.admin.deleteUser(owner.id)).error);
assert.equal(sql(`select public.has_application_business_access('${owner.id}');`),"f");
assert.equal(sql(`select state from public.billing_purge_jobs where id='${job}'`),"irreversible");
assert.equal(sql(`select count(*) from public.protected_persons where owner_id='${owner.id}'`),"0");
assert.equal(sql(`select count(*) from public.bank_reconciliations where id='${reconciliation}'`),"0");
assert.equal(sql(`select count(*) from public.management_reports where id='${report}'`),"0");
assert.equal(sql(`select count(*) from public.bank_statement_document_versions where bank_statement_id='${statement}'`),"0");
assert.equal(sql(`select count(*) from public.bank_statement_document_versions where bank_statement_id='${secondStatement}'`),"0");
assert.equal(sql(`select count(*) from public.transactions where id='${operation}'`),"0");
assert.equal(sql(`select public.receive_test_stripe_event('acct_Erasure${stripeSuffix}','evt_Late${stripeSuffix}',
  'invoice.paid','in_Late${stripeSuffix}','cus_Erasure${stripeSuffix}',clock_timestamp());`),"f");
assert.equal(sql(`select error_code from public.billing_stripe_events where stripe_event_id='evt_Late${stripeSuffix}'`),"ERASURE_LATE_PAYMENT_REVIEW");
assert.equal(sql(`select count(*) from billing_internal.accepted_invoice_periods p
join public.billing_invoice_periods i on i.id=p.invoice_id where i.billing_subscription_id='${subscription}';`),"0");
await assert.rejects(async () => sql(`insert into public.account_administrative_plan_assignments(owner_id,plan_key,billing_period,dossier_capacity_key,reason,created_by)
values ('${owner.id}','essential','monthly','included','reprise trop tardive','${other.id}');`),/irréversible/);
console.log("Effacement SQL atomique, retrait Storage interrompu, compte Auth préservé en attente.");

const deliveries=new Map();
let attempts=0;
const mail = createServer(async (req,res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const key = req.headers["idempotency-key"];
  if (!deliveries.has(key)) deliveries.set(key, JSON.parse(raw));
  attempts++;
  res.writeHead(attempts===1 ? 503 : 200,{"Content-Type":"application/json"});
  res.end(JSON.stringify(attempts===1 ? { name:"application_error",message:"fixture" } : { id:"fixture_confirmation" }));
});
mail.listen(0,"127.0.0.1");
await once(mail,"listening");
const resend = new Resend("re_fixture", {baseUrl:`http://127.0.0.1:${mail.address().port}`});
const send = async ({ idempotencyKey, ...message }) => {
  assert.equal(sql(`select count(*) from auth.users where id='${owner.id}'`),"0");
  const reply=await resend.emails.send({from:"PatriGest <noreply@fixture.example>",...message},{idempotencyKey});
  return reply.data?.id ?? null;
};
try {
  const executor={rpc:fixtureRpc,storage:real.storage,auth:real.auth};
  const options={key:emailKey,inspect:async () => { throw Error("Le scellage ne doit pas être rejoué"); },send};
  await assert.rejects(() => executeLifecycleErasure(executor,job,options),/ERASURE_CONFIRMATION_UNCONFIRMED/);
  assert.equal(await executeLifecycleErasure(executor,job,options),"completed");
  assert.equal(await executeLifecycleErasure(executor,job,options),"already_completed");
  assert.equal(deliveries.size,1);
  assert.equal(attempts,2);
  assert.equal(deliveries.get(`patrigest-erasure/${job}`).to,owner.email);
} finally {
  await new Promise(resolve => mail.close(resolve));
}
assert.equal(sql(`select count(*) from billing_internal.erasure_work
  where job_id='${job}' and confirmation_ciphertext is null and confirmation_sent_at is not null and dossiers='{}'`),"1");
assert.equal(sql(`select count(*) from billing_internal.erasure_objects where job_id='${job}'`),"0");
assert.equal(sql(`select count(*) from public.billing_customers c join public.billing_subscriptions s on s.billing_customer_id=c.id
join public.billing_invoice_periods i on i.billing_subscription_id=s.id where c.id='${customer}' and c.owner_id is null
 and i.id='${invoice}' and i.payment_evidence='stripe_verified'`),"1");
assert.equal(foreign(),foreignBefore);
assert.equal(hash(Buffer.from(await (await real.storage.from("bank-statements").download(pC)).data.arrayBuffer())),hash(pdf));
for (const [bucket,path] of objects) {
  const result = await real.storage.from(bucket).download(path);
  assert.equal(result.data,null);
  assert.ok(result.error);
}
assert.equal(flagsOff(),"t");
console.log("Purge qualifiée : absence physique, compte Auth supprimé, facture et dossier tiers conservés, notification finale unique.");
