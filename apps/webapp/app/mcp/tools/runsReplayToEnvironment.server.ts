import { EngineServiceValidationError } from "@internal/run-engine";
import type { RuntimeEnvironmentType, TaskRun } from "@trigger.dev/database";
import type { RbacAbility } from "@trigger.dev/rbac";
import { prisma } from "~/db.server";
import { MCP_REMOTE_TRIGGER_SOURCE } from "~/utils/triggerSource";
import { findCurrentDeploymentVersion } from "~/v3/models/workerDeployment.server";
import { replayWindowPayload } from "~/v3/buffer/replayWindowPayload";
import { runStore } from "~/v3/runStore.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import {
  canonicalJson,
  defaultFingerprintKey,
  hideSensitive,
} from "../confirm/confirmation.server";
import { fenceUntrusted } from "../gate/fence.server";
import { resolveMcpSubject } from "../gate/resolveSubject.server";
import type { McpIdentity, McpSubject } from "../gate/types";
import type { McpToolDefinition } from "../registry.server";
import { dashboardUrl, textResult } from "./define.server";
import { defineWriteTool, fencedError, staleApproval } from "./defineWrite.server";
import { runNotFound } from "./format/runs";
import { escapeLayout, escapeText } from "./format/runsEditPreview";
import { defaultReplayRun, type RunsWriteOptions } from "./runsWrite.server";
import { ReplayRunToEnvironmentInput } from "./schemas/write";

type Target = {
  environmentId: string;
  environmentType: RuntimeEnvironmentType;
  paused: boolean;
};
type Refusal = { refuse: string };
type Authorized = { taskRun: TaskRun; target: Target };
type Plan = Authorized & { preview: string; version: string | undefined };

const SOURCE_ARGS = new Set([
  "runId",
  "projectRef",
  "environment",
  "branch",
  "targetEnvironment",
  "targetBranch",
  "payload",
  "version",
  "queue",
]);

const NOT_FOUND = "Environment not found";

const label = (environment: string, branch: string | undefined) =>
  branch === undefined ? environment : `${environment} branch ${escapeText(branch)}`;

const targetLabel = (input: ReplayRunToEnvironmentInput) =>
  label(input.targetEnvironment, input.targetBranch);

const shown = (value: unknown, key: string) =>
  escapeLayout(canonicalJson(hideSensitive(value, key)));

/** Who may replay this run into the target: re-run at execution, since the target can change. */
async function authorizeReplay(
  input: ReplayRunToEnvironmentInput,
  identity: McpIdentity | undefined,
  ability: RbacAbility | undefined,
  subject: McpSubject | null
): Promise<Authorized | Refusal> {
  if (!identity || !subject?.projectId || !subject.environmentId) return { refuse: NOT_FOUND };
  if (identity.kind === "uat" && identity.environmentId) {
    return {
      refuse: "This connection is limited to one environment, so it can't replay into another one.",
    };
  }

  const taskRun = await runStore.findRun(
    { friendlyId: input.runId, runtimeEnvironmentId: subject.environmentId },
    prisma
  );
  if (!taskRun) return { refuse: runNotFound(input.runId, input) };

  if (input.targetEnvironment === "preview" && input.targetBranch === undefined) {
    return { refuse: "Pass targetBranch to replay into a preview branch." };
  }
  const target = await resolveMcpSubject(
    {
      projectRef: input.projectRef,
      environment: input.targetEnvironment,
      branch: input.targetBranch,
    },
    identity
  );
  if (!target?.environmentId || !target.environmentType || target.projectId !== subject.projectId) {
    return { refuse: NOT_FOUND };
  }
  if (target.environmentId === subject.environmentId) {
    return {
      refuse: "The run is already in that environment. Use replay_run to replay it there.",
    };
  }
  // The resolver may read a lagging replica; the primary decides whether the target is archived.
  const current = await prisma.runtimeEnvironment.findFirst({
    where: { id: target.environmentId },
    select: { archivedAt: true, paused: true },
  });
  if (!current || current.archivedAt) return { refuse: NOT_FOUND };
  const envType = target.environmentType;
  const task = taskRun.taskIdentifier;
  if (!ability?.can("write", { type: "runs", envType })) {
    return {
      refuse: `Replaying this run into ${targetLabel(input)} needs permission to write runs there`,
    };
  }
  if (!ability.can("trigger", { type: "tasks", id: task, envType })) {
    return {
      refuse: `Replaying this run into ${targetLabel(input)} needs permission to trigger the ${task} task`,
    };
  }

  return {
    taskRun,
    target: {
      environmentId: target.environmentId,
      environmentType: envType,
      paused: current.paused,
    },
  };
}

