import assert from "node:assert/strict";
import test from "node:test";
import { uploadDocument } from "./document-upload.ts";

const options = {
  maxFileSize: 10 * 1024 * 1024,
  sizeError: "Le PDF ne doit pas dépasser 10 Mio.",
  fallbackError: "Impossible d’envoyer le document.",
};

for (const contentType of ["text/plain", "text/html"]) {
  test(`un HTTP 413 ${contentType} donne une erreur d’hébergement sans lire le corps`, async (t) => {
    const response = new Response("Request Entity Too Large", { status: 413, headers: { "content-type": contentType } });
    const parse = t.mock.method(response, "json");
    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(uploadDocument("/document", new FormData(), options), /L’hébergement a refusé/);
    assert.equal(parse.mock.callCount(), 0);
  });
}

test("conserve le message d’erreur métier JSON", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "Le dossier est archivé." }, { status: 403 }));
  await assert.rejects(uploadDocument("/document", new FormData(), options), /Le dossier est archivé/);
});

test("une réponse HTML en erreur donne le message générique en français", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<h1>Service unavailable</h1>", { status: 502 }));
  await assert.rejects(uploadDocument("/document", new FormData(), options), { message: options.fallbackError });
});

test("une réponse HTML avec statut 200 ne confirme pas un enregistrement", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<h1>Connexion</h1>"));
  await assert.rejects(uploadDocument("/document", new FormData(), options), /L’enregistrement n’a pas pu être confirmé/);
});

test("un corps JSON illisible ne propage pas le détail du parseur", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Request error", { status: 502, headers: { "content-type": "application/json" } }));
  await assert.rejects(uploadDocument("/document", new FormData(), options), { message: options.fallbackError });
});

test("après une erreur réseau, une nouvelle tentative transmet le même formulaire", async (t) => {
  const form = new FormData();
  form.set("note", "Texte saisi");
  form.set("clientRequestId", "demande-en-cours");
  form.set("file", new File(["%PDF-fictif"], "releve.pdf"));
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ message: "Document enregistré." }));
  request.mock.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(uploadDocument("/document", form, options), /connexion.*interrompue.*réessayer/);
  assert.equal(await uploadDocument("/document", form, options), "Document enregistré.");
  assert.deepEqual(request.mock.calls.map((call) => call.arguments[1].body), [form, form]);
  assert.equal(form.get("note"), "Texte saisi");
  assert.equal(form.get("clientRequestId"), "demande-en-cours");
  assert.equal(form.get("file").name, "releve.pdf");
});

test("accepte 10 Mio et refuse un octet de plus avant tout envoi", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ message: "Document enregistré." }));
  const form = new FormData();
  form.set("file", new File([new Uint8Array(options.maxFileSize + 1)], "releve.pdf"));
  await assert.rejects(uploadDocument("/document", form, options), { message: options.sizeError });
  assert.equal(request.mock.callCount(), 0);
  form.set("file", new File([new Uint8Array(options.maxFileSize)], "releve.pdf"));
  assert.equal(await uploadDocument("/document", form, options), "Document enregistré.");
  assert.equal(request.mock.callCount(), 1);
});
