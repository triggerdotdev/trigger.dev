import { ClickHouse } from "@internal/clickhouse";
import { containerTestWithClickhouse } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import { RunsRepository } from "~/services/runsRepository/runsRepository.server";
import {
  createRun,
  insertTaskRunV2Rows,
  seedParents,
} from "./helpers/apiRunListPresenterTestHelpers";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));

vi.setConfig({ testTimeout: 90_000 });

const DAY_MS = 24 * 60 * 60 * 1000;

describe("runs list query shape (PREWHERE routing under FINAL)", () => {
  containerTestWithClickhouse(
    "keeps status post-FINAL and returns old pending runs (no date clamp)",
    async ({ clickhouseContainer, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "query-shape-test",
      });

      const ctx = await seedParents(prisma, "shape");

      const completed = await createRun(prisma, ctx, { friendlyId: "run_completed" });
      const pendingRecent = await createRun(prisma, ctx, { friendlyId: "run_pending_recent" });
      const pendingOld = await createRun(prisma, ctx, { friendlyId: "run_pending_old" });

      const base = {
        taskIdentifier: "webhook.deliver",
        runTags: ["booking:T"],
        createdAt: new Date(Date.now() - 1 * DAY_MS),
      };

      await insertTaskRunV2Rows(clickhouse, [
        { ...completed, ...base, status: "PENDING", updatedAt: new Date(Date.now() - 2 * DAY_MS) },
        {
          ...completed,
          ...base,
          status: "COMPLETED",
          updatedAt: new Date(Date.now() - 1 * DAY_MS),
        },
        {
          ...pendingRecent,
          ...base,
          status: "PENDING",
          updatedAt: new Date(Date.now() - 1 * DAY_MS),
        },
        {
          ...pendingOld,
          ...base,
          status: "PENDING",
          createdAt: new Date(Date.now() - 60 * DAY_MS),
          updatedAt: new Date(Date.now() - 60 * DAY_MS),
        },
      ]);

      const repository = new RunsRepository({ prisma, clickhouse });

      const { runIds } = await repository.listRunIds({
        page: { size: 10 },
        period: "365d",
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        environmentId: ctx.environmentId,
        tasks: ["webhook.deliver"],
        tags: ["booking:T"],
        statuses: ["PENDING", "DELAYED"],
      });

      expect(runIds.sort()).toEqual([pendingOld.id, pendingRecent.id].sort());
    }
  );

  containerTestWithClickhouse(
    "region filter matches a dequeued run by its region; a still-queued run is not matched",
    async ({ clickhouseContainer, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "query-shape-region-test",
      });

      const ctx = await seedParents(prisma, "region");
      const dequeued = await createRun(prisma, ctx, { friendlyId: "run_dequeued" });
      const queued = await createRun(prisma, ctx, { friendlyId: "run_queued" });

      const shared = {
        taskIdentifier: "webhook.deliver",
        createdAt: new Date(Date.now() - 1 * DAY_MS),
      };

      await insertTaskRunV2Rows(clickhouse, [
        { ...dequeued, ...shared, region: "", updatedAt: new Date(Date.now() - 2 * DAY_MS) },
        {
          ...dequeued,
          ...shared,
          region: "us-east-1",
          updatedAt: new Date(Date.now() - 1 * DAY_MS),
        },
      ]);
      await insertTaskRunV2Rows(clickhouse, [
        { ...queued, ...shared, region: "", updatedAt: new Date(Date.now() - 1 * DAY_MS) },
      ]);

      const repository = new RunsRepository({ prisma, clickhouse });
      const listArgs = {
        page: { size: 10 } as const,
        period: "365d",
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        environmentId: ctx.environmentId,
      };

      const byRegion = await repository.listRunIds({ ...listArgs, regions: ["us-east-1"] });
      expect(byRegion.runIds).toEqual([dequeued.id]);

      const otherRegion = await repository.listRunIds({ ...listArgs, regions: ["us-west-2"] });
      expect(otherRegion.runIds).toEqual([]);
    }
  );
  containerTestWithClickhouse(
    "buffer key filter returns only that key's runs",
    async ({ clickhouseContainer, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "query-shape-test",
      });

      const ctx = await seedParents(prisma, "bufkey");
      const acme = await createRun(prisma, ctx, { friendlyId: "run_acme" });
      const globex = await createRun(prisma, ctx, { friendlyId: "run_globex" });
      const direct = await createRun(prisma, ctx, { friendlyId: "run_direct" });

      const base = { taskIdentifier: "embed", createdAt: new Date(Date.now() - DAY_MS) };
      await insertTaskRunV2Rows(clickhouse, [
        { ...acme, ...base, bufferKey: "customer-acme" },
        // A key that only starts with the filter's value: exact match leaves it out.
        { ...globex, ...base, bufferKey: "customer-acme-2" },
        { ...direct, ...base },
      ]);

      const repository = new RunsRepository({ prisma, clickhouse });
      const filters = {
        page: { size: 10 },
        period: "7d",
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        environmentId: ctx.environmentId,
        tasks: ["embed"],
      };

      const { runIds } = await repository.listRunIds({ ...filters, bufferKey: "customer-acme" });
      expect(runIds).toEqual([acme.id]);

      const all = await repository.listRunIds(filters);
      expect(all.runIds.sort()).toEqual([acme.id, globex.id, direct.id].sort());
    }
  );
});
