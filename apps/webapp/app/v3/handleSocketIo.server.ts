import type { EventBusEventArgs } from "@internal/run-engine";
import { RunId } from "@trigger.dev/core/v3/isomorphic";
import type {
  WorkerClientToServerEvents,
  WorkerServerToClientEvents,
} from "@trigger.dev/core/v3/workers";
import { defaultReconnectOnError } from "@internal/redis";
import { Redis } from "ioredis";
import type { Namespace, Socket } from "socket.io";
import { Server } from "socket.io";
import { boundedIn } from "~/db.server";
import { env } from "~/env.server";
import { authenticateDevWorker } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import {
  createRouteGroupsNamespaceGate,
  parseRouteGroups,
  type RouteGroup,
} from "~/utils/routeGroups";
import { singleton } from "~/utils/singleton";
import {
  createLazySocketIoAdapter,
  withTimeout,
  type LazySocketIoAdapter,
} from "./lazySocketIoAdapter.server";
import { recordRunDebugLog } from "./eventRepository/index.server";
import { engine } from "./runEngine.server";
import { runStore } from "./runStore.server";
import { WorkerRunSubscriptions } from "./workerRunSubscriptions.server";
import { WorkerGroupTokenService } from "./services/worker/workerGroupTokenService.server";

export const socketIo = singleton("socketIo", initalizeIoServer);

function initalizeIoServer() {
  const { io, lazyAdapter } = initializeSocketIOServerInstance();

  if (lazyAdapter) {
    io.use(activateNamespaceMiddleware(lazyAdapter, "/"));
  }

  io.on("connection", (socket) => {
    logger.log(`[socket.io][${socket.id}] connection at url: ${socket.request.url}`);
  });

  const workerNamespace = createWorkerNamespace({
    io,
    lazyAdapter,
    namespace: "/worker",
    routeGroup: "worker",
    authenticate: async (request) => {
      const tokenService = new WorkerGroupTokenService();
      const authenticatedInstance = await tokenService.authenticate(request);
      // MANAGED groups are shared infrastructure, so their subscriptions are unscoped.
      if (authenticatedInstance?.type !== "MANAGED") {
        return false;
      }
      return {};
    },
  });
  const devWorkerNamespace = createWorkerNamespace({
    io,
    lazyAdapter,
    namespace: "/dev-worker",
    routeGroup: "api",
    authenticate: async (request) => {
      const result = await authenticateDevWorker(request);
      if (!result.ok || result.authentication.environment.type !== "DEVELOPMENT") {
        return false;
      }
      return {
        environmentId: result.authentication.environment.id,
        expiresAt: result.authentication.devWorkerSessionExpiresAt,
      };
    },
  });

  return {
    io,
    workerNamespace,
    devWorkerNamespace,
  };
}

function initializeSocketIOServerInstance() {
  if (env.REDIS_HOST && env.REDIS_PORT) {
    const pubClient = new Redis({
      port: env.REDIS_PORT,
      host: env.REDIS_HOST,
      username: env.REDIS_USERNAME,
      password: env.REDIS_PASSWORD,
      enableAutoPipelining: true,
      reconnectOnError: defaultReconnectOnError,
      ...(env.REDIS_TLS_DISABLED === "true" ? {} : { tls: {} }),
    });
    const subClient = pubClient.duplicate();

    const lazyAdapter = createLazySocketIoAdapter(pubClient, subClient, {
      key: "tr:socket.io:",
      publishOnSpecificResponseChannel: true,
    });

    const io = new Server({
      adapter: lazyAdapter.adapter,
    });

    return { io, lazyAdapter };
  }

  return { io: new Server(), lazyAdapter: undefined };
}

function headersFromHandshake(handshake: Socket["handshake"]) {
  const headers = new Headers();

  for (const [key, value] of Object.entries(handshake.headers)) {
    if (typeof value !== "string") continue;
    headers.append(key, value);
  }

  return headers;
}

/**
 * Bounds how long a handshake waits for the Redis subscriptions to land. The
 * Redis client's own offline queue and retry budget would otherwise hold the
 * handshake open for an unpredictable stretch during a Redis blip.
 */
const NAMESPACE_ACTIVATION_TIMEOUT_MS = 5_000;

