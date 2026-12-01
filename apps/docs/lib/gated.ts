import { gated } from "fumadocs-mdx:collections/server";
import type { DocsFlag } from "./gated-flags";
import type { GatedNavItem } from "./gated-view";

// Gated pages and sections (lib/gated-content.ts), for /api/gated only. Nothing else imports this
// module: every public surface reads `source` (lib/source.ts), which never holds gated content.

type Entry = (typeof gated)[number];

const pages = new Map<string, Entry>();
const sections = new Map<string, Entry>();
for (const entry of gated) {
  const path = entry.info.path.replace(/\.mdx$/, "");
  if (path.startsWith("sections/")) sections.set(path.slice("sections/".length), entry);
  else pages.set(path, entry);
}

/** The gated pages these flags open, for the sidebar, in file order. */
export function gatedNav(flags: DocsFlag[]): GatedNavItem[] {
  return [...pages]
    .filter(([, e]) => flags.includes(e.flag))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([slug, e]) => ({ url: `/${slug}`, title: e.title ?? slug, after: `/${e.after}` }));
}

/** The body HTML rehypeGated compiled (lib/rehype-gated.ts). */
async function html(entry: Entry): Promise<string> {
  // Loaded on demand in builds, already there in dev, as loadPage in lib/source.ts.
  type Loaded = { _exports: { html?: string } };
  const data = entry as unknown as Loaded & { load?: () => Promise<Loaded> };
  const loaded = data.load ? await data.load() : data;
  return String(loaded._exports.html ?? "");
}

/** A gated page these flags open, else null. */
export async function gatedPage(slug: string, flags: DocsFlag[]) {
  const e = pages.get(slug);
  if (!e || !flags.includes(e.flag)) return null;
  return { title: e.title ?? slug, description: e.description ?? null, html: await html(e) };
}

/** A gated section these flags open, else null. */
export async function gatedSection(id: string, flags: DocsFlag[]) {
  const e = sections.get(id);
  if (!e || !flags.includes(e.flag)) return null;
  return { html: await html(e) };
}
