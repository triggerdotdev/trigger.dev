import { json } from "@remix-run/server-runtime";
import { type WaitpointRetrieveTokenResponse } from "@trigger.dev/core/v3";
import { WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { z } from "zod";
import { runOpsLegacyReplica, runOpsNewReplica, runOpsSplitReadEnabled } from "~/db.server";
import { ApiWaitpointPresenter } from "~/presenters/v3/ApiWaitpointPresenter.server";
import { createLoaderApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { withWaitpointUrlForAbility } from "~/utils/waitpointTokenUrl";

export const loader = createLoaderApiRoute(
  {
    params: z.object({
      waitpointFriendlyId: z.string(),
    }),
    findResource: async () => 1, // This is a dummy function, we don't need to find a resource
    authorization: {
      action: "read",
      resource: (_, params) => ({ type: "waitpoints", id: params.waitpointFriendlyId }),
    },
  },
  async ({ params, authentication, ability }) => {
    const presenter = new ApiWaitpointPresenter(undefined, undefined, {
      newClient: runOpsNewReplica,
      legacyReplica: runOpsLegacyReplica,
      splitEnabled: runOpsSplitReadEnabled,
    });
    const result: WaitpointRetrieveTokenResponse = await presenter.call(
      authentication.environment,
      WaitpointId.toId(params.waitpointFriendlyId)
    );
    return json(withWaitpointUrlForAbility(ability, result));
  }
);
