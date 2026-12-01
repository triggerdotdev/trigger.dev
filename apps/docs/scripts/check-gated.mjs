#!/usr/bin/env node
// Gated docs (lib/gated-content.ts) stay out of everything a reader without the flag can fetch.
// Run against a build made with DOCS_GATED_FIXTURES=1, served at <base> with DOCS_GRANT_PUBLIC_KEY,
// and DOCS_GRANT_PRIVATE_KEY (its pair) set here to sign test grants:
// the fixtures (docs-gated/fixtures) are a gated page and a public page holding a gated section,
// with their gated text marked GATEDTEXT and two digits.
//   1. the public tree (trigger.dev/) holds no fixture text
//   2. no file the build serves (.next/static, prerendered pages and routes, public/) holds gated
//      text or a gated page's URL
//   3. no public URL does: the host page and its embed, its markdown, the llms files, the sitemap,
//      search, MCP (Ask AI reads the same index and pages), and the gated page's URL on every route
//   4. /api/gated answers 401 without a grant, nothing without the flag, the content with it
// Without docs-gated/ (the public repository) there is nothing to check. Without a fixture build
// steps 2 to 4 are skipped, unless DOCS_GATED_FIXTURES=1 says there should be one.
// Usage: node scripts/check-gated.mjs <base, e.g. http://localhost:43000/docs>
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  FIXTURE_PAGES_DIR,
  GATED_BUILD_DIR,
  frontmatter,
  gatedSourceDir,
} from "../lib/gated-content.ts";
import { DOCS_FLAGS } from "../lib/gated-flags.ts";
import { mdxFiles } from "../lib/content-files.ts";
import { signGrant } from "../lib/gated-grant.ts";
import { protectionHeaders } from "./protection-headers.mjs";

const [base] = process.argv.slice(2);
if (!base) {
  console.error("usage: node scripts/check-gated.mjs <base>");
  process.exit(2);
}
const app = path.resolve(import.meta.dirname, "..");
const src = gatedSourceDir(app);
if (!existsSync(src)) {
  console.log("check-gated: no docs-gated/ directory, nothing to check");
  process.exit(0);
}

const failures = [];
let servedCount = 0;
const MARKER = /GATEDTEXT\d{2}/g;
const read = (file) => readFileSync(file, "utf8");
const markersIn = (text) => [...new Set(text.match(MARKER) ?? [])];

// 1. The public tree: the fixture text must never be copied into it.
const fixtureDir = path.join(src, "fixtures");
const markers = existsSync(fixtureDir)
  ? markersIn(
      mdxFiles(fixtureDir)
        .map((f) => read(path.join(fixtureDir, f)))
        .join("\n")
    )
  : [];
if (markers.length === 0) failures.push(`no ${MARKER.source} markers in docs-gated/fixtures`);
const tree = path.resolve(app, "../..");
for (const file of execFileSync("git", ["ls-files", "-z"], { cwd: tree, encoding: "utf8" })
  .split("\0")
  .filter(Boolean)) {
  let text;
  try {
    text = read(path.join(tree, file));
  } catch {
    continue; // deleted in the working tree
  }
  const found = markersIn(text);
  if (found.length)
    failures.push(`trigger.dev/${file} holds gated fixture text: ${found.join(", ")}`);
}

const built = (dir) => (existsSync(path.join(app, dir)) ? mdxFiles(path.join(app, dir)) : []);
const hostPages = built(FIXTURE_PAGES_DIR).map((f) => f.replace(/\.mdx$/, ""));
if (hostPages.length === 0) {
  if (process.env.DOCS_GATED_FIXTURES === "1") failures.push("the build has no gated fixtures");
  else
    console.log("check-gated: not a fixture build (DOCS_GATED_FIXTURES=1), checked the tree only");
  finish();
}
const gatedFiles = built(GATED_BUILD_DIR).map((f) => f.replace(/\.mdx$/, ""));
const sections = gatedFiles.filter((f) => f.startsWith("sections/")).map((f) => f.slice(9));
const pages = gatedFiles.filter((f) => !f.startsWith("sections/"));
const pageUrls = pages.map((p) => `/${p}`);
// A gated URL as a whole path: `/beta` in `/beta.md` or `/beta#x`, not in `/beta-guide`.
const urlsIn = (text) =>
  pageUrls.filter((u) => new RegExp(`${RegExp.escape(u)}(?![\\w/-])`).test(text));

// 2. Every file the build serves as is.
function* files(dir) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (e.isFile()) yield path.join(e.parentPath, e.name);
}
const served = [
  ...files(path.join(app, ".next/static")),
  ...files(path.join(app, "public")),
  // Prerendered pages and route bodies; the .js beside them is server code.
  ...[...files(path.join(app, ".next/server/app"))].filter((f) => !/\.(js|map|nft\.json)$/.test(f)),
];
servedCount = served.length;
for (const file of served) {
  const text = read(file);
  const found = [...markersIn(text), ...urlsIn(text)];
  if (found.length) failures.push(`${path.relative(app, file)} holds ${found.join(", ")}`);
}

