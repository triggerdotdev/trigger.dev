import { gatedNav } from "@/lib/gated";
import { requestGrant, verifyGrant } from "@/lib/gated-grant";

// The gated pages a reader's grant (from the dashboard's /resources/docs/me) opens, for the sidebar:
//   GET /api/gated/nav    [{ url, title, after }]
// Page and section bodies come from the loadGated server action (lib/gated-action.tsx).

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

  const path = (await params).path;
  return path.length === 1 && path[0] === "nav"
    ? json(gatedNav(grant.flags))
    : json({ error: "Not found" }, 404);
}
