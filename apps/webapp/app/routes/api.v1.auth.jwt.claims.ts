import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { authenticateApiRequestWithFailure } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { publicTokenSubject } from "~/services/publicTokenSubject.server";

export async function action({ request }: LoaderFunctionArgs) {
  try {
    // Next authenticate the request
    const authenticationResult = await authenticateApiRequestWithFailure(request);

    if (!authenticationResult.ok) {
      // Generic for an unknown key; a quarantined key is told what it can still do.
      return json({ error: authenticationResult.error }, { status: 401 });
    }

    const claims = {
      sub: publicTokenSubject(authenticationResult.environment.id),
      pub: true,
    };

    return json(claims);
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to read auth jwt claims", { error });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