/** The confirmation text, or why the replay can't run in the target. */
async function planReplay(
  input: ReplayRunToEnvironmentInput,
  identity: McpIdentity | undefined,
  ability: RbacAbility | undefined,
  subject: McpSubject | null
): Promise<Plan | Refusal> {
  const authorized = await authorizeReplay(input, identity, ability, subject);
  if ("refuse" in authorized) return authorized;

  const { taskRun, target } = authorized;
  const task = taskRun.taskIdentifier;
  const into = targetLabel(input);
  const isDev = target.environmentType === "DEVELOPMENT";
  if (isDev && input.version !== undefined) {
    return {
      refuse: "A replay into dev runs on the latest dev worker, so it can't take a version.",
    };
  }

  if (input.region !== undefined && (isDev || subject?.environmentType === "DEVELOPMENT")) {
    return { refuse: "region can't be set when replaying from or into a dev environment." };
  }
  if (input.region !== undefined && taskRun.engine === "V1") {
    return { refuse: "region can't be set when replaying a run from the old run engine (V1)." };
  }
  if (
    input.payload !== undefined &&
    !Array.isArray(input.payload) &&
    replayWindowPayload(taskRun) !== undefined
  ) {
    return {
      refuse:
        "This run is a buffered window, which replays with an array of items. Pass payload as an array of items.",
    };
  }

  const explicit = input.version === "latest" ? undefined : input.version;
  const notInCurrent = `The ${task} task isn't in the current version of ${into}. Deploy it there first, or pass version.`;
  const noDevWorker = `No dev worker has registered the ${task} task in ${into}.`;
  // Primary reads: a deploy the replica has not applied must still make an approval stale.
  const version = isDev
    ? undefined
    : (explicit ?? (await findCurrentDeploymentVersion(target.environmentId, prisma)));
  if (!isDev && version === undefined) return { refuse: notInCurrent };

  // As the engine: the newest dev worker, or the worker of that version's finished deployment.
  const worker = isDev
    ? await prisma.backgroundWorker.findFirst({
        where: { runtimeEnvironmentId: target.environmentId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, version: true },
      })
    : ((
        await prisma.workerDeployment.findFirst({
          where: { environmentId: target.environmentId, version, status: "DEPLOYED" },
          select: { worker: { select: { id: true, version: true } } },
        })
      )?.worker ?? null);
  if (!worker) {
    return { refuse: isDev ? noDevWorker : `Version ${version} isn't deployed in ${into}.` };
  }
  const registered = await prisma.backgroundWorkerTask.findFirst({
    where: { workerId: worker.id, slug: task },
    select: { queue: { select: { name: true } } },
  });
  if (!registered) {
    return {
      refuse: isDev
        ? noDevWorker
        : explicit !== undefined
          ? `Version ${explicit} of ${task} isn't deployed in ${into}.`
          : notInCurrent,
    };
  }

  // As ReplayTaskRunService: the named queue if the target has it, else the task's default.
  const queue = await prisma.taskQueue.findFirst({
    where: { runtimeEnvironmentId: target.environmentId, name: input.queue ?? taskRun.queue },
    select: { name: true, workers: { where: { id: worker.id }, select: { id: true } } },
  });
  if (!queue && input.queue !== undefined) {
    return { refuse: `Queue "${input.queue}" was not found in this environment` };
  }
  if (queue && queue.workers.length === 0) {
    return {
      refuse: `Queue "${queue.name}" isn't in version ${worker.version} of ${into}. Pass queue.`,
    };
  }

  const key = await defaultFingerprintKey();
  const overrides = Object.entries(input).filter(
    ([name, value]) => !SOURCE_ARGS.has(name) && value !== undefined
  );
  const queueName = queue?.name ?? registered.queue?.name;
  const preview = [
    `Replay run ${taskRun.friendlyId} of task ${escapeText(task)} from ${label(input.environment, input.branch)} into ${into} (environment ${target.environmentId}).`,
    ...(target.paused ? [`${into} is paused; the run will queue.`] : []),
    `Version: ${isDev ? `latest dev worker ${worker.version}` : version}`,
    `Queue: ${queueName === undefined ? "the task's default queue" : escapeText(queueName)}`,
    `Payload: ${input.payload === undefined ? "original payload" : shown(input.payload, key)}`,
    ...overrides.map(([name, value]) => `${name}: ${shown(value, key)}`),
  ].join("\n");
  return { ...authorized, preview, version };
}