// 3. Public URLs.
const root = base.replace(/\/$/, "");
const bypass = await protectionHeaders();
async function get(p, init = {}) {
  const res = await fetch(`${root}${p}`, {
    redirect: "manual",
    ...init,
    headers: { ...bypass, ...init.headers },
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const expectClean = (where, { status, text }, slugsToo = true) => {
  const found = [...markersIn(text), ...(slugsToo ? urlsIn(text) : [])];
  if (found.length) failures.push(`${where} (${status}) holds ${found.join(", ")}`);
};

const llmsTxt = await get("/llms.txt");
const sectionFiles = [...new Set(llmsTxt.text.match(/\/llms-full\/[a-z0-9-]+\.txt/g) ?? [])];
if (sectionFiles.length === 0) failures.push("/llms.txt links no /llms-full/<section>.txt");
const publicUrls = [
  ...hostPages.flatMap((h) => [
    `/${h}`,
    `/embed/${h}`,
    `/${h}.md`,
    `/llms.mdx/${h}`,
    `/hovers/${h}`,
  ]),
  "/llms-full.txt",
  ...sectionFiles.map((f) => f.replace(/^\/docs/, "")),
  "/sitemap.xml",
  ...markers.map((m) => `/api/search?query=${m}`),
];
expectClean("/llms.txt", llmsTxt);
for (const u of publicUrls) expectClean(u, await get(u));
for (const h of hostPages) {
  const page = await get(`/${h}`);
  if (page.status !== 200) failures.push(`/${h}: ${page.status}, expected the public host page`);
  expectClean(`/${h} as markdown`, await get(`/${h}`, { headers: { accept: "text/markdown" } }));
}

// A gated page's URL answers like a URL that never existed, on every route.
for (const p of pages)
  for (const u of [`/${p}`, `/${p}.md`, `/embed/${p}`, `/og/${p}/image.png`, `/hovers/${p}`]) {
    const res = await get(u);
    if (res.status !== 404) failures.push(`${u}: ${res.status}, expected 404`);
    expectClean(u, res, false);
  }

async function mcp(name, args) {
  const res = await fetch(`${root}/mcp`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...bypass,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return { status: res.status, text: await res.text() };
}
for (const m of markers)
  expectClean(`MCP search ${m}`, await mcp("search_trigger_dev", { query: m }));
for (const p of [...hostPages, ...pages])
  expectClean(`MCP get_page /${p}`, await mcp("get_page_trigger_dev", { path: `/${p}` }), false);

// 4. The gated API itself, so the checks above can't pass on a build that has no gated content.
const privateKey = process.env.DOCS_GRANT_PRIVATE_KEY;
if (!privateKey) failures.push("DOCS_GRANT_PRIVATE_KEY is not set: the gated API can't be checked");
else {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const bearer = (flags) => ({
    headers: { authorization: `Bearer ${signGrant({ userId: "check", flags, exp }, privateKey)}` },
  });
  // Each file opens with the flag it declares; the nav with any.
  const flagOf = (f) => [frontmatter(read(path.join(app, GATED_BUILD_DIR, `${f}.mdx`))).flag];
  const content = [
    ...pages.map((p) => [`/api/gated/page/${p}`, flagOf(p)]),
    ...sections.map((s) => [`/api/gated/section/${s}`, flagOf(`sections/${s}`)]),
  ];
  for (const [u, flags] of [["/api/gated/nav", [...DOCS_FLAGS]], ...content]) {
    const anon = await get(u);
    if (anon.status !== 401) failures.push(`${u} without a grant: ${anon.status}, expected 401`);
    expectClean(`${u} without a grant`, anon);
    const none = await get(u, bearer([]));
    if (u !== "/api/gated/nav" && none.status !== 404)
      failures.push(`${u} without the flag: ${none.status}, expected 404`);
    expectClean(`${u} without the flag`, none);
    const flagged = await get(u, bearer(flags));
    if (flagged.status !== 200 || flagged.headers.get("cache-control") !== "private, no-store")
      failures.push(
        `${u} with the flag: ${flagged.status} ${flagged.headers.get("cache-control")}`
      );
  }
  const shown = await Promise.all(
    content.map(async ([u, flags]) => markersIn((await get(u, bearer(flags))).text))
  );
  const missing = markers.filter((m) => !shown.flat().includes(m));
  if (missing.length) failures.push(`the gated API never returned ${missing.join(", ")}`);
}
finish();

function finish() {
  if (failures.length) {
    console.error(`check-gated: ${failures.length} leak(s) or failure(s):`);
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
  }
  console.log(`check-gated: ok (${markers.length} markers, ${servedCount} served files scanned)`);
  process.exit(0);
}
