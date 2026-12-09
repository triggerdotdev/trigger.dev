import type { TypedResponse } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import type { MachinePreset } from "@trigger.dev/core/v3";
import { SemanticInternalAttributes } from "@trigger.dev/core/v3";
import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import { RunId, SnapshotId } from "@trigger.dev/core/v3/isomorphic";
import type { WorkerApiRunAttemptStartResponseBody } from "@trigger.dev/core/v3/workers";
import { WorkerApiRunAttemptStartRequestBody } from "@trigger.dev/core/v3/workers";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { generateJWTTokenForEnvironment } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { resolveAttemptVariables } from "~/services/environmentEncryption/attemptVariables.server";
import { defaultMachine } from "~/services/platform.v3.server";
import {
  devWorkerAuthorization,
  canIssueDevRunToken,
  isNamedDevWorkerKey,
} from "~/services/devWorkerAuthorization.server";
import { createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import type { EnvironmentVariable } from "~/v3/environmentVariables/repository";
import { machinePresetFromName } from "~/v3/machinePresets.server";
import { meteringClaims } from "~/v3/utils/meteringClaims.server";
import { engine } from "~/v3/runEngine.server";
import { runStore } from "~/v3/runStore.server";
import { pinnedRunPolicy } from "~/v3/services/worker/runExecutionPolicy.server";
import { runTokenInjectionEnabled } from "~/services/oidc/runToken.server";
import { failAttemptForRunTokenSigning } from "~/services/secretProxy/attemptFailure.server";
import { findRootKeyInjectionDisabled } from "~/v3/services/worker/rootKeyInjectionPolicy.server";
import { mintAttemptRunToken } from "~/v3/services/worker/runTokenRefresh.server";

const { action } = createActionApiRoute(
  {
    authorization: devWorkerAuthorization,
    body: WorkerApiRunAttemptStartRequestBody,
    params: z.object({
      runFriendlyId: z.string(),
      snapshotFriendlyId: z.string(),
    }),
    method: "POST",
  },
  async ({
    authentication,
    body,
    params,
  }): Promise<TypedResponse<WorkerApiRunAttemptStartResponseBody>> => {
    const { runFriendlyId, snapshotFriendlyId } = params;

    try {
      const run = await runStore.findRun(
        {
          friendlyId: params.runFriendlyId,
          runtimeEnvironmentId: authentication.environment.id,
        },
        prisma
      );

      if (!run) {
        throw new Response("You don't have permissions for this run", { status: 401 });
      }

      const environment = authentication.environment;
      const useNamedKeyForTasks = isNamedDevWorkerKey(authentication);
      const runTokenSupported =
        canIssueDevRunToken(authentication) && body.supportsRunTokenRefresh === true;
      const requiresRunToken =
        !useNamedKeyForTasks &&
        (!!authentication.devWorkerSessionExpiresAt ||
          (runTokenSupported && body.requestDevRunToken === true) ||
          (await findRootKeyInjectionDisabled($replica, environment)));

      if (requiresRunToken && (!runTokenSupported || !body.supportsRootKeyFreeExecution)) {
        throw json(
          {
            error:
              "This environment requires run tokens. Upgrade the trigger.dev CLI to run tasks in dev.",
          },
          { status: 409, headers: { "x-should-retry": "false" } }
        );
      }

      const pinned = pinnedRunPolicy(run.annotations);
      // Resolved before the attempt exists, so an unavailable key leaves the run startable.
      // Dev runs only receive granted variables.
      const { variables } = await resolveAttemptVariables(environment, undefined, {
        grant: pinned?.policy.envVars,
      });

      const engineResult = await engine.startRunAttempt({
        runId: RunId.toId(runFriendlyId),
        snapshotId: SnapshotId.toId(snapshotFriendlyId),
        isWarmStart: body.isWarmStart,
        requiresRunToken,
      });

      const runToken =
        runTokenSupported && (requiresRunToken || runTokenInjectionEnabled())
          ? await mintAttemptRunToken(environment, engineResult.execution, pinned, requiresRunToken)
          : undefined;
      if (requiresRunToken && !runToken) {
        return failAttemptForRunTokenSigning({
          secretProxy: false,
          engine,
          run: engineResult.run,
          snapshotId: engineResult.snapshot.id,
          environmentId: environment.id,
        });
      }
      const attemptVariables =
        requiresRunToken || useNamedKeyForTasks
          ? variables.filter(
              ({ key }) => key !== "TRIGGER_SECRET_KEY" && key !== "TRIGGER_ACCESS_TOKEN"
            )
          : variables;
      if (runToken) attemptVariables.push({ key: "TRIGGER_RUN_TOKEN", value: runToken });

      const defaultMachinePreset = machinePresetFromName(defaultMachine);

      const envVars = await getEnvVars(
        attemptVariables,
        environment,
        engineResult.run.id,
        engineResult.execution.machine ?? defaultMachinePreset,
        meteringClaims({
          environmentType: environment.type,
          region: run.region,
          workerQueue: run.workerQueue,
        }),
        engineResult.run.taskEventStore
      );

      return json({
        ...engineResult,
        envVars,
        ...(requiresRunToken ? { requiresRunToken } : {}),
      });
    } catch (error) {
      logger.error("Failed to record dev log", {
        environmentId: authentication.environment.id,
        error,
      });
      throw error;
    }
  }
);

async function getEnvVars(
  variables: EnvironmentVariable[],
  environment: AuthenticatedEnvironment,
  runId: string,
  machinePreset: MachinePreset,
  metering: Record<string, string>,
  taskEventStore?: string
): Promise<Record<string, string>> {
  const jwt = await generateJWTTokenForEnvironment(environment, {
    ...metering,
    run_id: runId,
    machine_preset: machinePreset.name,
  });

  variables.push(
    ...[
      { key: "TRIGGER_JWT", value: jwt },
      { key: "TRIGGER_RUN_ID", value: runId },
      { key: "TRIGGER_MACHINE_PRESET", value: machinePreset.name },
    ]
  );

  if (taskEventStore) {
    const resourceAttributes = JSON.stringify({
      [SemanticInternalAttributes.TASK_EVENT_STORE]: taskEventStore,
    });

    variables.push(
      ...[
        { key: "OTEL_RESOURCE_ATTRIBUTES", value: resourceAttributes },
        { key: "TRIGGER_OTEL_RESOURCE_ATTRIBUTES", value: resourceAttributes },
      ]
    );
  }

  return variables.reduce((acc: Record<string, string>, curr) => {
    acc[curr.key] = curr.value;
    return acc;
  }, {});
}

export { action };
