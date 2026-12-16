import { type LoaderFunctionArgs } from "@remix-run/node";
import { typedjson } from "remix-typedjson";
import { z } from "zod";
import { prisma } from "~/db.server";
import { requireUser } from "~/services/session.server";
import { hasOrgAdminAccess, mayHaveOrgAdminAccess } from "~/services/staffAccessRoute.server";
import { engine } from "~/v3/runEngine.server";
import { runStore } from "~/v3/runStore.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { undefinedOnUnroutableId } from "~/v3/runOpsMigration/unroutableRead.server";

const ParamSchema = z.object({
  runParam: z.string(),
});

export async function loader({ request, params }: LoaderFunctionArgs) {
  const user = await requireUser(request);
  if (!(await mayHaveOrgAdminAccess(user))) {
    throw new Response("Not Found", { status: 404 });
  }

  const { runParam } = ParamSchema.parse(params);

  // Run-ops read keyed by friendlyId only (routes to the owning DB by residency). The
  // project/org-membership auth is a control-plane concern resolved separately below —
  // joining it here is a cross-DB join that returns nothing once the run lives in run-ops.
  const run = await undefinedOnUnroutableId(
    () =>
      runStore.findRun(
        { friendlyId: runParam },
        {
          select: {
            id: true,
            engine: true,
            friendlyId: true,
            queue: true,
            concurrencyKey: true,
            queueTimestamp: true,
            runtimeEnvironmentId: true,
            projectId: true,
          },
        }
      ),
    { runParam: params.runParam ?? params.runId }
  );

  if (!run) {
    throw new Response("Not Found", { status: 404 });
  }

  // Authorize on the control-plane DB, keyed by the run's project — a non-member (or
  // unresolvable project) is indistinguishable from not-found (both 404), matching the
  // original scoped where.
  const authorizedProject = await prisma.project.findFirst({
    where: { id: run.projectId, organization: { members: { some: { userId: user.id } } } },
    select: { id: true, organizationId: true },
  });

  if (
    !authorizedProject ||
    !(await hasOrgAdminAccess(request, user, authorizedProject.organizationId))
  ) {
    throw new Response("Not Found", { status: 404 });
  }

  const environment = await controlPlaneResolver.resolveAuthenticatedEnv(run.runtimeEnvironmentId);

  if (!environment) {
    throw new Response("Not Found", { status: 404 });
  }

  if (run.engine === "V1") {
    // v3 (engine V1) is retired: there are no marqs queues left to introspect for a
    // historical V1 run, so return a minimal payload instead of querying marqs.
    return typedjson({
      engine: "V1" as const,
      run,
    });
  } else {
    const queueConcurrencyLimit = await engine.runQueue.getQueueConcurrencyLimit(
      environment,
      run.queue
    );

    const envConcurrencyLimit = await engine.runQueue.getEnvConcurrencyLimit(environment);

    const queueCurrentConcurrency = await engine.runQueue.currentConcurrencyOfQueue(
      environment,
      run.queue,
      run.concurrencyKey ?? undefined
    );

    const envCurrentConcurrency =
      await engine.runQueue.currentConcurrencyOfEnvironment(environment);

    const queueCurrentConcurrencyKey = engine.runQueue.keys.queueCurrentConcurrencyKey(
      environment,
      run.queue,
      run.concurrencyKey ?? undefined
    );

    const envCurrentConcurrencyKey = engine.runQueue.keys.envCurrentConcurrencyKey(environment);

    const queueConcurrencyLimitKey = engine.runQueue.keys.queueConcurrencyLimitKey(
      environment,
      run.queue
    );

    const envConcurrencyLimitKey = engine.runQueue.keys.envConcurrencyLimitKey(environment);

    const withPrefix = (key: string) => `engine:runqueue:${key}`;

    const keys = [
      {
        label: "Queue current concurrency set",
        key: withPrefix(queueCurrentConcurrencyKey),
      },
      {
        label: "Env current concurrency set",
        key: withPrefix(envCurrentConcurrencyKey),
      },
      {
        label: "Queue concurrency limit",
        key: withPrefix(queueConcurrencyLimitKey),
      },
      {
        label: "Env concurrency limit",
        key: withPrefix(envConcurrencyLimitKey),
      },
    ];

    return typedjson({
      engine: "V2" as const,
      run,
      queueConcurrencyLimit,
      envConcurrencyLimit,
      queueCurrentConcurrency,
      envCurrentConcurrency,
      queueReserveConcurrency: undefined,
      envReserveConcurrency: undefined,
      keys,
    });
  }
}
