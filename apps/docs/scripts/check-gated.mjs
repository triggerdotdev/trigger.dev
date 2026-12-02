#!/usr/bin/env node
// Gated docs (lib/gated-content.ts) stay out of everything a reader without the flag can fetch.
// Run against a build made with DOCS_GATED_FIXTURES=1, served at <base> with DOCS_GRANT_PUBLIC_KEY,
// and DOCS_GRANT_PRIVATE_KEY (its pair) set here to sign test grants:
// the fixtures (docs-gated/fixtures) are a gated page and a public page holding a gated section,
// with their gated text marked GATEDTEXT and two digits.
//   1. the public tree (trigger.dev/) holds no fixture text
//   2. no file the build serves (every client chunk in .next/static, prerendered pages, their RSC
//      payloads and routes, public/) holds gated text or a gated page's URL
//   3. no public URL does: the host page and its embed (HTML and RSC), its markdown, the llms files,
//      the sitemap, search, MCP (Ask AI reads the same index and pages), and the gated page's URL on
//      every route
//   4. /api/gated/nav and the loadGated server action refuse a missing or bad grant, give nothing
//      without the flag, and the content with it, never cacheable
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
// The RSC payload a client-side navigation fetches (Next redirects to add its `_rsc` param).
const rsc = { redirect: "follow", headers: { RSC: "1" } };
const PAGE_HOVER = /"hover":"?\d/; // a TypeHover indexing its page's /hovers list
let hostHovers = false;
for (const h of hostPages) {
  const page = await get(`/${h}`);
  if (page.status !== 200) failures.push(`/${h}: ${page.status}, expected the public host page`);
  expectClean(`/${h} as markdown`, await get(`/${h}`, { headers: { accept: "text/markdown" } }));
  for (const u of [`/${h}`, `/embed/${h}`]) {
    const res = await get(u, rsc);
    if (!res.headers.get("content-type")?.startsWith("text/x-component"))
      failures.push(`${u} as RSC: ${res.status} ${res.headers.get("content-type")}`);
    expectClean(`${u} as RSC`, res);
    hostHovers ||= PAGE_HOVER.test(res.text);
  }
}
// The host page has the gated page's SDK block, so the "no hovers in gated code" check means something.
if (hostPages.length && !hostHovers)
  failures.push("the fixture host page has no type hovers (build the SDK types: pnpm build:sdk)");

// A gated page's URL answers like a URL that never existed, on every route.
for (const p of pages)
  for (const u of [`/${p}`, `/${p}.md`, `/embed/${p}`, `/og/${p}/image.png`, `/hovers/${p}`]) {
    const res = await get(u);
    if (res.status !== 404) failures.push(`${u}: ${res.status}, expected 404`);
    expectClean(u, res, false);
    if (u === `/${p}` || u === `/embed/${p}`) expectClean(`${u} as RSC`, await get(u, rsc), false);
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
  const grant = (flags) => signGrant({ userId: "check", flags, exp }, privateKey);
  const bearer = (flags) => ({ headers: { authorization: `Bearer ${grant(flags)}` } });
  // Each file opens with the flag it declares; the nav with any.
  const flagOf = (f) => [frontmatter(read(path.join(app, GATED_BUILD_DIR, `${f}.mdx`))).flag];

  const nav = "/api/gated/nav";
  const anonNav = await get(nav);
  if (anonNav.status !== 401)
    failures.push(`${nav} without a grant: ${anonNav.status}, expected 401`);
  expectClean(`${nav} without a grant`, anonNav);
  const navOk = await get(nav, bearer([...DOCS_FLAGS]));
  if (navOk.status !== 200 || navOk.headers.get("cache-control") !== "private, no-store")
    failures.push(`${nav} with a grant: ${navOk.status} ${navOk.headers.get("cache-control")}`);

  // loadGated (lib/gated-action.tsx), called as the browser calls it: a POST to the page it is
  // on, with the action's id from the build's server reference manifest. The Origin is
  // trigger.dev's, as through the Worker, so a build without serverActions.allowedOrigins fails.
  const manifest = JSON.parse(read(path.join(app, ".next/server/server-reference-manifest.json")));
  const actionId = Object.keys(manifest.node ?? {}).find((id) =>
    JSON.stringify(manifest.node[id]).includes('"exportedName":"loadGated"')
  );
  if (!actionId) failures.push("no loadGated server action in the build's manifest");
  const action = (on, args) =>
    get(on, {
      method: "POST",
      headers: {
        "Next-Action": actionId,
        "Content-Type": "text/plain;charset=UTF-8",
        Accept: "text/x-component",
        Origin: "https://trigger.dev",
      },
      body: JSON.stringify(args),
    });
  // The action's answer is the stream's row 1: "refused", null or the rendered content.
  const answer = (text) => /^1:(.*)$/m.exec(text)?.[1];
  const content = [
    ...pages.map((p) => ({ on: `/${p}`, args: ["page", p], flags: flagOf(p) })),
    ...sections.map((s) => ({
      on: `/${hostPages[0]}`,
      args: ["section", s],
      flags: flagOf(`sections/${s}`),
    })),
  ];
  const shown = [];
  for (const { on, args, flags } of actionId ? content : []) {
    const what = `loadGated(${args.join(", ")}) on ${on}`;
    for (const [bad, g] of [
      ["no grant", null],
      ["a forged grant", `${grant(flags).split(".")[0]}.AAAA`],
    ]) {
      const res = await action(on, [g, ...args]);
      if (res.status !== 200 || answer(res.text) !== '"refused"')
        failures.push(`${what} with ${bad}: ${res.status} ${answer(res.text)}, expected "refused"`);
      expectClean(`${what} with ${bad}`, res);
    }
    const none = await action(on, [grant([]), ...args]);
    if (none.status !== 200 || answer(none.text) !== "null")
      failures.push(`${what} without the flag: ${none.status} ${answer(none.text)}, expected null`);
    expectClean(`${what} without the flag`, none);
    const flagged = await action(on, [grant(flags), ...args]);
    if (flagged.status !== 200 || !/no-store/.test(flagged.headers.get("cache-control") ?? ""))
      failures.push(
        `${what} with the flag: ${flagged.status} ${flagged.headers.get("cache-control")}`
      );
    shown.push(...markersIn(flagged.text));
    // A page's hovers come from /hovers/<page>, which a gated page doesn't have (snippets' are inline).
    if (PAGE_HOVER.test(flagged.text))
      failures.push(
        `${what} with the flag: a code block has type hovers, which /hovers can't serve`
      );
  }
  const missing = markers.filter((m) => !shown.includes(m));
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
