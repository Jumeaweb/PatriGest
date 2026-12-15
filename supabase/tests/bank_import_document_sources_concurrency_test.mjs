import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";

const container = "supabase_db_patrigest-dossier-erasure-qualification";
const args = ["exec","-i",container,"psql","-X","-qtAX","-U","postgres","-d","postgres","-v","ON_ERROR_STOP=1"];
const fixtureSql = (await readFile(new URL("bank_import_document_sources_test.sql", import.meta.url), "utf8"))
  .split("-- End of shared fictitious fixture.")[0];
const cleanupRun = process.argv[2];
assert.ok(!cleanupRun || /^[0-9a-f]{10}$/.test(cleanupRun), "Identifiant de recette invalide");
const runSuffix = cleanupRun ?? randomBytes(5).toString("hex");
const scope = "d5b-" + runSuffix + "-";
const isoApi = "http://127.0.0.1:61321";
assert.ok(process.env.PAT_D5B_LOCAL_SERVICE_KEY, "Clé de la pile D4 locale requise");
const storage = createClient(isoApi, process.env.PAT_D5B_LOCAL_SERVICE_KEY, {
  auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
}).storage.from("bank-statements");

function sql(query) {
  return execFileSync("docker.exe",args,{input:query+"\n",encoding:"utf8",timeout:12000}).trim();
}
assert.equal(sql("select max(version) from supabase_migrations.schema_migrations;"),"20261212130000");

function fixture(name, sha) {
  const prefix = scope + name + "-";
  const id = (value) => createHash("md5").update(prefix + value).digest("hex").replace(
    /^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
  const user = (value) => "set local role authenticated; set local request.jwt.claim.sub='" + id(value) + "';";
  const lookup = (statement) => "(select version_id from public.bank_statement_active_document_versions where bank_statement_id='" + id(statement) + "')";
  const link = (statement, version = lookup(statement)) => "public.link_bank_import_document('" + id("person") +
    "','" + id("account") + "',(select id from public.bank_import_manifests where financial_account_id='" +
    id("account") + "'),'" + id(statement) + "'," + version + ")";
  const paths = (person) => "protected-persons/" + id(person) + "/";
  const setup = fixtureSql.replaceAll("bank-import-d5b:",prefix).replace("'d5b-'||name", "'" + prefix + "'||name");
  const input = sha
    ? setup.replace(/select pg_temp\.d5_statement\(.+?;\r?\n/g, "").replace("repeat('a',64)", "'" + sha + "'")
      .replace(/insert into d5_keys select label,pg_temp\.d5_version\(label\)\r?\nfrom unnest\(.+?;\r?\n/g, "")
    : setup;
  if (!cleanupRun) {
    const seeded = sql(input + "\ncommit;");
    assert.match(seeded, /^ok 1 /m);
  }
  return { id,user,lookup,link,paths };
}

function session(query, label, keepOpen = false) {
  const child = spawn("docker.exe", args);
  let stdout = "", stderr = "";
  let onReady;
  const ready = new Promise((resolve) => { onReady = resolve; });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("d5b-ready")) onReady();
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: stdout.trim(), stderr }));
  });
  const commands = "\\set VERBOSITY verbose\nset application_name='" + label + "';\n" + query + "\n";
  if (keepOpen) child.stdin.write(commands);
  else child.stdin.end(commands);
  return { ready, done, finish:(command) => child.stdin.end(command+"\n") };
}

async function race(name, firstQuery, secondQuery, expectedCode = 0, expectedState) {
  const first = session("begin;\n" + firstQuery + "\nselect 'd5b-ready';", scope+name+"-first", true);
  let second;
  try {
    await Promise.race([first.ready, first.done.then((output) => {
      throw Error("Session 1 interrompue : " + output.stderr);
    }), delay(10000,undefined,{ref:false}).then(() => { throw Error("La session 1 ne tient pas de verrou."); })]);
    const secondName=scope+name+"-second";
    second=session("begin;\n"+secondQuery+"\ncommit;",secondName);
    let waited = false;
    for(let i=0;i<18;i++) {
      if(sql("select count(*) from pg_stat_activity where application_name='"+secondName+
        "' and wait_event_type='Lock';")==="1"){waited=true;break;}
      await delay(80);
    }
    assert.ok(waited,"La seconde session doit réellement attendre un verrou.");
    first.finish("commit;");
    const [a,b]=await Promise.all([first.done,second.done]);
    assert.equal(a.code,0,a.stderr);
    assert.equal(b.code,expectedCode,b.stderr);
    if(expectedState) assert.match(b.stderr,new RegExp(expectedState));
    console.log("PASS concurrence " + name);
    return b.stdout;
  } finally {
    first.finish("rollback;");
    await Promise.allSettled([first.done,second?.done]);
  }
}

function reserve(f, label, sha, end = "2025-03-31", byteCount = 100) {
  const statement = f.id("original");
  const result = sql("begin;"+f.user("owner")+" select row_to_json(r) from public.reserve_unreconciled_bank_statement_file('"+
    f.id("person")+"','"+f.id("account")+"','"+statement+"',(select updated_at from public.bank_statements where id='"+
    statement+"'),'"+f.id(label)+"','"+JSON.stringify({startDate:"2025-03-01",endDate:end,balance:10,
      fileName:label+".pdf",size:byteCount,sha256:sha})+"') r; commit;");
  return JSON.parse(result);
}

function attest(reservation, sha) {
  assert.equal(sql("select public.verify_staged_bank_statement_file('"+reservation.id+
    "',id,version,'"+sha+"') from storage.objects where bucket_id='bank-statements' and name='"+reservation.storage_path+"';"),"t");
}