const fenced = (refusal: Refusal): Refusal => ({
  refuse: fenceUntrusted(refusal.refuse, "replay-error"),
});

export function createReplayToEnvironmentTools(
  options: Pick<RunsWriteOptions, "replayRun"> = {}
): McpToolDefinition[] {
  const replayRun = options.replayRun ?? defaultReplayRun;

  return [
    defineWriteTool({
      name: "replay_run_to_environment",
      title: "Replay Run To Environment",
      description:
        "Replay a run into another environment of the same project, like the Dashboard's replay dialog: create a new run of the same task in targetEnvironment (and targetBranch for a preview branch), reusing the original run's payload, metadata, tags, queue, concurrency key and machine. Takes the same overrides as replay_run. Every call needs the user's approval. The run ID starts with run_",
      shape: ReplayRunToEnvironmentInput.shape,
      approval: "required",
      destructive: true,
      openWorld: true,
      auth: { action: "write", subject: "runs" },
      confirm: {
        precheck: async (input, ability, subject, identity) => {
          const authorized = await authorizeReplay(input, identity, ability, subject);
          return "refuse" in authorized ? fenced(authorized) : undefined;
        },
        preview: async (input, subject, ability, identity) => {
          const plan = await planReplay(input, identity, ability, subject);
          return "refuse" in plan ? fenced(plan) : plan.preview;
        },
      },
      run: async (input, ctx) => {
        const plan = await planReplay(input, ctx.identity, ctx.ability, ctx.subject);
        if ("refuse" in plan) return fencedError(plan.refuse, "replay-error");
        const stale = staleApproval(ctx, plan.preview);
        if (stale) return stale;

        const {
          runId,
          projectRef,
          environment: _env,
          branch,
          targetEnvironment,
          targetBranch,
          ...overrides
        } = input;

        let replayed: { id: string } | null;
        try {
          replayed = await replayRun(
            plan.taskRun,
            { ...overrides, version: plan.version, environmentId: plan.target.environmentId },
            MCP_REMOTE_TRIGGER_SOURCE
          );
        } catch (error) {
          if (
            error instanceof ServiceValidationError ||
            error instanceof EngineServiceValidationError
          ) {
            return fencedError(error.message, "replay-error");
          }
          throw error;
        }
        if (!replayed) return fencedError("Failed to replay run", "replay-error");

        return textResult(
          [
            `Run ${runId} replayed into ${targetLabel(input)} as ${replayed.id}.`,
            `[View in dashboard](${dashboardUrl(`/projects/v3/${projectRef}/runs/${replayed.id}`)})`,
          ].join("\n")
        );
      },
    }),
  ];
}

export const replayToEnvironmentTools: McpToolDefinition[] = createReplayToEnvironmentTools();
