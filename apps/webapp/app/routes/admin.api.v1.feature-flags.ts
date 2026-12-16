import { withAdminApi } from "~/services/adminApi.server";
import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { prisma } from "~/db.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import {
  applyGlobalGracedFlips,
  gracedFlagGraceMs,
  makeSetMultipleFlags,
  touchesGracedGroup,
  withoutDerivedKeys,
} from "~/v3/featureFlags.server";
import { validatePartialFeatureFlags } from "~/v3/featureFlags";
import { StoreFlagChangeRefusedError } from "~/v3/runOpsMigration/mintFlipGrace";

async function handleAction({ request }: ActionFunctionArgs) {
  const user = await requireAdminApiRequest(request, { capability: "PLATFORM_CONFIG" });
  const writer = { userId: user.id };

  try {
    // Parse the request body
    const body = await request.json();

    // Validate the input using the partial schema
    const validationResult = validatePartialFeatureFlags(body as Record<string, unknown>);
    if (!validationResult.success) {
      return json(
        {
          error: "Invalid feature flags data",
          details: validationResult.error.issues,
        },
        { status: 400 }
      );
    }

    // Both the strip and the branch derive from the graced-group table, so adding a group needs
    // no edit here. Naming the keys inline is how a new group ends up writing its stamp straight
    // from the request body, with no lock.
    const requestedFlags = withoutDerivedKeys(validationResult.data) as Partial<
      typeof validationResult.data
    >;

    const updatedFlags = touchesGracedGroup(requestedFlags)
      ? await applyGlobalGracedFlips(prisma, requestedFlags, gracedFlagGraceMs, writer)
      : await makeSetMultipleFlags(prisma, writer)(requestedFlags);

    return json({
      success: true,
      updatedFlags,
      message: `Updated ${updatedFlags.length} feature flag(s)`,
    });
  } catch (error) {
    if (error instanceof StoreFlagChangeRefusedError) {
      return json(error.body, { status: 409 });
    }
    return json(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      { status: 400 }
    );
  }
}

export const action = withAdminApi(handleAction);
