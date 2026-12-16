import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { prisma } from "~/db.server";
import { runStore } from "~/v3/runStore.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { getRequestAbortSignal } from "~/services/httpAsyncStorage.server";
import { requireUser } from "~/services/session.server";
import { hasOrgAdminAccess } from "~/services/staffAccessRoute.server";
import { v3RunParamsSchema } from "~/utils/pathBuilder";
import { getTraceExportFormat } from "~/v3/eventRepository/traceExport.server";
import { streamGzipText, streamRunTraceExport } from "~/v3/eventRepository/runTraceExport.server";
import { getMollifierBuffer } from "~/v3/mollifier/mollifierBuffer.server";
import { undefinedOnUnroutableId } from "~/v3/runOpsMigration/unroutableRead.server";

export async function loader({ params, request }: LoaderFunctionArgs) {
  const user = await requireUser(request);
  const parsedParams = v3RunParamsSchema.pick({ runParam: true }).parse(params);

  const url = new URL(request.url);
  // ?format=log|jsonl|markdown (default log). ?showDebug=true includes internal
  // engine debug events; these follow the trace view's Debug toggle (admins,
  // impersonation, ORG_ADMIN_UI grants, checked below once the org is known)
  // and are off by default.
  const format = getTraceExportFormat(url.searchParams.get("format"));
  const wantsDebug = url.searchParams.get("showDebug") === "true";
  const filename = `${parsedParams.runParam}.${format.extension}`;

  // Run-ops read keyed by friendlyId only (routes to the owning DB by residency). Org
  // membership is a control-plane concern resolved separately below — joining it here is a
  // cross-DB join that returns nothing once the run lives in run-ops.
  let run = await undefinedOnUnroutableId(
    () =>
      runStore.findRun(
        { friendlyId: parsedParams.runParam },
        {
          select: {
            friendlyId: true,
            traceId: true,
            organizationId: true,
            runtimeEnvironmentId: true,
            status: true,
            createdAt: true,
            completedAt: true,
            updatedAt: true,
            taskEventStore: true,
            taskIdentifier: true,
          },
        }
      ),
    { runParam: parsedParams.runParam }
  );

  // Authorize on the control-plane DB: the user must be a member of the run's org. A
  // non-member is treated as not-found (matching the old scoped where) and falls through
  // to the buffer fallback below.
  if (run?.organizationId) {
    const member = await prisma.orgMember.findFirst({
      where: { userId: user.id, organizationId: run.organizationId },
      select: { id: true },
    });
    if (!member) {
      run = null;
    }
  }

  if (!run || !run.organizationId) {
    // Buffered run? It hasn't executed, so there's no trace — but a 404 is wrong:
    // the run does exist and reads as "your run vanished". If the buffer entry
    // exists (and the user is a member of its org), stream one informational line
    // instead of a 0-byte mystery.
    const buffer = getMollifierBuffer();
    if (buffer) {
      const entry = await buffer.getEntry(parsedParams.runParam);
      if (entry) {
        const member = await prisma.orgMember.findFirst({
          where: { userId: user.id, organizationId: entry.orgId },
          select: { id: true },
        });
        if (member) {
          return streamGzipText(
            `Run ${parsedParams.runParam} is queued and has not started executing yet — no trace to download.\n`,
            filename
          );
        }
      }
    }
    return new Response("Not found", { status: 404 });
  }

  const environment = await controlPlaneResolver.resolveAuthenticatedEnv(run.runtimeEnvironmentId);

  if (!environment) {
    return new Response("Not found", { status: 404 });
  }

  // Stream the trace straight from the store to the gzip response, one event at
  // a time, never materialising the full set or building a tree. This keeps the
  // download bounded in memory and non-blocking regardless of how large the
  // trace is. The chosen format renders each event as it streams through.
  return streamGzipText(
    await streamRunTraceExport(run, environment, format, {
      includeDebugLogs: wantsDebug && (await hasOrgAdminAccess(request, user, run.organizationId)),
      signal: getRequestAbortSignal(),
    }),
    filename
  );
}
