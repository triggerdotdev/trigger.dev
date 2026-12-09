import type { TaskRun } from "@trigger.dev/database";
import { CURRENT_API_VERSION } from "~/api/versions";
import { prisma } from "~/db.server";
import { ApiRetrieveRunPresenter } from "~/presenters/v3/ApiRetrieveRunPresenter.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { MCP_REMOTE_TRIGGER_SOURCE } from "~/utils/triggerSource";
import { runStore } from "~/v3/runStore.server";
import { fenceUntrusted } from "../gate/fence.server";
import type { McpToolDefinition } from "../registry.server";
import { dashboardUrl, errorResult, resolveToolEnvironment, textResult } from "./define.server";
import { defineWriteTool } from "./defineWrite.server";
import { formatStatus, runNotFound } from "./format/runs";
import { ENVIRONMENT_NOT_FOUND, echo } from "./format/toolErrors";
import { CommonRunsInput } from "./schemas/common";
import { ReplayRunInput } from "./schemas/write";
import { serviceRefusal } from "./triggerRefusal.server";
import { runNotFoundAnswer } from "./runElsewhere.server";
import { markRefusal } from "../gate/withMcpToolAuth.server";
import { findRunByIdWithMollifierFallback } from "~/v3/mollifier/readFallback.server";
import { confirmationPreview } from "../confirm/confirmation.server";

type CancelOutcome = "canceled" | "not_found" | "timed_out";

export type RunsWriteOptions = {
  cancelRun?: (environment: AuthenticatedEnvironment, runId: string) => Promise<CancelOutcome>;
  replayRun?: (
    taskRun: TaskRun,
    overrides: Omit<ReplayRunInput, "runId" | "projectRef" | "environment" | "branch"> & {
      environmentId?: string;
    },
    triggerSource: string
  ) => Promise<{ id: string } | null>;
};

const defaultCancelRun: NonNullable<RunsWriteOptions["cancelRun"]> = async (environment, runId) => {
  const { mutateWithFallback } = await import("~/v3/mollifier/mutateWithFallback.server");
  const { CancelTaskRunService } = await import("~/v3/services/cancelTaskRun.server");
  const { env } = await import("~/env.server");

  const outcome = await mutateWithFallback({
    runId,
    environmentId: environment.id,
    organizationId: environment.organizationId,
    bufferPatch: {
      type: "mark_cancelled",
      cancelledAt: new Date().toISOString(),
      cancelReason: "Canceled by user",
    },
    pgMutation: async (taskRun) => {
      await new CancelTaskRunService().call(taskRun);
      return true;
    },
    synthesisedResponse: () => true,
    safetyNetMs: env.TRIGGER_MOLLIFIER_MUTATE_SAFETY_NET_MS,
    pollStepMs: env.TRIGGER_MOLLIFIER_MUTATE_POLL_STEP_MS,
    maxPollStepMs: env.TRIGGER_MOLLIFIER_MUTATE_MAX_POLL_STEP_MS,
    backoffFactor: env.TRIGGER_MOLLIFIER_MUTATE_BACKOFF_FACTOR,
  });

  return outcome.kind === "not_found" || outcome.kind === "timed_out" ? outcome.kind : "canceled";
};

export const defaultReplayRun: NonNullable<RunsWriteOptions["replayRun"]> = async (
  taskRun,
  overrides,
  triggerSource
) => {
  const { ReplayTaskRunService } = await import("~/v3/services/replayTaskRun.server");

  const newRun = await new ReplayTaskRunService().call(taskRun, {
    environmentId: overrides.environmentId,
    triggerSource,
    payload: overrides.payload === undefined ? undefined : JSON.stringify(overrides.payload),
    payloadType: "application/json",
    metadata: overrides.metadata,
    tags: overrides.tags,
    queue: overrides.queue,
    concurrencyKey: overrides.concurrencyKey,
    machine: overrides.machine,
    version: overrides.version,
    region: overrides.region,
    delay: overrides.delay,
    ttl: overrides.ttl,
    idempotencyKey: overrides.idempotencyKey,
    maxAttempts: overrides.maxAttempts,
    maxDurationSeconds: overrides.maxDuration,
    prioritySeconds: overrides.priority,
  });
  return newRun ? { id: newRun.friendlyId } : null;
};

