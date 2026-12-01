import "server-only";
import type { MDXContent } from "mdx/types";
import type { TOCItemType } from "fumadocs-core/toc";
import { gated } from "fumadocs-mdx:collections/server";
import type { DocsFlag } from "./gated-flags";
import type { GatedNavItem } from "./gated-view";

// Gated pages and sections (lib/gated-content.ts), for /api/gated/nav and the loadGated server
// action (lib/gated-action.tsx) only. Every public surface reads `source` (lib/source.ts), which
// never holds gated content, and `server-only` fails the build if client code imports this.

type Entry = (typeof gated)[number];

const pages = new Map<string, Entry>();
const sections = new Map<string, Entry>();
for (const entry of gated) {
  const path = entry.info.path.replace(/\.mdx$/, "");
  if (path.startsWith("sections/")) sections.set(path.slice("sections/".length), entry);
  else pages.set(path, entry);
}

/** The gated pages these flags open, for the sidebar, in order then file order. */
export function gatedNav(flags: DocsFlag[]): GatedNavItem[] {
  return [...pages]
    .filter(([, e]) => flags.includes(e.flag))
    .sort(([aSlug, a], [bSlug, b]) => {
      if (a.order !== b.order) {
        return (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY);
      }
      return aSlug < bSlug ? -1 : aSlug > bSlug ? 1 : 0;
    })
    .map(([slug, e]) => ({
      url: `/${encodeURI(slug)}`,
      title: e.sidebarTitle ?? e.title ?? slug,
      after: `/${e.after}`,
      ...(e.group ? { group: e.group } : {}),
    }));
}

type Loaded = { body: MDXContent; toc: TOCItemType[] };

/** The compiled body and TOC: loaded on demand in builds, already there in dev, as loadPage in lib/source.ts. */
function load(entry: Entry): Promise<Loaded> {
  const data = entry as unknown as Loaded & { load?: () => Promise<Loaded> };
  return data.load ? data.load() : Promise.resolve(data);
}

/** A gated page or section these flags open, compiled, else null. */
export async function gatedEntry(kind: "page" | "section", id: string, flags: DocsFlag[]) {
  const e = (kind === "page" ? pages : sections).get(id);
  if (!e || !flags.includes(e.flag)) return null;
  // Only these two: the module's other exports are getters (structuredData) meant for search.
  const { body, toc } = await load(e);
  return { title: e.title ?? id, description: e.description ?? null, body, toc };
}
