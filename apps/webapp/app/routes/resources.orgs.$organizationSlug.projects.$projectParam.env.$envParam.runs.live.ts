import { type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { z } from "zod";
import { $replica } from "~/db.server";
import { mapRunToLiveFields } from "~/presenters/v3/mapRunToLiveFields.server";
import { getRunFiltersFromRequest, newRunsFilters } from "~/presenters/RunFilters.server";
import { clickhouseFactory } from "~/services/clickhouse/clickhouseFactoryInstance.server";
import { loadProjectEnvironmentFromRequest } from "~/services/loadProjectEnvironmentFromRequest.server";
import { RunsRepository } from "~/services/runsRepository/runsRepository.server";
import { runIdsQueryParam } from "~/utils/searchParams";
import { deriveRunSelect } from "~/components/runs/v3/runColumns";
import { getRunColumnsForSelect } from "~/presenters/v3/runColumnsFromRequest.server";

const SearchParamsSchema = z.object({
  runIds: runIdsQueryParam,
  includeNewRuns: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  since: z.coerce.number().optional(),
});

export async function loader({ request, params }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const { runIds, includeNewRuns, since } = SearchParamsSchema.parse(
    Object.fromEntries(url.searchParams)
  );

  const newRunsSince = includeNewRuns && since !== undefined ? since : undefined;

  if (runIds.length === 0 && newRunsSince === undefined) {
    return { runs: [] };
  }

  const { project, environment } = await loadProjectEnvironmentFromRequest(request, params);

  const clickhouse = await clickhouseFactory.getClickhouseForOrganization(
    project.organizationId,
    "runsList"
  );
  const runsRepository = new RunsRepository({ clickhouse, prisma: $replica });
  const columns = getRunColumnsForSelect(request);

  const [runs, newRunsResult] = await Promise.all([
    runIds.length > 0
      ? runsRepository
          .listRuns({
            organizationId: project.organizationId,
            projectId: project.id,
            environmentId: environment.id,
            runId: runIds,
            runSelect: deriveRunSelect(
              columns.visibleStandardIds,
              columns.smartSources.filter((source) => source !== "payload")
            ),
            page: { size: 100 },
          })
          .then(({ runs: listedRuns }) => listedRuns.map(mapRunToLiveFields))
      : Promise.resolve([]),
    newRunsSince !== undefined
      ? (async () => {
          const filters = await getRunFiltersFromRequest(request);

          if (filters.to !== undefined && filters.to <= newRunsSince) {
            return { count: 0, since: newRunsSince };
          }

          const { runIds: newRunIds } = await runsRepository.listRunIds({
            organizationId: project.organizationId,
            projectId: project.id,
            environmentId: environment.id,
            ...newRunsFilters(filters, newRunsSince),
            // The buffered task page's buffer key filter isn't a runs list filter, so it's read here.
            bufferKey: url.searchParams.get("bufferKey") || undefined,
            page: { size: 100 },
          });

          return { count: newRunIds.length, since: newRunsSince };
        })()
      : Promise.resolve(undefined),
  ]);

  if (newRunsResult) {
    return { runs, ...newRunsResult };
  }

  return { runs };
}
