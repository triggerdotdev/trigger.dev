import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import type { ScheduleObject } from "@trigger.dev/core/v3";
import { UpdateScheduleOptions } from "@trigger.dev/core/v3";
import { z } from "zod";
import { Prisma, $transaction, prisma, type PrismaTransactionClient } from "~/db.server";
import { clientSafeErrorMessage } from "~/utils/prismaErrors";
import {
  getScheduleEnvVisibility,
  lockScheduleForRunTokenMutation,
  scheduleUniqWhereClause,
} from "~/models/schedules.server";
import { ViewSchedulePresenter } from "~/presenters/v3/ViewSchedulePresenter.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import type { UpsertSchedule } from "~/v3/schedules";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { UpsertTaskScheduleService } from "~/v3/services/upsertTaskSchedule.server";

const ParamsSchema = z.object({
  scheduleId: z.string(),
});

export async function action({ request, params }: ActionFunctionArgs) {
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

  const method = request.method.toUpperCase();

  switch (method) {
    case "DELETE": {
      const visibility = await getScheduleEnvVisibility(
        prisma,
        authenticationResult.environment.projectId,
        parsedParams.data.scheduleId,
        authenticationResult.environment.id
      );
      if (visibility.status !== "visible") {
        return json({ error: "Schedule not found" }, { status: 404 });
      }

      try {
        const remove = async (tx: PrismaTransactionClient) => {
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

          return tx.taskSchedule.delete({
            where: scheduleUniqWhereClause(
              authenticationResult.environment.projectId,
              parsedParams.data.scheduleId
            ),
          });
        };
        const deletedSchedule =
          authenticationResult.credentialKind === "run_token"
            ? await $transaction(prisma, remove, { isolationLevel: "ReadCommitted" })
            : await remove(prisma);
        if (!deletedSchedule) {
          return json({ error: "Schedule not found" }, { status: 404 });
        }

        return json(
          {
            id: deletedSchedule.friendlyId,
          },
          { status: 200 }
        );
      } catch (error) {
        // Check if it's a Prisma error
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          return json(
            {
              error: error.code === "P2025" ? "Schedule not found" : clientSafeErrorMessage(error),
            },
            { status: error.code === "P2025" ? 404 : 422 }
          );
        } else {
          logger.error("Failed to delete schedule", {
            error,
            environmentId: authenticationResult.environment.id,
          });
          return json({ error: "Something went wrong, please try again." }, { status: 500 });
        }
      }
    }
    case "PUT": {
      // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
      const rawBody = await request.json().catch(() => undefined);

      const body = UpdateScheduleOptions.safeParse(rawBody);

      if (!body.success) {
        return json({ error: "Invalid request body", issues: body.error.issues }, { status: 400 });
      }

      // Env-scoped API keys can't see or mutate a schedule whose
      // instances live in a different environment. "hidden" → refuse;
      // "missing" → fall through to the upsert's create path.
      const visibility = await getScheduleEnvVisibility(
        prisma,
        authenticationResult.environment.projectId,
        parsedParams.data.scheduleId,
        authenticationResult.environment.id
      );
      if (visibility.status === "hidden") {
        return json({ error: "Schedule not found" }, { status: 404 });
      }

      const service = new UpsertTaskScheduleService();

      try {
        const options: UpsertSchedule = {
          friendlyId: parsedParams.data.scheduleId,
          taskIdentifier: body.data.task,
          cron: body.data.cron,
          timezone: body.data.timezone,
          window: body.data.window,
          environments: [authenticationResult.environment.id],
          externalId: body.data.externalId,
        };

        const schedule = await service.call(
          authenticationResult.environment.projectId,
          options,
          authenticationResult.credentialKind === "run_token"
            ? { runTokenEnvironmentId: authenticationResult.environment.id }
            : undefined
        );

        const responseObject: ScheduleObject = {
          id: schedule.id,
          type: schedule.type,
          task: schedule.task,
          active: schedule.active,
          generator: {
            type: "CRON",
            expression: schedule.cron,
            description: schedule.cronDescription,
          },
          timezone: schedule.timezone,
          window: schedule.window,
          externalId: schedule.externalId ?? undefined,
          deduplicationKey: schedule.deduplicationKey,
          environments: schedule.environments,
          nextRun: schedule.nextRun,
          nextRunEffectiveAt: schedule.nextRunEffectiveAt,
          appliedSchedulePolicy: schedule.appliedSchedulePolicy,
        };

        return json(responseObject, { status: 200 });
      } catch (error) {
        if (error instanceof ServiceValidationError) {
          return json({ error: error.message }, { status: 422 });
        }

        logger.error("Failed to upsert schedule", {
          error,
          environmentId: authenticationResult.environment.id,
        });
        return json({ error: "Something went wrong, please try again." }, { status: 500 });
      }
    }
  }
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  // Authenticate the request
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "read",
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

  const visibility = await getScheduleEnvVisibility(
    prisma,
    authenticationResult.environment.projectId,
    parsedParams.data.scheduleId,
    authenticationResult.environment.id
  );
  if (visibility.status !== "visible") {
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
}
