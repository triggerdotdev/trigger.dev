import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { $transaction, prisma, type PrismaTransactionClient } from "~/db.server";
import {
  getScheduleEnvVisibility,
  lockScheduleForRunTokenMutation,
  scheduleUniqWhereClause,
} from "~/models/schedules.server";
import { ViewSchedulePresenter } from "~/presenters/v3/ViewSchedulePresenter.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";

const ParamsSchema = z.object({
  scheduleId: z.string(),
});

export async function action({ request, params }: ActionFunctionArgs) {
  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  // Authenticate the request
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "write",
    resource: { type: "schedules", id: params.scheduleId },
    allowRunToken: true,
  });

  if (!authResult.ok) {
    return json({ error: authResult.error }, { status: authResult.status });
  }
  const authenticationResult = authResult.authentication;

  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json(
      { error: "Invalid request parameters", issues: parsedParams.error.issues },
      { status: 400 }
    );
  }

  try {
    // Env-scoped API keys can only toggle schedules that have an instance in
    // their own environment. Without this a key scoped to one environment
    // could enable/disable a schedule that only runs in another environment
    // of the same project.
    const visibility = await getScheduleEnvVisibility(
      prisma,
      authenticationResult.environment.projectId,
      parsedParams.data.scheduleId,
      authenticationResult.environment.id
    );
    if (visibility.status !== "visible") {
      return json({ error: "Schedule not found" }, { status: 404 });
    }

    const toggle = async (tx: PrismaTransactionClient) => {
      if (
        authenticationResult.credentialKind === "run_token" &&
        !(await lockScheduleForRunTokenMutation(
          tx,
          authenticationResult.environment.projectId,
          parsedParams.data.scheduleId,
          authenticationResult.environment.id
        ))
      )
        return null;

      return tx.taskSchedule.update({
        where: scheduleUniqWhereClause(
          authenticationResult.environment.projectId,
          parsedParams.data.scheduleId
        ),
        data: { active: false },
      });
    };
    const updatedSchedule =
      authenticationResult.credentialKind === "run_token"
        ? await $transaction(prisma, toggle, { isolationLevel: "ReadCommitted" })
        : await toggle(prisma);
    if (!updatedSchedule) {
      return json({ error: "Schedule not found" }, { status: 404 });
    }

    const presenter = new ViewSchedulePresenter();

    const result = await presenter.call({
      projectId: authenticationResult.environment.projectId,
      friendlyId: parsedParams.data.scheduleId,
      environmentId: authenticationResult.environment.id,
      includeRunHistory: false,
    });

    if (!result) {
      return json({ error: "Schedule not found" }, { status: 404 });
    }

    const response = presenter.toJSONResponse(result);
    if (authenticationResult.credentialKind === "run_token") {
      response.environments = response.environments.filter(
        (environment) => environment.id === authenticationResult.environment.id
      );
    }
    return json(response, { status: 200 });
  } catch (error) {
    logger.error("Failed to deactivate schedule", {
      error,
      environmentId: authenticationResult.environment.id,
    });
    return json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
