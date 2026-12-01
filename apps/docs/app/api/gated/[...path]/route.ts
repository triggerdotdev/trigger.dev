import { gatedNav, gatedPage, gatedSection } from "@/lib/gated";
import { requestGrant, verifyGrant } from "@/lib/gated-grant";

// Gated docs for a reader whose grant (from the dashboard's /resources/docs/me) carries the flag:
//   GET /api/gated/nav               the gated pages the grant opens, for the sidebar
//   GET /api/gated/page/<slug...>    a gated page's title, description and HTML
//   GET /api/gated/section/<id>      a gated section's HTML
// A page or section the grant doesn't open answers like one that doesn't exist.

export const dynamic = "force-dynamic";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex",
  Vary: "Authorization",
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers });

export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const grant = verifyGrant(requestGrant(request), process.env.DOCS_GRANT_PUBLIC_KEY);
  if (!grant) return json({ error: "No valid grant" }, 401);

  const [kind, ...rest] = (await params).path;
  const body =
    kind === "nav" && rest.length === 0
      ? gatedNav(grant.flags)
      : kind === "page"
        ? await gatedPage(rest.join("/"), grant.flags)
        : kind === "section" && rest.length === 1
          ? await gatedSection(rest[0]!, grant.flags)
          : null;
  return body ? json(body) : json({ error: "Not found" }, 404);
}
