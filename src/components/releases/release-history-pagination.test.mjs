import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { runInThisContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as app from "../../lib/app.ts";

import {
  getReleaseHistoryPage,
  getReleaseHistoryPageHref,
  getReleaseHistoryPaginationTargets,
  parseReleaseHistoryPage,
  RELEASE_HISTORY_PAGE_SIZE,
} from "./release-history-page.ts";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const pageSource = source("../../app/historique-versions/page.tsx");
const paginationSource = source("./release-history-pagination.tsx");
const versions = (count) => Array.from({ length: count }, (_, index) => ({ version: `${count - index}.0.0` }));

test("utilise exactement dix versions par page", () => {
  assert.equal(RELEASE_HISTORY_PAGE_SIZE, 10);
  assert.deepEqual(getReleaseHistoryPage(versions(0), 1), { items: [], page: 1, pageSize: 10, totalCount: 0, totalPages: 0 });
  assert.equal(getReleaseHistoryPage(versions(9), 1).items.length, 9);
  assert.equal(getReleaseHistoryPage(versions(10), 1).items.length, 10);
  assert.equal(getReleaseHistoryPage(versions(11), 1).items.length, 10);
  assert.equal(getReleaseHistoryPage(versions(11), 2).items.length, 1);
  assert.equal(getReleaseHistoryPage(versions(25), 2).items.length, 10);
});

test("conserve l’ordre antéchronologique fourni par la source", () => {
  const releases = versions(21);
  assert.deepEqual(getReleaseHistoryPage(releases, 2).items.map((release) => release.version), releases.slice(10, 20).map((release) => release.version));
});

test("normalise les pages absentes, invalides, négatives ou nulles", () => {
  assert.equal(parseReleaseHistoryPage(undefined), 1);
  assert.equal(parseReleaseHistoryPage("abc"), 1);
  assert.equal(parseReleaseHistoryPage("-2"), 1);
  assert.equal(parseReleaseHistoryPage("0"), 1);
  assert.equal(parseReleaseHistoryPage(["3", "4"]), 3);
});

test("ramène une page trop élevée à la dernière page valide", () => {
  const result = getReleaseHistoryPage(versions(21), 99);
  assert.equal(result.page, 3);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].version, "1.0.0");
});

test("construit les cinq contrôles et leurs liens avec le paramètre page", () => {
  assert.equal(getReleaseHistoryPageHref(1), "/historique-versions?page=1");
  assert.equal(getReleaseHistoryPageHref(2), "/historique-versions?page=2");
  assert.deepEqual(getReleaseHistoryPaginationTargets(1, 3), {
    first: undefined,
    previous: undefined,
    next: "/historique-versions?page=2",
    last: "/historique-versions?page=3",
  });
  assert.deepEqual(getReleaseHistoryPaginationTargets(3, 3), {
    first: "/historique-versions?page=1",
    previous: "/historique-versions?page=2",
    next: undefined,
    last: undefined,
  });
  assert.match(paginationSource, /ChevronsLeft[\s\S]*?label="Première page"/);
  assert.match(paginationSource, /Page précédente/);
  assert.match(paginationSource, /Page suivante/);
  assert.match(paginationSource, /label="Dernière page"[\s\S]*?ChevronsRight/);
  assert.match(paginationSource, /Page \{page\} sur \{totalPages\}/);
});

test("affiche la pagination en haut et en bas sans recherche, filtre ni onglet", () => {
  assert.equal((pageSource.match(/<ReleaseHistoryPagination\b/g) ?? []).length, 2);
  assert.match(pageSource, /releases\.map/);
  assert.doesNotMatch(pageSource, /type=["']search|role=["']tablist|placeholder=.*recherch|Filtrer/i);
});

const requireModule = createRequire(import.meta.url);

function loadComponent(sourceCode, imports) {
  const { outputText } = ts.transpileModule(sourceCode, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  const resolve = (name) => Object.hasOwn(imports, name) ? imports[name] : requireModule(name);
  runInThisContext(`(function (require, exports) { ${outputText}\n })`)(resolve, exports);
  return exports;
}

test("les historiques public et privé affichent la même version courante en tête", async () => {
  const releases = loadComponent(source("../../lib/releases.ts"), { "@/lib/app": app });
  assert.equal(app.APP_VERSION, "1.1.0");
  assert.equal(releases.LATEST_RELEASE.version, app.APP_VERSION);
  assert.equal(releases.LATEST_RELEASE.date, "2026-12-26");
  assert.equal(releases.LATEST_RELEASE.title, "Inventaire initial du patrimoine");
  assert.deepEqual(releases.APP_RELEASES.slice(1, 3).map(({ version }) => version), ["1.0.0", "0.9.9"]);
  assert.match(source("../layout/private-navigation.tsx"), /v\{APP_VERSION\}/);

  const { PublicFooter } = loadComponent(source("../marketing/public-footer.tsx"), {
    "@/lib/app": app,
    "next/link": { default: (props) => createElement("a", props) },
  });
  for (const authenticated of [false, true]) {
    const { default: renderPage } = loadComponent(pageSource, {
      "next/link": { default: (props) => createElement("a", props) },
      "@/components/layout/private-shell": { PrivateShell: ({ children }) => createElement("div", { "data-shell": "private" }, children) },
      "@/components/marketing/public-header": { PublicHeader: () => createElement("header", { "data-shell": "public" }) },
      "@/components/marketing/public-footer": { PublicFooter },
      "@/components/releases/release-history-page": { getReleaseHistoryPage, parseReleaseHistoryPage },
      "@/components/releases/release-history-pagination": { ReleaseHistoryPagination: () => null },
      "@/components/ui/app-breadcrumb": { AppBreadcrumb: () => null },
      "@/lib/app": app,
      "@/lib/releases": releases,
      "@/lib/supabase/server": {
        createClient: async () => ({
          auth: { getClaims: async () => ({ data: { claims: authenticated ? { sub: "local-test" } : null }, error: null }) },
        }),
      },
    });
    const html = renderToStaticMarkup(await renderPage({ searchParams: Promise.resolve({}) }));
    assert.ok(html.includes(`data-shell="${authenticated ? "private" : "public"}"`));
    assert.match(html, /v1\.1\.0<\/span><span[^>]*>Version actuelle<\/span>/);
    assert.match(html, /<time[^>]*datetime="2026-12-26"[^>]*>26 décembre 2026<\/time>/i);
    assert.ok(html.includes(releases.LATEST_RELEASE.title));
    assert.ok(html.includes(releases.LATEST_RELEASE.summary));
    for (const change of releases.LATEST_RELEASE.changes) assert.ok(html.includes(change));
    assert.ok(html.indexOf("v1.0.0") > html.indexOf("v1.1.0"));
    assert.ok(html.indexOf("v0.9.9") > html.indexOf("v1.0.0"));
    if (!authenticated) assert.match(html, /PatriGest v1\.1\.0<\/a>/);
  }
});
