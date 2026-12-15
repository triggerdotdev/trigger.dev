import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import type { ScheduleObject } from "@trigger.dev/core/v3";
import { CreateScheduleOptions } from "@trigger.dev/core/v3";
import { z } from "zod";
import { ScheduleListPresenter } from "~/presenters/v3/ScheduleListPresenter.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import type { UpsertSchedule } from "~/v3/schedules";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { UpsertTaskScheduleService } from "~/v3/services/upsertTaskSchedule.server";

const SearchParamsSchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  perPage: z.coerce
    .number()
    .int()
    .positive()
    .transform((n) => Math.min(n, 100))
    .optional(),
});

const CreateScheduleRequest = CreateScheduleOptions.extend({
  active: z.boolean().optional(),
  createOnly: z.boolean().optional(),
});

export async function action({ request }: ActionFunctionArgs) {
  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  // Authenticate the request
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "write",
    resource: { type: "schedules" },
    allowRunToken: true,
  });

  if (!authResult.ok) {
    return json({ error: authResult.error }, { status: authResult.status });
  }
  const authenticationResult = authResult.authentication;

  // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
  const rawBody = await request.json().catch(() => undefined);

  const body = CreateScheduleRequest.safeParse(rawBody);

  if (!body.success) {
    return json({ error: "Invalid request body", issues: body.error.issues }, { status: 400 });
  }

  const service = new UpsertTaskScheduleService();

  try {
    const options: UpsertSchedule = {
      taskIdentifier: body.data.task,
      cron: body.data.cron,
      environments: [authenticationResult.environment.id],
      externalId: body.data.externalId,
      deduplicationKey: body.data.deduplicationKey,
      timezone: body.data.timezone,
      window: body.data.window,
    };

    const isRunToken = authenticationResult.credentialKind === "run_token";
    const needsTransaction =
      isRunToken || body.data.createOnly === true || body.data.active === false;

    const schedule = await service.call(
      authenticationResult.environment.projectId,
      options,
      needsTransaction
        ? {
            runTokenEnvironmentId: isRunToken ? authenticationResult.environment.id : undefined,
            createOnly: body.data.createOnly,
            active: body.data.active,
          }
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
      return json({ error: error.message }, { status: error.status === 409 ? 409 : 422 });
    }

    logger.error("Failed to create schedule", {
      error,
      environmentId: authenticationResult.environment.id,
    });
    return json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}

export async function loader({ request }: LoaderFunctionArgs) {
  // Authenticate the request
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "read",
    resource: { type: "schedules" },
    allowRunToken: true,
  });

  if (!authResult.ok) {
    return json({ error: authResult.error }, { status: authResult.status });
  }
  const authenticationResult = authResult.authentication;

  const rawSearchParams = new URL(request.url).searchParams;
  const params = SearchParamsSchema.safeParse(Object.fromEntries(rawSearchParams.entries()));

  if (!params.success) {
    return json(
      { error: "Invalid request parameters", issues: params.error.issues },
      { status: 400 }
    );
  }

  const presenter = new ScheduleListPresenter();

  const result = await presenter.call({
    projectId: authenticationResult.environment.projectId,
    environmentId: authenticationResult.environment.id,
    page: params.data.page ?? 1,
    pageSize: params.data.perPage,
    tasks: undefined,
  });

  return {
    data: result.schedules.map((schedule) => ({
      id: schedule.friendlyId,
      type: schedule.type,
      task: schedule.taskIdentifier,
      generator: {
        type: "CRON",
        expression: schedule.cron,
        description: schedule.cronDescription,
      },
      timezone: schedule.timezone,
      window: schedule.window,
      deduplicationKey: schedule.userProvidedDeduplicationKey
        ? schedule.deduplicationKey
        : undefined,
      externalId: schedule.externalId,
      active: schedule.active,
      nextRun: schedule.nextRun,
      nextRunEffectiveAt: schedule.nextRunEffectiveAt,
      appliedSchedulePolicy:
        schedule.minimumWindowDurationSeconds !== null
          ? {
              minimumWindowSeconds: schedule.minimumWindowDurationSeconds,
              reason: "free_schedule" as const,
            }
          : undefined,
      environments:
        authenticationResult.credentialKind === "run_token"
          ? schedule.environments.filter(
              (environment) => environment.id === authenticationResult.environment.id
            )
          : schedule.environments,
    })),
    pagination: {
      currentPage: result.currentPage,
      totalPages: result.totalPages,
      count: result.totalCount,
    },
  };
}
