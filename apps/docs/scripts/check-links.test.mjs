import { execFile } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

// Catches: a broken link inside an imported snippet or gated docs passing the link check, and a
// public page linking to a gated page (a 404 for everyone else).
const root = mkdtempSync(path.join(tmpdir(), "check-links-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("checks the links inside snippets and gated docs", async () => {
  const app = path.join(root, "apps/docs");
  for (const dir of ["scripts", "lib"]) mkdirSync(path.join(app, dir), { recursive: true });
  cpSync(new URL("./check-links.mjs", import.meta.url), path.join(app, "scripts/check-links.mjs"));
  for (const f of [
    "content-files.ts",
    "snippets.ts",
    "slug.ts",
    "gated-content.ts",
    "gated-flags.ts",
  ])
    cpSync(new URL(`../lib/${f}`, import.meta.url), path.join(app, "lib", f));
  const docs = path.join(root, "docs");
  mkdirSync(path.join(docs, "snippets"), { recursive: true });
  writeFileSync(path.join(docs, "docs.json"), JSON.stringify({ redirects: [] }));
  writeFileSync(
    path.join(docs, "intro.mdx"),
    '---\ntitle: Intro\n---\n\nimport Help from "/snippets/help.mdx";\n\n<Help />\n\n[beta](/beta/index)\n'
  );
  const gated = path.join(root, "docs-gated");
  mkdirSync(path.join(gated, "beta"), { recursive: true });
  mkdirSync(path.join(gated, "sections"), { recursive: true });
  writeFileSync(path.join(gated, "beta/index.mdx"), "---\ntitle: Beta\n---\n\n## Setup\n");
  writeFileSync(
    path.join(gated, "sections/ab12.mdx"),
    "[a](/beta/index#setup), [b](/beta/index#nope) and [c](/intro).\n"
  );
  writeFileSync(
    path.join(docs, "snippets/help.mdx"),
    "See [intro](/intro), [missing](/missing-page) and [here](#local).\n"
  );
  const { code, stdout } = await new Promise((resolve) =>
    execFile(
      process.execPath,
      [path.join(app, "scripts/check-links.mjs")],
      { env: { ...process.env, DOCS_GATED_DIR: gated } },
      (error, stdout) => resolve({ code: error?.code ?? 0, stdout })
    )
  );
  expect(stdout).toContain("BROKEN snippets/help.mdx:1: /missing-page (no such page)");
  expect(stdout).not.toContain("/intro (");
  expect(stdout).not.toContain("#local");
  expect(stdout).toContain(
    "BROKEN docs-gated/sections/ab12.mdx:1: /beta/index#nope (no heading #nope)"
  );
  expect(stdout).not.toContain("#setup (");
  expect(stdout).toContain("BROKEN intro.mdx:9: /beta/index (no such page)");
  expect(code).toBe(1);
}, 30_000);