/**
 * Opens the namespace's Redis subscriptions before the handshake completes, so
 * a socket cannot join a room while this process is still unsubscribed. A
 * failure or timeout rejects the connection rather than accepting one that
 * would silently miss notifications; the client reconnects and the run's
 * snapshot poll covers the gap. The activation itself keeps going, so a slow
 * one still benefits the next connection.
 */
function activateNamespaceMiddleware(lazyAdapter: LazySocketIoAdapter, namespace: string) {
  return async (_socket: Socket, next: (err?: Error) => void) => {
    try {
      await withTimeout(
        lazyAdapter.activate(namespace),
        NAMESPACE_ACTIVATION_TIMEOUT_MS,
        `socket.io namespace ${namespace} did not subscribe within ${NAMESPACE_ACTIVATION_TIMEOUT_MS}ms`
      );
      next();
    } catch (error) {
      logger.error("Failed to open socket.io Redis subscriptions", {
        namespace,
        error: error instanceof Error ? error.message : String(error),
      });
      next(error instanceof Error ? error : new Error("socket.io subscribe failed"));
    }
  };
}

function createWorkerNamespace({
  io,
  lazyAdapter,
  namespace,
  routeGroup,
  authenticate,
}: {
  io: Server;
  lazyAdapter: LazySocketIoAdapter | undefined;
  namespace: string;
  routeGroup: RouteGroup;
  // A returned environmentId limits run subscriptions to that environment's runs.
  authenticate: (request: Request) => Promise<{ environmentId?: string; expiresAt?: Date } | false>;
}) {
  const worker: Namespace<WorkerClientToServerEvents, WorkerServerToClientEvents> =
    io.of(namespace);

  const routeGroups = parseRouteGroups(env.ROUTE_GROUPS, env.ROUTE_GROUPS_MODE);
  if (routeGroups) {
    worker.use(createRouteGroupsNamespaceGate(routeGroups, routeGroup));
  }

  worker.use(async (socket, next) => {
    try {
      const headers = headersFromHandshake(socket.handshake);

      logger.debug("Worker authentication", {
        namespace,
        socketId: socket.id,
      });

      const request = new Request("https://example.com", {
        headers,
      });

      const authentication = await authenticate(request);

      if (!authentication) {
        throw new Error("unauthorized");
      }

      socket.data.environmentId = authentication.environmentId;
      socket.data.expiresAt = authentication.expiresAt;

      next();
    } catch (error) {
      // System handles auth failure by disconnecting the socket — not an
      // error. Most volume is V1 /dev-worker reconnect churn from outdated
      // CLIs anyway.
      logger.warn("Worker authentication failed", {
        namespace,
        error: error instanceof Error ? error.message : error,
      });

      socket.disconnect(true);
    }
  });

  if (lazyAdapter) {
    worker.use(activateNamespaceMiddleware(lazyAdapter, namespace));
  }

  worker.on("connection", async (socket) => {
    logger.debug("worker connected", { namespace, socketId: socket.id });

    if (socket.data.expiresAt) {
      const expiresInMs = Math.max(0, socket.data.expiresAt.getTime() - Date.now());
      const expiryTimer = setTimeout(() => socket.disconnect(), expiresInMs);
      socket.once("disconnect", () => clearTimeout(expiryTimer));
    }

    const rooms = new Set<string>();
    const subscriptions = new WorkerRunSubscriptions((ids) =>
      runsInSocketEnvironment(socket.data.environmentId, ids)
    );

    async function onNotification({
      time,
      run,
      snapshot,
    }: EventBusEventArgs<"workerNotification">[0]) {
      if (!env.RUN_ENGINE_DEBUG_WORKER_NOTIFICATIONS) {
        return;
      }

      logger.debug("[handleSocketIo] Received worker notification", {
        namespace,
        time,
        runId: run.id,
        snapshot,
      });

      // Record notification event
      await recordRunDebugLog(run.id, `run:notify workerNotification event`, {
        attributes: {
          properties: {
            snapshotId: snapshot.id,
            snapshotStatus: snapshot.executionStatus,
            rooms: Array.from(rooms),
          },
        },
        startTime: time,
      });
    }

    engine.eventBus.on("workerNotification", onNotification);

    const interval = setInterval(() => {
      logger.debug("Rooms for socket", {
        namespace,
        socketId: socket.id,
        rooms: Array.from(rooms),
      });
    }, 5000);

    socket.on("disconnect", (reason, description) => {
      logger.debug("worker disconnected", {
        namespace,
        socketId: socket.id,
        reason,
        description,
      });
      clearInterval(interval);

      engine.eventBus.off("workerNotification", onNotification);
    });

    socket.on("disconnecting", (reason, description) => {
      subscriptions.clear();
      logger.debug("worker disconnecting", {
        namespace,
        socketId: socket.id,
        reason,
        description,
      });
      clearInterval(interval);
    });

    socket.on("error", (error) => {
      logger.error("worker error", {
        namespace,
        socketId: socket.id,
        error: JSON.parse(JSON.stringify(error)),
      });
      clearInterval(interval);
    });

    socket.on("run:subscribe", async (payload) => {
      try {
        const allowedRunFriendlyIds = await subscriptions.subscribe(payload, (friendlyId) => {
          if (!socket.connected) return;
          const room = roomFromFriendlyRunId(friendlyId);
          socket.join(room);
          rooms.add(room);
        });
        const runFriendlyIds = allowedRunFriendlyIds;

        const settledResult = await Promise.allSettled(
          allowedRunFriendlyIds.map(async (friendlyId) => {
            const room = roomFromFriendlyRunId(friendlyId);

            logger.debug("Joining room", { namespace, room });

            await recordRunDebugLog(
              RunId.fromFriendlyId(friendlyId),
              "run:subscribe received by platform",
              {
                attributes: {
                  properties: {
                    friendlyId,
                    runFriendlyIds,
                    room,
                  },
                },
              }
            );
          })
        );

        for (const result of settledResult) {
          if (result.status === "rejected") {
            logger.error("Error joining room", {
              namespace,
              runFriendlyIds,
              error: result.reason instanceof Error ? result.reason.message : result.reason,
            });
          }
        }

        logger.debug("Rooms for socket after subscribe", {
          namespace,
          socketId: socket.id,
          rooms: Array.from(rooms),
        });
      } catch (error) {
        logger.error("Error subscribing to runs", { namespace, socketId: socket.id, error });
      }
    });

    socket.on("run:unsubscribe", async (payload) => {
      try {
        const runFriendlyIds = subscriptions
          .unsubscribe(payload)
          .filter((friendlyId) => rooms.has(roomFromFriendlyRunId(friendlyId)));

        const settledResult = await Promise.allSettled(
          runFriendlyIds.map(async (friendlyId) => {
            const room = roomFromFriendlyRunId(friendlyId);

            logger.debug("Leaving room", { namespace, room });

            socket.leave(room);
            rooms.delete(room);

            await recordRunDebugLog(
              RunId.fromFriendlyId(friendlyId),
              "run:unsubscribe received by platform",
              {
                attributes: {
                  properties: {
                    friendlyId,
                    runFriendlyIds,
                    room,
                  },
                },
              }
            );
          })
        );

        for (const result of settledResult) {
          if (result.status === "rejected") {
            logger.error("Error leaving room", {
              namespace,
              runFriendlyIds,
              error: result.reason instanceof Error ? result.reason.message : result.reason,
            });
          }
        }

        logger.debug("Rooms for socket after unsubscribe", {
          namespace,
          socketId: socket.id,
          rooms: Array.from(rooms),
        });
      } catch (error) {
        logger.error("Error unsubscribing from runs", { namespace, socketId: socket.id, error });
      }
    });
  });

  return worker;
}

export function roomFromFriendlyRunId(id: string) {
  return `room:${id}`;
}

export async function runsInSocketEnvironment(
  environmentId: string | undefined,
  runFriendlyIds: string[]
): Promise<string[]> {
  if (!environmentId || runFriendlyIds.length === 0) return runFriendlyIds;

  const runs = await runStore.findRuns({
    where: {
      friendlyId: { in: boundedIn(runFriendlyIds) },
      runtimeEnvironmentId: environmentId,
    },
    select: { friendlyId: true },
  });
  const allowed = new Set(runs.map((run) => run.friendlyId));

  if (allowed.size !== runFriendlyIds.length) {
    logger.warn("Ignoring run:subscribe for runs outside the socket's environment", {
      environmentId,
      rejected: runFriendlyIds.filter((id) => !allowed.has(id)),
    });
  }

  return runFriendlyIds.filter((id) => allowed.has(id));
}
