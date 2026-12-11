import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma as defaultPrisma, type PrismaClientOrTransaction } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { selectTemplateBuildDeployments } from "./templateBuildSelection.server";
import {
  type TemplateBuildRequestResult,
  TemplatePrebuildService,
} from "./templatePrebuild.server";

/** Deployments a selector builds by default and at most; `truncated` says more matched. */
const DEFAULT_SELECTED_DEPLOYMENTS = 1_000;
const MAX_SELECTED_DEPLOYMENTS = 5_000;
const HEARTBEAT_MS = 15_000;

export const TemplateBuildsBodySchema = z
  .object({
    // Deployment ids, friendly ids or short codes.
    deploymentIds: z.array(z.string().min(1)).min(1).max(50).optional(),
    organizationId: z.string().min(1).optional(),
    organizationSlug: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    projectRef: z.string().min(1).optional(),
    environmentTypes: z
      .array(z.enum(["PRODUCTION", "STAGING", "PREVIEW", "DEVELOPMENT"]))
      .min(1)
      .optional(),
    includeRecent: z.number().int().min(0).max(20).optional(),
    limit: z.number().int().min(1).max(MAX_SELECTED_DEPLOYMENTS).optional(),
    force: z.boolean().default(false),
    wait: z.boolean().default(true),
  })
  .strict()
  .superRefine((body, ctx) => {
    const selector = body.organizationId !== undefined || body.organizationSlug !== undefined;
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if ((body.deploymentIds !== undefined) === selector) {
      issue("Pass either deploymentIds or organizationId/organizationSlug");
    }
    if (body.organizationId !== undefined && body.organizationSlug !== undefined) {
      issue("Pass organizationId or organizationSlug, not both");
    }
    if (body.projectId !== undefined && body.projectRef !== undefined) {
      issue("Pass projectId or projectRef, not both");
    }
    if (
      !selector &&
      (body.projectId !== undefined ||
        body.projectRef !== undefined ||
        body.environmentTypes !== undefined ||
        body.includeRecent !== undefined ||
        body.limit !== undefined)
    ) {
      issue(
        "projectId, projectRef, environmentTypes, includeRecent and limit need an organization"
      );
    }
  });

export type TemplateBuildsBody = z.infer<typeof TemplateBuildsBodySchema>;

type TemplateBuildsResult = TemplateBuildRequestResult & { current?: boolean };

/** The final line, and the `wait: false` response. */
type TemplateBuildsSummary = {
  results: TemplateBuildsResult[];
  /** Results by `outcome`, or `skipped:<reason>`. */
  counts: Record<string, number>;
  /** Deploy snapshot outcomes across every result. */
  deploySnapshotCounts: Record<string, number>;
  /** The selector matched more than `limit` deployments; the rest were not built. */
  truncated?: true;
  /** Set with `truncated`, so a caller that predates it still sees the backfill as incomplete. */
  error?: string;
};

/** Runs the admin template-builds request for an already validated body. */
export async function adminTemplateBuilds(
  body: TemplateBuildsBody,
  {
    prisma = defaultPrisma,
    service = new TemplatePrebuildService(),
    waitTimeoutMs = env.TEMPLATE_BUILDER_ADMIN_TIMEOUT_MS,
    pageSize,
  }: {
    prisma?: PrismaClientOrTransaction;
    service?: TemplatePrebuildService;
    waitTimeoutMs?: number;
    /** Environments per selection page; tests shrink it to cross page boundaries. */
    pageSize?: number;
  } = {}
): Promise<Response> {
  const { deploymentIds: requestedIds, force, wait, limit, ...selector } = body;

  let pages: AsyncIterable<{ deploymentId: string; current?: boolean }[]>;
  if (requestedIds) {
    pages = (async function* () {
      yield [...new Set(requestedIds)].map((deploymentId) => ({ deploymentId }));
    })();
  } else {
    const selection = await selectTemplateBuildDeployments(prisma, selector, pageSize);
    if (!selection.ok) {
      return json({ error: selection.error }, { status: 404 });
    }
    pages = selection.pages;
  }
  const cap = limit ?? DEFAULT_SELECTED_DEPLOYMENTS;

  // One page of the selection at a time, so a large org is never all in memory or in flight;
  // requestBuilds bounds the builder calls within a page.
  const run = async (onResult?: (result: TemplateBuildsResult) => void) => {
    const results: TemplateBuildsResult[] = [];
    let truncated = false;
    for await (const page of pages) {
      if (page.length === 0) continue;
      if (results.length >= cap) {
        truncated = true;
        break;
      }
      const batch = page.slice(0, cap - results.length);
      truncated = batch.length < page.length;
      const current = new Map(batch.map((d) => [d.deploymentId, d.current]));
      const withCurrent = (result: TemplateBuildRequestResult): TemplateBuildsResult => {
        const isCurrent = current.get(result.deploymentId);
        return isCurrent === undefined ? result : { ...result, current: isCurrent };
      };
      const built = await service.requestBuilds({
        deploymentIds: batch.map((d) => d.deploymentId),
        force,
        timeoutMs: wait ? waitTimeoutMs : undefined,
        onResult: onResult && ((result) => onResult(withCurrent(result))),
      });
      results.push(...built.map(withCurrent));
      if (truncated) break;
    }
    const summary = summarize(results, truncated);
    logger.info("Admin template builds requested", {
      count: results.length,
      force,
      wait,
      selector: requestedIds ? undefined : { ...selector, limit: cap },
      counts: summary.counts,
      deploySnapshotCounts: summary.deploySnapshotCounts,
      truncated,
    });
    return summary;
  };

  if (!wait) {
    return json(await run());
  }
  return templateBuildStream(run);
}

function summarize(results: TemplateBuildsResult[], truncated: boolean): TemplateBuildsSummary {
  const counts: Record<string, number> = {};
  const deploySnapshotCounts: Record<string, number> = {};
  for (const result of results) {
    const key = result.outcome === "skipped" ? `skipped:${result.reason}` : result.outcome;
    counts[key] = (counts[key] ?? 0) + 1;
    for (const snapshot of result.deploySnapshots ?? []) {
      deploySnapshotCounts[snapshot.outcome] = (deploySnapshotCounts[snapshot.outcome] ?? 0) + 1;
    }
  }
  return {
    results,
    counts,
    deploySnapshotCounts,
    ...(truncated
      ? {
          truncated: true,
          error: "The selection matched more deployments than the limit; the rest were not built",
        }
      : {}),
  };
}

/**
 * Streams NDJSON: a `{"result": ...}` line as each build settles, then the summary `run` resolves
 * with, the same shape as the `wait: false` response. Blank lines keep idle proxies open.
 */
export function templateBuildStream<T>(
  run: (onResult: (result: T) => void) => Promise<object>,
  heartbeatMs = HEARTBEAT_MS
): Response {
  const encoder = new TextEncoder();
  let open = true;
  let heartbeat: NodeJS.Timeout | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (line: string) => {
        if (open) controller.enqueue(encoder.encode(line));
      };
      heartbeat = setInterval(() => write("\n"), heartbeatMs);
      run((result) => write(`${JSON.stringify({ result })}\n`))
        .then((summary) => write(`${JSON.stringify(summary)}\n`))
        .catch((error) => {
          logger.error("Admin template builds failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          write(`${JSON.stringify({ error: "Internal server error" })}\n`);
        })
        .finally(() => {
          clearInterval(heartbeat);
          if (open) {
            open = false;
            controller.close();
          }
        });
    },
    // The client went away; the builds carry on and store their keys.
    cancel() {
      open = false;
      clearInterval(heartbeat);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
    },
  });
}