function pdf(label) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Contents 4 0 R >>",
    "<< /Length " + (label.length + 2) + " >>\nstream\n%" + label + "\nendstream",
  ];
  let source = "%PDF-1.4\n";
  const offsets = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(source.length);
    source += (i+1)+" 0 obj\n"+object+"\nendobj\n";
  }
  const xref = source.length;
  source += "xref\n0 5\n0000000000 65535 f \n"+offsets.map((o)=>String(o).padStart(10,"0")+" 00000 n \n").join("")+
    "trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
  return Buffer.from(source);
}

const created = [];
function createTrackedFixture(...args) {
  const f=fixture(...args);
  created.push(f);
  return f;
}
async function eraseFixture(f) {
  for (const who of ["person","other-person"]) {
    if(sql("select count(*) from public.protected_persons where id='"+f.id(who)+"';")==="0")continue;
    const job=JSON.parse(sql("begin;"+f.user("admin")+"select public.authorize_dossier_erasure('"+
      f.id(who)+"','Fin de la qualification isolée D5B'); commit;"));
    assert.equal(sql("begin;"+f.user("admin")+"select public.seal_dossier_erasure('"+job.job+"','"+job.digest+"'); commit;"),"t");
    const lease=JSON.parse(sql("select public.claim_dossier_erasure_storage('"+job.job+"');"));
    assert.equal(lease.state,"claimed");
    const objects=JSON.parse(sql("select coalesce(json_agg(r),'[]') from public.list_dossier_erasure_storage('"+job.job+"','"+lease.token+"') r;"));
    for(const entry of objects) {
      assert.equal(entry.bucket,"bank-statements");
      assert.ok(entry.path.startsWith(f.paths(who)));
    }
    if(objects.length){
      const removed=await storage.remove(objects.map(({path})=>path));
      assert.ifError(removed.error);
    }
    assert.equal(sql("select public.finish_dossier_erasure_storage('"+job.job+"','"+lease.token+"',true);"),"t");
  }
  sql("begin; delete from public.platform_administrators where user_id='"+f.id("admin")+"'; delete from auth.users where id in ("+["owner","other","reader","admin"].map(name=>"'"+f.id(name)+"'").join(",")+"); commit;");
}

if (cleanupRun) {
  for (const name of ["same","different","removal","period","physical"]) await eraseFixture(fixture(name));
  console.log("PASS nettoyage des seules fixtures de la recette " + cleanupRun);
  process.exit(0);
}

console.log("Recette locale D5B : " + runSuffix);
try {
  const same = createTrackedFixture("same");
  const replay = await race("same-version",same.user("owner")+"select "+same.link("original")+";",
    same.user("owner")+"select "+same.link("original")+";");
  assert.equal(JSON.parse(replay).replayed,true);

  const different = createTrackedFixture("different");
  await race("different-versions",different.user("owner")+"select "+different.link("original")+";",
    different.user("owner")+"select "+different.link("duplicate")+";",3,"40001");

  const removal = createTrackedFixture("removal");
  await race("deletion",removal.user("owner")+"select "+removal.link("original")+";",
    removal.user("owner")+"select public.delete_unreconciled_bank_statement('"+removal.id("person")+"','"+
      removal.id("account")+"','"+removal.id("original")+"');",3,"55000");

  const period = createTrackedFixture("period");
  await race("period-frozen","insert into public.management_periods(id,protected_person_id,start_date,end_date,status,closed_at) values ('"+
    period.id("closed")+"','"+period.id("person")+"','2025-03-15','2025-03-21','closed',now());",
    period.user("owner")+"select "+period.link("original")+";",3,"55000");

  const original=pdf("D5B source fictive");
  const replacement=pdf("D5B nouveau fichier fictif");
  const sha=(bytes)=>createHash("sha256").update(bytes).digest("hex");
  const f=createTrackedFixture("physical",sha(original));
  async function upload(label, bytes) {
    const prepared=reserve(f,label,sha(bytes),"2025-03-31",bytes.length);
    assert.ok(prepared.storage_path.startsWith(f.paths("person")));
    const result=await storage.upload(prepared.storage_path,bytes,{contentType:"application/pdf",upsert:false});
    assert.ifError(result.error);
    attest(prepared,sha(bytes));
    return prepared;
  }
  const initial=await upload("initial",original);
  sql("begin;"+f.user("owner")+"select public.publish_unreconciled_bank_statement_file('"+initial.id+"'); commit;");
  const next=await upload("replacement",replacement);
  await race("replacement",f.user("owner")+"select "+f.link("original","'"+initial.id+"'")+";",
    f.user("owner")+"select public.publish_unreconciled_bank_statement_file('"+next.id+"');");
  assert.equal(sql("select version_id from public.bank_statement_active_document_versions where bank_statement_id='"+f.id("original")+"';"),next.id);
  assert.equal(sql("select document_version_id from public.bank_import_document_sources where bank_statement_id='"+f.id("original")+"';"),initial.id);
  assert.ok((await storage.update(initial.storage_path,replacement,{contentType:"application/pdf"})).error,"Écrasement Storage attendu en erreur");
  const refused = await storage.remove([initial.storage_path]);
  assert.ok(refused.error || refused.data.length === 0,"Retrait Storage attendu en erreur");
  const src=await storage.download(initial.storage_path);
  assert.ifError(src.error);
  assert.deepEqual(Buffer.from(await src.data.arrayBuffer()),original);
  console.log("PASS Storage physique : remplacement, écrasement et retrait refusés, octets source préservés");
  await eraseFixture(f);
  created.splice(created.indexOf(f),1);
  assert.ok((await storage.download(initial.storage_path)).error);
  assert.ok((await storage.download(next.storage_path)).error);
  console.log("PASS effacement autorisé via Storage des deux PDF de la fixture");
} finally {
  for(const f of created.reverse()) await eraseFixture(f);
}
