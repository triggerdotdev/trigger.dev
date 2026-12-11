import { ClickHouse, TASK_RUN_INDEX, type TaskRunInsertArray } from "@internal/clickhouse";
import { clickhouseTest } from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { describe, expect } from "vitest";
import type { ClickhouseFactory } from "~/services/clickhouse/clickhouseFactory.server";
import { ClickhousePendingVersionLookup } from "~/v3/services/clickhousePendingVersionLookup.server";

const T0 = Date.UTC(2026, 11, 8, 19, 54, 0);

function pendingVersionRow(runId: string, createdAt: number): TaskRunInsertArray {
  // prettier-ignore
  const r: TaskRunInsertArray = [
    "env_1", "org_1", "proj_1", runId, createdAt, createdAt, createdAt, "PENDING_VERSION",
    "PRODUCTION", `friendly_${runId}`, 1, "V2", "embed", "task/embed", "", "", null, null, null, null,
    null, null, 0, 0, 0, {}, {}, "", [], "1", "1", "1", "small-1x", "", "", 0, "", "", "", "", "", "",
    false, "1", 0, "", [], "", "", "", null, "", "", "", null, "", "", "", 0, "", "",
  ];
  r[TASK_RUN_INDEX.external_deployment_id] = "";
  return r;
}

const SCOPE = {
  organizationId: "org_1",
  projectId: "proj_1",
  environmentId: "env_1",
  taskIdentifiers: ["embed"],
  queues: ["task/embed"],
};

async function lookupOver(url: string) {
  const clickhouse = new ClickHouse({ url, logLevel: "error" });
  const [error] = await clickhouse.taskRuns.insertCompactArrays(
    [
      pendingVersionRow("run_e", T0 + 2_000),
      pendingVersionRow("run_c", T0 + 1_000),
      pendingVersionRow("run_a", T0),
      pendingVersionRow("run_d", T0 + 1_000),
      pendingVersionRow("run_b", T0 + 1_000),
    ],
    { params: { clickhouse_settings: { async_insert: 0 } } }
  );
  expect(error).toBeNull();

  // The per-organization routing is not under test: every organization reads this instance.
  const clickhouseFactory = {
    getClickhouseForOrganization: async () => clickhouse,
  } as unknown as ClickhouseFactory;

  return new ClickhousePendingVersionLookup({
    clickhouseFactory,
    logger: new Logger("test", "error"),
  });
}

describe("ClickhousePendingVersionLookup", () => {
  // Catches: a cursor on created_at alone, or an order without the run_id tiebreak, dropping or
  // repeating runs that share a created_at across a page boundary.
  clickhouseTest(
    "pages by (created_at, run_id), past runs that share one created_at",
    async ({ clickhouseContainer }) => {
      const lookup = await lookupOver(clickhouseContainer.getConnectionUrl());

      const pages: string[][] = [];
      let after: { createdAt: Date; runId: string } | undefined;
      for (let page = 0; page < 5; page++) {
        const result = await lookup.lookupPendingVersionRunIds({ ...SCOPE, limit: 2, after });
        if (result.runIds.length === 0) break;
        pages.push(result.runIds);
        after = result.last;
      }

      expect(pages).toEqual([["run_a", "run_b"], ["run_c", "run_d"], ["run_e"]]);
      expect(after).toEqual({ createdAt: new Date(T0 + 2_000), runId: "run_e" });
    }
  );
});
