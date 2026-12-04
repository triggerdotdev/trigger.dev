import { json } from "@remix-run/server-runtime";
import { isUserActorToken } from "@trigger.dev/rbac";
import { z } from "zod";
import { locateRunForUser } from "~/mcp/tools/runEnvironment.server";
import { logger } from "~/services/logger.server";
import {
  boundaryErrorLogValue,
  createLoaderPATApiRoute,
} from "~/services/routeBuilders/apiBuilder.server";
import { unroutableIdResponse } from "~/services/routeBuilders/unroutableId.server";
import { sanitizeHttpUrl } from "~/utils/sanitizeHttpUrl";

const notFound = () => json({ error: "Run not found" }, { status: 404 });

export const loader = createLoaderPATApiRoute(
  { params: z.object({ runId: z.string() }) },
  async ({ request, params, authentication }) => {
    const bearer = request.headers
      .get("Authorization")
      ?.replace(/^Bearer /, "")
      .trim();
    if (bearer && isUserActorToken(bearer)) return notFound();

    try {
      const located = await locateRunForUser(params.runId, authentication.userId, request);
      return located ? json(located) : notFound();
    } catch (error) {
      if (error instanceof Response) return notFound();
      if (unroutableIdResponse(error)) {
        logger.error("Unroutable id", {
          error: boundaryErrorLogValue(error),
          url: sanitizeHttpUrl(request.url),
        });
        return notFound();
      }
      logger.error("Failed to look up the project of a run", { error });
      return json({ error: "Internal Server Error" }, { status: 500 });
    }
  }
);
