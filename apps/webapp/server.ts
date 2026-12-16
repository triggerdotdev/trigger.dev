import "./sentry.server";

import { createRequestHandler } from "@remix-run/express";
import compression from "compression";
import type { Server as EngineServer } from "engine.io";
import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import morgan from "morgan";
import { nanoid } from "nanoid";
import path from "path";
import { setSourceMapsSupport } from "node:module";
import { pathToFileURL } from "node:url";
import type { Server as IoServer } from "socket.io";
import type { ShutdownManager } from "@trigger.dev/core/v3/serverOnly";
import type { RateLimitMiddleware } from "~/services/apiRateLimit.server";
import {
  type HttpLocalStorage,
  type RunWithHttpContextFunction,
} from "~/services/httpAsyncStorage.server";
import { createHostHeaderGuard } from "./app/utils/hostHeader";
import { getRouterPath, pathHasPrefix, sanitizeHttpUrl } from "./app/utils/sanitizeHttpUrl";
import { blockOtlpIngestRoutes, otlpIngestRoutesDisabled } from "./app/utils/otlpIngestRoutes";
import {
  createRouteGroupsMiddleware,
  createRouteGroupsSocketGate,
  parseRouteGroups,
  servesRouteGroup,
} from "./app/utils/routeGroups";
import cluster from "node:cluster";
import os from "node:os";

const ENABLE_CLUSTER = process.env.ENABLE_CLUSTER === "1";
const cpuCount = os.availableParallelism();
const WORKERS =
  Number.parseInt(process.env.WEB_CONCURRENCY || process.env.CLUSTER_WORKERS || "", 10) || cpuCount;
// Must be greater than the upstream load balancer's idle timeout to avoid the
// LB pipelining a request onto a connection Node has already closed (→ 502).
const HTTP_KEEPALIVE_TIMEOUT_MS =
  Number.parseInt(process.env.HTTP_KEEPALIVE_TIMEOUT_MS || "", 10) || 65 * 1000;
const HEALTHCHECK_PORT = parseHealthcheckPort(process.env.HEALTHCHECK_PORT);