export function createRunsWriteTools(options: RunsWriteOptions = {}): McpToolDefinition[] {
  const cancelRun = options.cancelRun ?? defaultCancelRun;
  const replayRun = options.replayRun ?? defaultReplayRun;

  return [
    defineWriteTool({
      name: "cancel_run",
      title: "Cancel Run",
      description:
        "Cancel a run. The run ID is the ID of the run that was triggered. It starts with run_",
      shape: CommonRunsInput.shape,
      approval: "configurable",
      destructive: true,
      openWorld: true,
      auth: { action: "write", subject: "runs" },
      confirm: {
        preview: async (input, subject, _ability, _identity, authorizeFor) => {
          const scope = subject?.environmentId
            ? {
                runId: input.runId,
                environmentId: subject.environmentId,
                organizationId: subject.organizationId,
              }
            : null;
          const run =
            scope &&
            ((await runStore.findRun(
              { friendlyId: scope.runId, runtimeEnvironmentId: scope.environmentId },
              { select: { id: true } },
              prisma
            )) ??
              (await findRunByIdWithMollifierFallback(scope)));
          if (run) return (await confirmationPreview("cancel_run", true, input, subject)).preview;
          const answer = await runNotFoundAnswer(input, "cancel_run", subject, authorizeFor);
          return { refuse: `${answer.text} Nothing changed.`, kind: answer.kind };
        },
      },
      run: async (input, ctx) => {
        const environment = await resolveToolEnvironment(ctx);
        if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);

        const outcome = await cancelRun(environment, input.runId);
        if (outcome === "not_found") {
          const answer = await runNotFoundAnswer(
            input,
            "cancel_run",
            ctx.subject,
            ctx.authorizeFor
          );
          return markRefusal(errorResult(`${answer.text} Nothing changed.`), answer.kind);
        }
        if (outcome === "timed_out") {
          return errorResult(
            `Run ${echo(input.runId, "run-id")} is not ready to be cancelled yet. Call cancel_run again in a moment.`
          );
        }

        const found = await ApiRetrieveRunPresenter.findRun(input.runId, environment);
        const run = found
          ? await new ApiRetrieveRunPresenter(CURRENT_API_VERSION).call(found, environment)
          : undefined;

        return textResult(
          [
            `Run ${input.runId} canceled.`,
            ...(run
              ? [
                  `Status: ${formatStatus(run.status)}`,
                  `Task: ${fenceUntrusted(run.taskIdentifier, "run-task")}`,
                ]
              : []),
            `[View in dashboard](${dashboardUrl(`/projects/v3/${environment.project.externalRef}/runs/${input.runId}`)})`,
          ].join("\n")
        );
      },
    }),
    defineWriteTool({
      name: "replay_run",
      title: "Replay Run",
      description:
        "Replay a run: create a new run of the same task in the same environment, reusing the original run's payload, metadata, tags, queue, concurrency key and machine. Pass any of payload, metadata, tags, queue, concurrencyKey, machine, version, region, delay, ttl, idempotencyKey, maxAttempts, maxDuration or priority to override them for the new run. The run ID starts with run_",
      shape: ReplayRunInput.shape,
      approval: "configurable",
      destructive: true,
      openWorld: true,
      auth: { action: "write", subject: "runs" },
      run: async (input, ctx) => {
        const environment = await resolveToolEnvironment(ctx);
        if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);

        const { runId, projectRef, environment: _env, branch, ...overrides } = input;

        const taskRun = await runStore.findRun(
          { friendlyId: runId, runtimeEnvironmentId: environment.id },
          prisma
        );
        if (!taskRun) return errorResult(`${runNotFound(runId, input)} Nothing was replayed.`);

        const canTrigger = ctx.ability?.can("trigger", {
          type: "tasks",
          id: taskRun.taskIdentifier,
          envType: environment.type,
        });
        if (!canTrigger) {
          return errorResult(
            `Replaying this run needs permission to trigger the ${echo(taskRun.taskIdentifier, "task-id")} task. Nothing was replayed.`
          );
        }

        let replayed: { id: string } | null;
        try {
          replayed = await replayRun(taskRun, overrides, MCP_REMOTE_TRIGGER_SOURCE);
        } catch (error) {
          const refusal = serviceRefusal(error, {
            tool: "replay_run",
            what: "The replay",
            nothing: "Nothing was replayed.",
            didNot: "This call did not replay the run.",
          });
          if (refusal) return refusal;
          throw error;
        }
        if (!replayed) {
          return errorResult(
            `Run ${echo(runId, "run-id")} was found, but no replay was created. Nothing changed. One possible cause is the organization's plan or billing state, which the dashboard shows.`
          );
        }

        return textResult(
          [
            `Run ${runId} replayed as ${replayed.id}.`,
            `[View in dashboard](${dashboardUrl(`/projects/v3/${environment.project.externalRef}/runs/${replayed.id}`)})`,
          ].join("\n")
        );
      },
    }),
  ];
}

export const runsWriteTools: McpToolDefinition[] = createRunsWriteTools();
