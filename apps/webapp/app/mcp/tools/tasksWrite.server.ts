import { TriggerTaskRequestBody } from "@trigger.dev/core/v3";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { MCP_REMOTE_TRIGGER_SOURCE } from "~/utils/triggerSource";
import { confirmationPreview, PREVIEW_LIMIT } from "../confirm/confirmation.server";
import type { McpToolDefinition } from "../registry.server";
import { defineWriteTool } from "./defineWrite.server";
import { dashboardUrl, errorResult, resolveToolEnvironment, textResult } from "./define.server";
import { ENVIRONMENT_NOT_FOUND, echo, invalidArguments } from "./format/toolErrors";
import { triggerRefusal } from "./triggerRefusal.server";
import { TriggerTaskInput } from "./schemas/write";

export type TasksWriteOptions = {
  triggerTask?: (
    taskId: string,
    environment: AuthenticatedEnvironment,
    body: TriggerTaskRequestBody,
    triggerSource: string
  ) => Promise<{ id: string } | undefined>;
  isDevConnected?: (environmentId: string) => Promise<boolean>;
};

const defaultTriggerTask: NonNullable<TasksWriteOptions["triggerTask"]> = async (
  taskId,
  environment,
  body,
  triggerSource
) => {
  const { TriggerTaskService } = await import("~/v3/services/triggerTask.server");
  const { determineRealtimeStreamsVersion } =
    await import("~/services/realtime/v1StreamsGlobal.server");

  const result = await new TriggerTaskService().call(taskId, environment, body, {
    traceContext: { external: {} },
    realtimeStreamsVersion: determineRealtimeStreamsVersion(
      undefined,
      environment.organization.streamBasinName
    ),
    triggerSource,
    triggerAction: "trigger",
  });
  return result ? { id: result.run.friendlyId } : undefined;
};

const defaultIsDevConnected = async (environmentId: string) => {
  const { devPresence } = await import("~/presenters/v3/DevPresence.server");
  return devPresence.isConnected(environmentId);
};

function parsePayload(payload: unknown) {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

export function describeConcurrency(limits: string[] | undefined) {
  if (!limits) return undefined;
  const change =
    limits.length === 0
      ? "Removes all of the task's named concurrency limits for this run"
      : `Replaces the task's named concurrency limits for this run with: ${limits.join(", ")}`;
  return `${change}. The task's inline concurrency limit still applies.`;
}

export function createTasksWriteTools(options: TasksWriteOptions = {}): McpToolDefinition[] {
  const triggerTask = options.triggerTask ?? defaultTriggerTask;
  const isDevConnected = options.isDevConnected ?? defaultIsDevConnected;

  return [
    defineWriteTool({
      name: "trigger_task",
      title: "Trigger Task",
      description:
        "Trigger a task in the project. Use the get_tasks tool to get a list of tasks and ask the user to select one if it's not clear which one to use. The run executes in the background, so only wait for it to complete (with the wait_for_run_to_complete tool) if the user asked you to.",
      shape: TriggerTaskInput.shape,
      approval: "configurable",
      auth: {
        action: "trigger",
        subject: "tasks",
        resourceId: (input: { taskId: string }) => input.taskId,
      },
      confirm: {
        preview: async (input, subject) => {
          const result = await confirmationPreview("trigger_task", true, input, subject);
          if (result.truncated) {
            return {
              refuse: `This trigger is too large to confirm in full (the limit is ${PREVIEW_LIMIT} characters, with hidden characters counted as their escapes). Send a smaller payload or metadata; nothing changed.`,
            };
          }
          const change = describeConcurrency(input.options?.concurrency);
          return change ? `${result.preview}\n${change}` : result.preview;
        },
      },
      run: async (input, ctx) => {
        const environment = await resolveToolEnvironment(ctx);
        if (!environment) return errorResult(ENVIRONMENT_NOT_FOUND);

        const canTrigger = ctx.ability?.can("trigger", {
          type: "tasks",
          id: input.taskId,
          envType: environment.type,
        });
        if (!canTrigger) {
          return errorResult(
            `Triggering requires permission to trigger the ${echo(input.taskId, "task-id")} task. Nothing was triggered.`
          );
        }

        const body = TriggerTaskRequestBody.safeParse({
          payload: parsePayload(input.payload),
          options: input.options,
        });
        if (!body.success) return errorResult(invalidArguments(body.error.issues));

        let run: { id: string } | undefined;
        try {
          run = await triggerTask(input.taskId, environment, body.data, MCP_REMOTE_TRIGGER_SOURCE);
        } catch (error) {
          const refusal = triggerRefusal(
            error,
            "trigger_task",
            input.options?.idempotencyKey !== undefined
          );
          if (refusal) return refusal;
          throw error;
        }
        if (!run) {
          return errorResult(
            `Task ${echo(input.taskId, "task-id")} was not found in this environment. Use get_current_worker to list its tasks. Nothing was triggered.`
          );
        }

        const contents = [
          `Triggered ${input.taskId}: run ${run.id} created.`,
          `View the run in the dashboard: ${dashboardUrl(`/projects/v3/${environment.project.externalRef}/runs/${run.id}`)}`,
          `The run is now executing in the background. Do not wait for it to complete unless the user asked you to. If they did, use the wait_for_run_to_complete tool. Otherwise, use the get_run_details tool to check on it when needed.`,
        ];

        if (input.environment === "dev" && !(await isDevConnected(environment.id))) {
          contents.push(
            "The dev CLI is not connected to this project, because it is not currently running. Make sure to run the dev command to execute triggered tasks."
          );
        }

        return textResult(contents.join("\n"));
      },
    }),
  ];
}

export const tasksWriteTools: McpToolDefinition[] = createTasksWriteTools();