function parseHealthcheckPort(value: string | undefined) {
  if (!value) return undefined;

  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid HEALTHCHECK_PORT: ${value}`);
  }
  return port;
}

function createHealthApp(healthcheckHandler: RequestHandler) {
  const app = express();
  app.disable("x-powered-by");
  app.use(createHostHeaderGuard());
  app.get("/healthcheck", healthcheckHandler);
  app.use((_req, res) => {
    res.status(404).send("Not Found");
  });
  return app;
}

function forkWorkers() {
  for (let i = 0; i < WORKERS; i++) {
    cluster.fork();
  }
}

function installPrimarySignalHandlers() {
  let didHandleSigterm = false;
  let didHandleSigint = false;
  let didGracefulExit = false;

  const forward = (signal: NodeJS.Signals) => {
    for (const id in cluster.workers) {
      if (!Object.hasOwn(cluster.workers, id)) continue;
      const w = cluster.workers[id];
      if (w?.process?.pid) {
        try {
          process.kill(w.process.pid, signal);
        } catch {}
      }
    }
  };

  const gracefulExit = () => {
    if (didGracefulExit) return;
    didGracefulExit = true;

    const timeoutMs = Number(process.env.GRACEFUL_SHUTDOWN_TIMEOUT || 30_000);
    // wait for workers to exit, then exit the primary too
    const maybeExit = () => {
      const alive = Object.values(cluster.workers || {}).some((w) => w && !w.isDead());
      if (!alive) process.exit(0);
    };
    setInterval(maybeExit, 1000);
    setTimeout(() => process.exit(0), timeoutMs);
  };

  process.on("SIGTERM", () => {
    if (didHandleSigterm) return;
    didHandleSigterm = true;
    forward("SIGTERM");
    gracefulExit();
  });
  process.on("SIGINT", () => {
    if (didHandleSigint) return;
    didHandleSigint = true;
    forward("SIGINT");
    gracefulExit();
  });
}

// Bundled to CJS (esbuild rewrites import() to require); vite and the Remix
// server bundle are ESM, so load them via a real dynamic import.
const dynamicImport = new Function("specifier", "return import(specifier)") as (
  specifier: string
) => Promise<any>;

if (ENABLE_CLUSTER && cluster.isPrimary) {
  process.title = `node webapp-server primary`;
  console.log(`[cluster] Primary ${process.pid} is starting with ${WORKERS} workers`);
  forkWorkers();

  cluster.on("exit", (worker, code, signal) => {
    const intentional =
      // If we sent "shutdown", the worker will exit with code 0 after closing.
      code === 0 || worker.exitedAfterDisconnect;
    console.log(
      `[cluster] worker ${worker.process.pid} exited (code=${code}, signal=${signal}, intentional=${intentional})`
    );
    // If it wasn't during a shutdown, replace the worker.
    if (!intentional) cluster.fork();
  });

  installPrimarySignalHandlers();
} else {
  startServer().catch((error) => {
    console.error("Failed to start server:", error);
    process.exit(1);
  });
}

async function startServer() {
  const app = express();

  // First, so no path-matched middleware ever sees a path different from the one Remix routes.
  app.use(createHostHeaderGuard());

  if (process.env.DISABLE_COMPRESSION !== "1") {
    app.use(compression());
  }

  // http://expressjs.com/en/advanced/best-practice-security.html#at-a-minimum-disable-x-powered-by-header
  app.disable("x-powered-by");

  const MODE = process.env.NODE_ENV;

  if (MODE === "development") {
    setSourceMapsSupport(true, { nodeModules: false, generatedCode: true });
  }

  // In development, Vite serves assets (and handles HMR) via middleware.
  // Only NODE_ENV=development boots Vite — scripts that run the built server
  // without NODE_ENV (start:local, dev:worker) must serve the build.
  const viteDevServer =
    MODE === "development"
      ? await dynamicImport("vite").then((vite) =>
          vite.createServer({ server: { middlewareMode: true } })
        )
      : undefined;

  if (viteDevServer) {
    Reflect.deleteProperty(Error, "prepareStackTrace");
  }

  // The buffer ingest service serves only its internal endpoint and the health check; a buffer
  // consumer only the health check.
  const isBufferService =
    process.env.BUFFERED_TASKS_ROLE === "ingest" || process.env.BUFFERED_TASKS_ROLE === "consumer";
  if (isBufferService) {
    const allowed =
      process.env.BUFFERED_TASKS_ROLE === "ingest"
        ? ["/internal/buffer/items", "/healthcheck"]
        : ["/healthcheck"];
    app.use((req, res, next) => {
      if (allowed.includes(req.path)) return next();
      res.status(404).send("Not Found");
    });
  }

  const routeGroups = parseRouteGroups(process.env.ROUTE_GROUPS, process.env.ROUTE_GROUPS_MODE);
  if (routeGroups) {
    app.use(createRouteGroupsMiddleware(routeGroups));
  }

  if (viteDevServer) {
    app.use(viteDevServer.middlewares);
  } else if (servesRouteGroup(routeGroups, "assets")) {
    // A service that refuses the assets group mounts no static files at all: express.static
    // decodes the path after the route group check, so an encoded separator inside an allowed
    // group (`/api/..%2fassets/x.js`) could otherwise reach a build file.
    app.use("/assets", (req, res, next) => {
      if (isSourceMapPath(req.path)) {
        res.status(404).end();
        return;
      }
      next();
    });
    // Vite fingerprints its assets so we can cache forever.
    app.use("/assets", express.static("build/client/assets", { immutable: true, maxAge: "1y" }));
    // Stale clients can request an old hashed asset; hard-404 instead of falling
    // through to Remix and answering a .js request with HTML.
    app.use("/assets", (_req, res) => {
      res.status(404).end();
    });
    // Everything else (like favicon.ico) is cached for an hour. You may want to be
    // more aggressive with this caching.
    const serveClientFiles = express.static("build/client", { maxAge: "1h" });
    app.use((req, res, next) =>
      isSourceMapPath(req.path) ? next() : serveClientFiles(req, res, next)
    );
  }

  // On high-volume machine-ingest services (e.g. otel) the per-request access
  // log dominates log volume. HTTP_ACCESS_LOG_DISABLED suppresses successful
  // (2xx) access logs; non-2xx responses are always logged so errors stay visible.
  const suppressSuccessfulAccessLogs = process.env.HTTP_ACCESS_LOG_DISABLED === "1";
  morgan.token("url-redacted", (req: any) => sanitizeHttpUrl(req.originalUrl ?? req.url ?? ""));
  app.use(
    morgan(":method :url-redacted :status :res[content-length] - :response-time ms", {
      skip: (_req, res) =>
        suppressSuccessfulAccessLogs && res.statusCode >= 200 && res.statusCode < 300,
    })
  );

  process.title = ENABLE_CLUSTER
    ? `node webapp-worker-${cluster.isWorker ? cluster.worker?.id : "solo"}`
    : "node webapp-server";

  const loadBuild = async () => {
    const build = viteDevServer
      ? await viteDevServer.ssrLoadModule("virtual:remix/server-build")
      : await dynamicImport(
          pathToFileURL(path.join(process.cwd(), "build", "server", "index.mjs")).href
        );
    build.entry.module.configureSdkDefaultAttribution(build.routes);
    return build;
  };

  // Boots the entry.server singletons (socket.io, rate limiters).
  const build = await loadBuild();

  const port = process.env.REMIX_APP_PORT || process.env.PORT || 3000;

  if (process.env.HTTP_SERVER_DISABLED !== "true") {
    // Back-compat shim: a previously-deployed client build polls this endpoint after a
    // /build asset 404 and reloads once it reports a newer build id, letting those older
    // tabs recover in a single reload. Temporary — safe to remove once older clients have
    // churned out. Deliberately does NOT set an X-Build-Id response header.
    app.get("/build-version", (_req, res) => {
      res.set("Cache-Control", "no-store");
      res.json({ version: build.assets.version });
    });

    const socketIo: { io: IoServer } | undefined = build.entry.module.socketIo;
    const apiRateLimiter: RateLimitMiddleware = build.entry.module.apiRateLimiter;
    const deploymentRateLimiter: RateLimitMiddleware = build.entry.module.deploymentRateLimiter;
    const engineRateLimiter: RateLimitMiddleware = build.entry.module.engineRateLimiter;
    const aiGatewayRateLimiter: RateLimitMiddleware = build.entry.module.aiGatewayRateLimiter;
    const otlpRateLimiter: RequestHandler = build.entry.module.otlpRateLimiter;
    const runWithHttpContext: RunWithHttpContextFunction = build.entry.module.runWithHttpContext;
    const tenantContextMiddleware: RequestHandler = build.entry.module.tenantContextMiddleware;
    const ingressBodyCap: RequestHandler = build.entry.module.createIngressBodyCapMiddleware(
      build.routes
    );
    const ignoreRefusedBodyErrors: ErrorRequestHandler = build.entry.module.ignoreRefusedBodyErrors;
    const flushAuditLogs: () => Promise<void> = build.entry.module.flushAuditLogs;
    const shutdownManager: ShutdownManager = build.entry.module.shutdownManager;
    const bufferRefusalMiddleware: RequestHandler = build.entry.module.bufferRefusalMiddleware;
    const mcpRouter: RequestHandler | undefined = build.entry.module.mcpRouter;
    const mcpProtectedResource: RequestHandler | undefined =
      build.entry.module.mcpProtectedResource;

    app.use((req, res, next) => {
      // helpful headers:
      res.set("Strict-Transport-Security", `max-age=${60 * 60 * 24 * 365 * 100}`);

      // Add X-Robots-Tag header for test-cloud.trigger.dev
      if (req.hostname !== "cloud.trigger.dev") {
        res.set("X-Robots-Tag", "noindex, nofollow");
      }

      // /clean-urls/ -> /clean-urls. Skip /ph: PostHog ingest endpoints end in
      // a slash, and a 301 would drop sendBeacon POSTs.
      if (req.path.endsWith("/") && req.path.length > 1 && !req.path.startsWith("/ph/")) {
        const query = req.url.slice(req.path.length);
        const safepath = req.path.slice(0, -1).replace(/\/+/g, "/");
        res.redirect(301, safepath + query);
        return;
      }
      next();
    });

    app.use((req, res, next) => {
      // Generate a unique request ID for each request
      const requestId = nanoid();
      const abortController = new AbortController();
      res.on("close", () => abortController.abort());

      const context: HttpLocalStorage = {
        requestId,
        path: sanitizeHttpUrl(req.url),
        host: req.hostname,
        method: req.method,
        abortController,
        closeConnection: () => res.destroy(),
      };
      const status = res.status.bind(res);
      // Remix answers a refused cross-site action 500; `handleError` marks it so it goes out as 403.
      res.status = (code) => status(code === 500 && context.crossSiteActionRefused ? 403 : code);

      runWithHttpContext(context, next);
    });

    if (process.env.DASHBOARD_AND_API_DISABLED !== "true") {
      if (process.env.ALLOW_ONLY_REALTIME_API === "true") {
        app.use((req, res, next) => {
          const pathname = getRouterPath(req);
          if (pathname !== "/healthcheck" && (!pathname || !pathHasPrefix(pathname, "/realtime"))) {
            res.status(404).send("Not Found");
            return;
          }

          next();
        });
      }

      if (otlpIngestRoutesDisabled(process.env)) {
        app.use(blockOtlpIngestRoutes);
      }

      // MCP authenticates before its own rate limit so a bare 401 keeps WWW-Authenticate.
      if (mcpRouter && mcpProtectedResource) {
        app.get(
          ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"],
          mcpProtectedResource
        );
        app.use("/mcp", mcpRouter);
      }

      app.use(apiRateLimiter);
      // A buffered trigger refused a moment ago with this token is refused again here, cheaply.
      app.use(bufferRefusalMiddleware);
      app.use(deploymentRateLimiter);
      app.use(engineRateLimiter);
      app.use(aiGatewayRateLimiter);
      app.use(otlpRateLimiter);

      app.use(tenantContextMiddleware);

      // Before the Remix handler: a body is measured against its limit while it streams.
      app.use(ingressBodyCap);

      app.all(
        "*",
        // @ts-ignore
        createRequestHandler({
          build: viteDevServer ? loadBuild : build,
          mode: MODE,
        })
      );

      app.use(ignoreRefusedBodyErrors);
    } else {
      // we need to do the health check here at /healthcheck — forward
      // to the Remix handler so the loader's readiness checks (DB ping,
      // REQUIRE_PLUGINS-gated plugin load) run in this mode too. A
      // static 200 here would silently mask a failed plugin load.
      app.get(
        "/healthcheck",
        // @ts-ignore
        createRequestHandler({
          build: viteDevServer ? loadBuild : build,
          mode: MODE,
        })
      );
    }

    const server = app.listen(port, () => {
      console.log(
        `✅ server ready: http://localhost:${port} [NODE_ENV: ${MODE}]${
          ENABLE_CLUSTER && cluster.isWorker ? ` [worker ${cluster.worker?.id}/${process.pid}]` : ""
        }`
      );
    });

    server.keepAliveTimeout = HTTP_KEEPALIVE_TIMEOUT_MS;
    // Mitigate against https://github.com/triggerdotdev/trigger.dev/security/dependabot/128
    // by not allowing 2000+ headers to be sent and causing a DoS
    // headers will instead be limited by the maxHeaderSize
    server.maxHeadersCount = 0;

    const healthServer = HEALTHCHECK_PORT
      ? createHealthApp(
          // @ts-ignore
          createRequestHandler({
            build: viteDevServer ? loadBuild : build,
            mode: MODE,
          })
        ).listen(HEALTHCHECK_PORT, () => {
          console.log(`✅ healthcheck ready: http://localhost:${HEALTHCHECK_PORT}/healthcheck`);
        })
      : undefined;

    let didCloseServer = false;

    function closeServer(signal: NodeJS.Signals) {
      if (didCloseServer) return;
      didCloseServer = true;

      // Without a cluster primary nothing else ends this process: exit once in-flight requests
      // and the shutdown handlers are done, or after GRACEFUL_SHUTDOWN_TIMEOUT at the latest.
      if (!cluster.isWorker) {
        setTimeout(() => process.exit(0), Number(process.env.GRACEFUL_SHUTDOWN_TIMEOUT || 30_000));
      }

      healthServer?.close();
      server.close((err) => {
        if (err) {
          console.error("Error closing express server:", err);
        } else {
          console.log("Express server closed gracefully.");
        }
        // The requests still running at the signal have finished: hand their audit events over.
        const flushed = flushAuditLogs();
        if (!cluster.isWorker) {
          // Runs the registered handlers, then exits with 128 + the signal number.
          void flushed.finally(() => shutdownManager.shutdown(signal as "SIGTERM" | "SIGINT"));
        }
      });
      // Dev-only: release Vite's file watchers and HMR websocket
      viteDevServer?.close();
    }

    process.on("SIGTERM", closeServer);
    process.on("SIGINT", closeServer);

    socketIo?.io.attach(server);
    if (socketIo && routeGroups) {
      (socketIo.io.engine as EngineServer).opts.allowRequest =
        createRouteGroupsSocketGate(routeGroups);
    }
    server.removeAllListeners("upgrade"); // prevent duplicate upgrades from listeners created by io.attach()

    server.on("upgrade", (req, socket, head) => {
      console.log(`Attemping to upgrade connection at url ${req.url}`);

      socket.on("error", (err) => {
        console.error("Connection upgrade error:", err);
      });

      try {
        const pathname = getRouterPath(req);

        if (pathname && pathHasPrefix(pathname, "/socket.io")) {
          console.log(`Socket.io client connected, upgrading their connection...`);

          // https://github.com/socketio/socket.io/issues/4693
          (socketIo!.io.engine as EngineServer).handleUpgrade(req, socket, head);
          return;
        }

        console.warn(`Rejected upgrade request: unsupported path ${pathname ?? "<invalid>"}`);
        socket.destroy();
      } catch (error) {
        console.error("Connection upgrade handler failed:", error);
        socket.destroy();
      }
    });
  } else {
    console.log(`✅ app ready (skipping http server)`);
  }
}

// express.static decodes the path before reading the file, so match the decoded form.
function isSourceMapPath(path: string): boolean {
  try {
    path = decodeURIComponent(path);
  } catch {}
  return /\.map\/*$/i.test(path);
}
