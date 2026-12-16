import { BatchId } from "@trigger.dev/core/v3/isomorphic";
import { prisma } from "~/db.server";
import { logger } from "~/services/logger.server";
import {
  decideResolved,
  fieldRefs,
  type OrgRef,
  type SupportAccessDecision,
  type SupportAccessResolve,
} from "~/utils/impersonationState";

/**
 * Decides a `resolve` answer from `supportAccessPolicy`: looks up the org of every id the path,
 * query and body name, and allows the request only when each is one of the session's orgs. A body
 * it can't parse, an id it can't find, or a failed lookup is refused.
 */
export async function decideSupportAccessOrgs(
  request: Request,
  policy: SupportAccessResolve
): Promise<SupportAccessDecision> {
  const unresolved = {
    type: "deny" as const,
    reason: "org_unresolved" as const,
    homeSlug: policy.homeSlug,
  };
  try {
    const refs = await requestOrgRefs(request, policy);
    if (!refs) return unresolved;
    return decideResolved(policy, await Promise.all(refs.map(orgSlugOf)));
  } catch (error) {
    logger.warn("Support Access org lookup failed", {
      path: new URL(request.url).pathname,
      error: error instanceof Error ? error.message : String(error),
    });
    return unresolved;
  }
}

async function requestOrgRefs(
  request: Request,
  policy: SupportAccessResolve
): Promise<OrgRef[] | undefined> {
  const url = new URL(request.url);
  const sources: Array<(name: string) => unknown[]> = [(name) => url.searchParams.getAll(name)];
  const method = request.method.toUpperCase();
  if (Object.keys(policy.fields).length > 0 && method !== "GET" && method !== "HEAD") {
    const body = await readBody(request);
    if (!body) return undefined;
    sources.push(body);
  }
  const fields = fieldRefs(policy.fields, sources);
  return fields && [...policy.refs, ...fields];
}

// A copy, so the route still reads the body. Undefined when it doesn't parse.
async function readBody(request: Request): Promise<((name: string) => unknown[]) | undefined> {
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const copy = request.clone();
  if (type === "application/json") {
    const parsed: unknown = await copy.json().catch(() => undefined);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    return (name) =>
      Object.hasOwn(record, name) && record[name] !== undefined ? [record[name]] : [];
  }
  if (type === "application/x-www-form-urlencoded" || type === "multipart/form-data") {
    const form = await copy.formData().catch(() => undefined);
    return form && ((name) => form.getAll(name));
  }
  if (type === undefined && (await copy.text()).length === 0) return () => [];
  return undefined;
}

/** The slug of the org `ref` belongs to, or undefined when it names nothing. */
async function orgSlugOf(ref: OrgRef): Promise<string | undefined> {
  const organization = { select: { organization: { select: { slug: true } } } } as const;
  switch (ref.kind) {
    case "orgSlug":
      return ref.value;
    case "organizationId":
      return (
        await prisma.organization.findFirst({ where: { id: ref.value }, select: { slug: true } })
      )?.slug;
    case "projectId":
      return (await prisma.project.findFirst({ where: { id: ref.value }, ...organization }))
        ?.organization.slug;
    case "projectRef":
      return (
        await prisma.project.findFirst({ where: { externalRef: ref.value }, ...organization })
      )?.organization.slug;
    case "projectSlug":
      return (
        await prisma.project.findFirst({
          where: { slug: ref.value, deletedAt: null },
          ...organization,
        })
      )?.organization.slug;
    case "environmentId":
      return environmentOrgSlug(ref.value);
    case "deployment":
      return (
        await prisma.workerDeployment.findFirst({
          where: { friendlyId: ref.value },
          select: { project: organization },
        })
      )?.project.organization.slug;
    case "run": {
      const { runStore } = await import("~/v3/runStore.server");
      const run = await runStore.findRun(
        { friendlyId: ref.value },
        { select: { runtimeEnvironmentId: true } }
      );
      return run ? environmentOrgSlug(run.runtimeEnvironmentId) : undefined;
    }
    case "batch": {
      const batchRunId = batchRunIdOf(ref.value);
      if (!batchRunId) return undefined;
      const { runStore } = await import("~/v3/runStore.server");
      const batch = await runStore.findBatchTaskRunById(batchRunId);
      return batch ? environmentOrgSlug(batch.runtimeEnvironmentId) : undefined;
    }
  }
}

async function environmentOrgSlug(id: string): Promise<string | undefined> {
  return (
    await prisma.runtimeEnvironment.findFirst({
      where: { id },
      select: { organization: { select: { slug: true } } },
    })
  )?.organization.slug;
}

// The route takes either form, as `findBatchRunIdForUser` does.
function batchRunIdOf(batchId: string): string | undefined {
  try {
    return BatchId.toId(batchId);
  } catch {
    return undefined;
  }
}
