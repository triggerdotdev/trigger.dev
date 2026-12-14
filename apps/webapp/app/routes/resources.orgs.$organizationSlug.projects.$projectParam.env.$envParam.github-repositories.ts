import { typedjson } from "remix-typedjson";
import { $replica } from "~/db.server";
import { env } from "~/env.server";
import { searchRepositoriesForConnectDialog } from "~/presenters/v3/gitHubRepositories.server";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { EnvironmentParamSchema } from "~/utils/pathBuilder";
import type { RepositorySearchResponse } from "~/v3/github/repositorySearch";

/**
 * Searches one GitHub App installation's stored repositories by name, for the connect dialog,
 * which lists only each installation's first page up front. The dialog requests this while the
 * user types (`useRepositorySearch`), and a refused or failed search answers with `error: true`,
 * which it shows as a failed search for that query.
 */
// obs-map-disable request-context -- the only call here that can throw is the search, which catches
// its own failure and logs it with organizationId and userId (searchRepositoriesForConnectDialog in
// gitHubRepositories.server.ts); what reaches the boundary is the builder's own auth and scope checks.
export const loader = dashboardLoader(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
  },
  async ({ request, user, ability, context }) => {
    const url = new URL(request.url);
    // Both are bounded by the search itself, which refuses a malformed installation id.
    const installationId = url.searchParams.get("installationId") ?? "";
    const query = (url.searchParams.get("q") ?? "").trim();
    const organizationId = context.organizationId;

    if (env.GITHUB_APP_ENABLED !== "1" || !organizationId) {
      return typedjson({
        installationId,
        query,
        repositories: [],
        error: true,
      } satisfies RepositorySearchResponse);
    }

    // The dialog reads the body as plain JSON: every field is a string or a boolean, which
    // typedjson writes as JSON does.
    return typedjson(
      (await searchRepositoriesForConnectDialog($replica, {
        canManageGithub: ability.can("write", { type: "github" }),
        userId: user.id,
        organizationId,
        installationId,
        query,
      })) satisfies RepositorySearchResponse
    );
  }
);
