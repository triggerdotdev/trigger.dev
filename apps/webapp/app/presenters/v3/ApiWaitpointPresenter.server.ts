import { parseWaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { isStandaloneStoreWaitpoint } from "@internal/run-engine";
import { engine } from "~/v3/runEngine.server";
import { logger, rawSessionOutput, type RuntimeEnvironmentType } from "@trigger.dev/core/v3";
import { type RunEngineVersion } from "@trigger.dev/database";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { BasePresenter } from "./basePresenter.server";
import { waitpointStatusToApiStatus } from "./WaitpointListPresenter.server";
import { generateHttpCallbackUrl, httpCallbackKey } from "~/services/httpCallback.server";
import type { PrismaClientOrTransaction, PrismaReplicaClient } from "~/db.server";
import { runStore as defaultRunStore } from "~/v3/runStore.server";

// Retained only to preserve the public constructor signature the route passes. Run-ops routing
// (NEW vs LEGACY residency, replica reads) is now handled inside the injected `runStore`, so
// these deps are no longer consulted for the read.
type ApiWaitpointPresenterReadThroughDeps = {
  newClient?: PrismaReplicaClient;
  legacyReplica?: PrismaReplicaClient;
  splitEnabled?: boolean;
  isPastRetention?: (id: string) => boolean;
};

export class ApiWaitpointPresenter extends BasePresenter {
  constructor(
    prismaClient?: PrismaClientOrTransaction,
    replicaClient?: PrismaClientOrTransaction,
    private readonly readThroughDeps?: ApiWaitpointPresenterReadThroughDeps,
    private readonly runStore = defaultRunStore,
    private readonly getStoreWaitpoint = (
      scope: Parameters<typeof engine.getStoreDateTimeWaitpoint>[0]
    ) => engine.getStoreDateTimeWaitpoint(scope),
    // Existing tokens route by id shape once the store is wired, never by the org flag.
    private readonly isStoreWired: () => boolean | Promise<boolean> = () =>
      engine.waitpointSystem.isStoreRoutingWired
  ) {
    super(prismaClient, replicaClient);
  }

  public async call(
    environment: {
      id: string;
      type: RuntimeEnvironmentType;
      project: {
        id: string;
        engine: RunEngineVersion;
      };
      apiKey: string | null;
      projectId: string;
      parentEnvironmentId?: string | null;
      organizationId?: string;
      organization?: { featureFlags: unknown };
    },
    waitpointId: string
  ) {
    return this.trace("call", async (span) => {
      // The store routes by the waitpointId's residency (id shape) and reads the owning
      // store's replica. waitpointId is pre-decoded from the friendlyId via WaitpointId.toId.
      const where = {
        id: waitpointId,
        environmentId: environment.id,
      };
      const select = {
        id: true,
        friendlyId: true,
        type: true,
        status: true,
        idempotencyKey: true,
        userProvidedIdempotencyKey: true,
        idempotencyKeyExpiresAt: true,
        inactiveIdempotencyKey: true,
        output: true,
        outputType: true,
        outputIsError: true,
        completedAfter: true,
        completedAt: true,
        createdAt: true,
        tags: true,
      } as const;

      const parsed = (await this.isStoreWired()) ? parseWaitpointId(waitpointId) : undefined;
      let waitpoint;
      if (
        parsed &&
        parsed.format !== "legacy" &&
        (parsed.type === "DATETIME" || parsed.type === "MANUAL")
      ) {
        const stored = await this.getStoreWaitpoint({
          waitpointId,
          environmentId: environment.id,
          projectId: environment.project.id,
          organizationId: environment.organizationId,
        });
        // A standalone token shows only the customer's own key, as list items do, and the Postgres
        // column default for an output type that is not set until completion.
        waitpoint =
          stored && isStandaloneStoreWaitpoint(stored)
            ? {
                ...stored,
                idempotencyKey: stored.userProvidedIdempotencyKey
                  ? stored.idempotencyKey
                  : undefined,
                outputType: stored.outputType ?? "application/json",
              }
            : stored;
      } else {
        waitpoint = await this.runStore.findWaitpoint({ where, select });

        // Read-your-writes on a public GET: a just-minted token may not be on the owning store's
        // replica yet, so a replica miss would 404 a live token. Re-read the owning primary before
        // concluding it doesn't exist (mirrors the metadata GET loader + the complete/callback paths).
        if (!waitpoint) {
          waitpoint = await this.runStore.findWaitpointOnPrimary({ where, select });
        }
      }

      if (!waitpoint) {
        logger.error(`WaitpointPresenter: Waitpoint not found`, {
          id: waitpointId,
        });
        throw new ServiceValidationError("Waitpoint not found");
      }

      let _isTimeout = false;
      if (waitpoint.outputIsError && waitpoint.output) {
        _isTimeout = true;
      }

      const { output, outputType } = rawSessionOutput(waitpoint.output, waitpoint.outputType);

      return {
        id: waitpoint.friendlyId,
        type: waitpoint.type,
        url: generateHttpCallbackUrl(
          waitpoint.id,
          await httpCallbackKey(environment, environment.apiKey),
          parsed &&
            parsed.format !== "legacy" &&
            (parsed.type === "DATETIME" || parsed.type === "MANUAL")
            ? { environmentId: environment.id }
            : undefined
        ),
        status: waitpointStatusToApiStatus(waitpoint.status, waitpoint.outputIsError),
        // A keyless run-bound store waitpoint has no key; the SDK schema rejects null.
        idempotencyKey: waitpoint.idempotencyKey ?? undefined,
        userProvidedIdempotencyKey: waitpoint.userProvidedIdempotencyKey,
        idempotencyKeyExpiresAt: waitpoint.idempotencyKeyExpiresAt ?? undefined,
        inactiveIdempotencyKey: waitpoint.inactiveIdempotencyKey ?? undefined,
        output: output ?? undefined,
        outputType,
        outputIsError: waitpoint.outputIsError,
        timeoutAt: waitpoint.completedAfter ?? undefined,
        completedAfter: waitpoint.completedAfter ?? undefined,
        completedAt: waitpoint.completedAt ?? undefined,
        createdAt: waitpoint.createdAt,
        tags: waitpoint.tags,
      };
    });
  }
}
