// Gated docs: pages and sections that only readers in an org with a docs flag on can see.
//
// Their MDX is kept outside this repository's public tree, in a `docs-gated/` directory next to
// it (DOCS_GATED_DIR overrides), so it is never published with the rest of the docs source. Before
// each build and dev server, scripts/build-search-index.mjs calls prepareGatedContent, which checks
// both trees and copies the gated MDX into .generated/gated for the `gated` collection
// (source.config.ts). A checkout without that directory builds with no gated content.
//
//   docs-gated/<path>.mdx           a gated page at /docs/<path> (frontmatter: title, flag, after)
//   docs-gated/sections/<id>.mdx    a gated section, placed in a public page with <Gated id="<id>" />
//   docs-gated/fixtures/...         the same layout for the leak check, plus public/<path>.mdx for
//                                   public pages that hold fixture sections; copied only when
//                                   DOCS_GATED_FIXTURES=1, so fixtures never ship
//
// Node built-ins and sibling .ts files only: build scripts load this file with type stripping.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { mdxFiles } from "./content-files.ts";
import { DOCS_FLAGS, isDocsFlag } from "./gated-flags.ts";

/** Where gated MDX is authored: `docs-gated/` beside the public tree (trigger.dev/). */
export const gatedSourceDir = (appDir: string) =>
  process.env.DOCS_GATED_DIR
    ? path.resolve(process.env.DOCS_GATED_DIR)
    : path.resolve(appDir, "../../../docs-gated");

/** The copies the `gated` and `gatedFixturePages` collections compile (source.config.ts). */
export const GATED_BUILD_DIR = ".generated/gated";
export const FIXTURE_PAGES_DIR = ".generated/gated-fixture-pages";

/** A gated section id: short, lowercase, with a digit. It is public, so it must not name the feature. */
const SECTION_ID = /^(?=[a-z0-9]*\d)[a-z0-9]{4,8}$/;

/**
 * Flat `key: value` frontmatter, as these docs write it, with values as YAML reads them: a quoted
 * value ends at its unescaped closing quote, and ` #` after a value starts a comment.
 */
export function frontmatter(src: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---/.exec(src);
  const data: Record<string, string> = {};
  for (const line of m?.[1]?.split("\n") ?? []) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const v = kv[2]!.trim();
    const q = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)')(?:\s+#.*)?$/.exec(v);
    data[kv[1]!] = !q
      ? v.replace(/\s+#.*$/, "")
      : q[1] !== undefined
        ? q[1].replace(/\\"/g, '"')
        : q[2]!.replace(/''/g, "'");
  }
  return data;
}

export type GatedContent = {
  /** Whether a gated content directory was found. Without one, slots render nothing. */
  present: boolean;
  /** Gated page slugs (`deployment/private-x`). */
  pages: string[];
  /** Gated section ids. */
  sections: string[];
  /** Build-stopping problems, one line each. */
  errors: string[];
};

/**
 * Copies gated MDX into the app for the build and checks it: every flag is a docs flag, every page
 * has a title, follows a sidebar page and doesn't take a public page's URL, every section id is
 * opaque. `publicPages` are the public tree's page slugs, `navPages` the ones the sidebar lists.
 */
export function prepareGatedContent(
  appDir: string,
  options: { publicPages: Iterable<string>; navPages: Iterable<string>; fixtures?: boolean }
): GatedContent {
  const buildDir = path.join(appDir, GATED_BUILD_DIR);
  const fixtureDir = path.join(appDir, FIXTURE_PAGES_DIR);
  for (const dir of [buildDir, fixtureDir]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  const content: GatedContent = { present: false, pages: [], sections: [], errors: [] };
  const src = gatedSourceDir(appDir);
  if (!existsSync(src)) return content;
  content.present = true;

  // A URL with no page redirects when it matches a public page in another case or is a public
  // folder (lib/fallback-redirect.ts). A gated page's URL must 404 for everyone else like any
  // unknown URL, so it may be neither.
  const publicPages = [...options.publicPages].map((p) => p.toLowerCase());
  const navPages = new Set(options.navPages);
  const taken = (slug: string) =>
    publicPages.some((p) => p === slug.toLowerCase() || p.startsWith(`${slug.toLowerCase()}/`));
  for (const file of mdxFiles(src)) {
    let rel = file;
    if (file.startsWith("fixtures/")) {
      if (!options.fixtures) continue;
      rel = file.slice("fixtures/".length);
      if (rel.startsWith("public/")) {
        copy(path.join(src, file), path.join(fixtureDir, rel.slice("public/".length)));
        continue;
      }
    }
    const out = path.join(buildDir, rel);
    if (existsSync(out)) {
      content.errors.push(`${file}: a fixture and a gated file share the path ${rel}`);
      continue;
    }
    copy(path.join(src, file), out);

    const fm = frontmatter(readFileSync(path.join(src, file), "utf8"));
    const where = `docs-gated/${file}`;
    if (!isDocsFlag(fm.flag))
      content.errors.push(
        `${where}: flag must be one of ${DOCS_FLAGS.join(", ")} (DOCS_FLAGS), got ${fm.flag ?? "none"}`
      );
    const slug = rel.replace(/\.mdx$/, "");
    if (slug.startsWith("sections/")) {
      const id = slug.slice("sections/".length);
      if (!SECTION_ID.test(id))
        content.errors.push(
          `${where}: a section id is 4 to 8 lowercase letters and digits with at least one digit, and never names the feature (it is public)`
        );
      content.sections.push(id);
    } else {
      if (!fm.title) content.errors.push(`${where}: a gated page needs a \`title\``);
      if (!navPages.has(fm.after ?? ""))
        content.errors.push(
          `${where}: \`after\` must be a page in the sidebar (a docs.json path such as private-networking/aws-console-setup, not a hidden page or a link out), got ${fm.after ?? "none"}`
        );
      if (taken(slug))
        content.errors.push(`${where}: /${slug} is a public page or folder (ignoring case)`);
      content.pages.push(slug);
    }
  }
  return content;
}

function copy(from: string, to: string) {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to);
}
