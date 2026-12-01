"use server";

import { getMDXComponents } from "@/components/mdx";
import { gatedEntry } from "./gated";
import { verifyGrant } from "./gated-grant";

// Gated pages and sections, rendered per request as React Server Components with the same MDX
// components as public pages. The browser calls this with the reader's grant (components/gated.tsx);
// interactive components hydrate from client code the public pages already load. A server action
// is a POST, so no CDN or browser caches its answer, and Next sends it with `Cache-Control: no-store`.

/**
 * A gated page (`kind: "page"`, `id` its slug) or section (`id` from `<Gated id>`) the grant opens:
 * its rendered body, plus the title, description and TOC for a page. "refused" for a grant that
 * fails verification (the caller renews it once); null for content it doesn't open, the same as
 * content that doesn't exist.
 */
export async function loadGated(grant: unknown, kind: unknown, id: unknown) {
  // Arguments come from the browser as is.
  if (typeof grant !== "string") return "refused" as const;
  const claims = verifyGrant(grant, process.env.DOCS_GRANT_PUBLIC_KEY);
  if (!claims) return "refused" as const;
  if ((kind !== "page" && kind !== "section") || typeof id !== "string") return null;
  const entry = await gatedEntry(kind, id, claims.flags);
  if (!entry) return null;
  const body = <entry.body components={getMDXComponents()} />;
  return kind === "section"
    ? { body }
    : { title: entry.title, description: entry.description, toc: entry.toc, body };
}
