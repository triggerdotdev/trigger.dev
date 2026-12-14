import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const run = promisify(execFile);
const repoRoot = resolve(__dirname, "../../..");
const oxlint = join(repoRoot, "node_modules/.bin/oxlint");

// Source files laid out as they would be in the repo, so the rule's allowed-file list applies.
const fixtures: Record<string, string> = {
  "apps/webapp/app/raw.server.ts": "export const read = (org: any) => org.featureFlags;\n",
  "apps/webapp/app/rawOptional.server.ts":
    "export const read = (env: any) => env.organization?.featureFlags ?? {};\n",
  "apps/webapp/app/rawDestructured.server.ts":
    "export const read = (org: any) => { const { featureFlags } = org; return featureFlags; };\n",
  "apps/webapp/app/rawParam.server.ts":
    "export const read = ({ featureFlags }: any) => featureFlags;\n",
  "apps/webapp/app/resolved.server.ts": [
    "declare function orgFlags(org: unknown): unknown;",
    "declare function flag(args: unknown): unknown;",
    "export const a = (row: any, id: string) => orgFlags({ id, featureFlags: row?.featureFlags });",
    "export const b = (row: any, id: string) => flag({ org: { id, featureFlags: row.featureFlags } });",
    "export const c = (org: any) => { org.featureFlags = {}; };",
    "",
  ].join("\n"),
  "apps/webapp/app/v3/featureFlags.server.ts":
    "export const read = (org: any) => org.featureFlags;\n",
  "apps/webapp/app/v3/computeOnlyFlag.server.ts":
    "export const read = (org: any) => org.featureFlags;\n",
  "apps/webapp/app/hooks/useFeatureFlags.ts":
    "export const read = (org: any) => org.featureFlags;\n",
};

let dir: string;
let flagged: string[];

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "org-flags-lint-"));
  for (const [path, source] of Object.entries(fixtures)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), source);
  }
  const config = {
    jsPlugins: [join(repoRoot, "oxlint-plugins/org-flags.mjs")],
    rules: { "trigger-flags/no-raw-org-flags": "error" },
  };
  await writeFile(join(dir, ".oxlintrc.json"), JSON.stringify(config));

  const result = await run(oxlint, ["-c", join(dir, ".oxlintrc.json"), "-f", "json", "apps"], {
    cwd: dir,
  }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  const report = JSON.parse(result.stdout) as {
    diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
  };
  flagged = report.diagnostics
    .filter((d) => d.code.includes("no-raw-org-flags"))
    .map((d) => d.filename.replaceAll("\\", "/"));
}, 60_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("trigger-flags/no-raw-org-flags", () => {
  // Catches: the rule going quiet (a parse change, a broken visitor), so a new raw
  // `org.featureFlags` read ships and its org never sees flag rule values.
  test("flags a raw read of an org's stored flags", () => {
    expect(flagged).toContain("apps/webapp/app/raw.server.ts");
    expect(flagged).toContain("apps/webapp/app/rawOptional.server.ts");
  });

  // Catches: destructuring (`const { featureFlags } = org`) reading the stored value unseen.
  test("flags a destructured read", () => {
    expect(flagged).toContain("apps/webapp/app/rawDestructured.server.ts");
    expect(flagged).toContain("apps/webapp/app/rawParam.server.ts");
  });

  // Catches: the allowed-file list or the orgFlags-input exception breaking, which would
  // fail CI on the writers and on every `orgFlags({ id, featureFlags })` call site.
  test("allows the listed files, orgFlags inputs, org inputs and writes", () => {
    expect(flagged.filter((f) => !/\/raw\w*\.server\.ts$/.test(f))).toEqual([]);
  });
});
