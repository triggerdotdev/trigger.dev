import { describe, expect, vi } from "vitest";

// Wiring overrides only, as in SpanPresenter.readthrough.test.ts: the presenter is given its
// Postgres client through the constructor, and the run store and event repository singletons are
// swapped for instances over the test containers. Every read runs against a real database.
vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
}));

const wiring = vi.hoisted(() => ({
  runStore: undefined as unknown,
  eventRepository: undefined as unknown,
}));
vi.mock("~/v3/runStore.server", () => ({
  get runStore() {
    return wiring.runStore;
  },
}));
vi.mock("~/v3/eventRepository/index.server", () => ({
  getEventRepositoryForStore: async () => wiring.eventRepository,
}));

import { ClickHouse } from "@internal/clickhouse";
import { organizationContext, PostgresRunStore } from "@internal/run-store";
import { containerTestWithClickhouse } from "@internal/testcontainers";
import { SpanPresenter } from "~/presenters/v3/SpanPresenter.server";
import {
  ClickhouseEventRepository,
  convertDateToClickhouseDateTime,
} from "~/v3/eventRepository/clickhouseEventRepository.server";

vi.setConfig({ testTimeout: 90_000 });

function clickhouseDate(value: Date) {
  return value.toISOString().replace("T", " ").replace("Z", "");
}

describe("SpanPresenter debug spans", () => {
  containerTestWithClickhouse(
    "opens a debug span only when debug events are shown",
    async ({ prisma, clickhouseContainer }) => {
      const user = await prisma.user.create({
        data: { email: "span-debug@example.com", authenticationMethod: "MAGIC_LINK" },
      });
      const organization = await prisma.organization.create({
        data: { title: "span-debug", slug: "span-debug" },
      });
      await prisma.orgMember.create({
        data: { organizationId: organization.id, userId: user.id, role: "MEMBER" },
      });
      const project = await prisma.project.create({
        data: {
          name: "span-debug",
          slug: "span-debug",
          organizationId: organization.id,
          externalRef: "proj_span_debug",
        },
      });
      const environment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "prod",
          type: "PRODUCTION",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "tr_prod_span_debug",
          pkApiKey: "pk_prod_span_debug",
          shortcode: "sc-span-debug",
        },
      });

      const traceId = "d".repeat(32);
      const createdAt = new Date(Date.now() - 60_000);
      await prisma.taskRun.create({
        data: {
          friendlyId: "run_span_debug",
          taskIdentifier: "my-task",
          status: "COMPLETED_SUCCESSFULLY",
          payload: "{}",
          payloadType: "application/json",
          traceId,
          spanId: "rootspan00000001",
          queue: "task/my-task",
          runtimeEnvironmentId: environment.id,
          projectId: project.id,
          organizationId: organization.id,
          environmentType: "PRODUCTION",
          engine: "V2",
          taskEventStore: "clickhouse_v2",
          createdAt,
          completedAt: new Date(createdAt.getTime() + 10_000),
        },
      });

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "test",
      });
      const repository = new ClickhouseEventRepository({
        clickhouse,
        version: "v2",
        insertStrategy: "insert",
      });
      const startTime = new Date(createdAt.getTime() + 1_000);
      const [insertError] = await clickhouse.taskEventsV2.insert([
        {
          environment_id: environment.id,
          organization_id: organization.id,
          project_id: project.id,
          task_identifier: "my-task",
          run_id: "run_span_debug",
          start_time: `${clickhouseDate(startTime).slice(0, 19)}.${String(
            startTime.getUTCMilliseconds() * 1_000_000
          ).padStart(9, "0")}`,
          inserted_at: convertDateToClickhouseDateTime(startTime),
          duration: "0",
          trace_id: traceId,
          span_id: "debugspan0000001",
          parent_span_id: "rootspan00000001",
          message: "debug event",
          kind: "DEBUG_EVENT",
          status: "OK",
          attributes: {},
          metadata: "{}",
          expires_at: clickhouseDate(new Date(Date.now() + 86_400_000)),
        },
      ]);
      expect(insertError).toBeNull();

      wiring.runStore = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
      wiring.eventRepository = repository;

      const presenter = new SpanPresenter(prisma, prisma);
      const call = (showDebug?: boolean) =>
        presenter.call({
          userId: user.id,
          projectSlug: project.slug,
          envSlug: environment.slug,
          spanId: "debugspan0000001",
          runFriendlyId: "run_span_debug",
          showDebug,
        });

      try {
        await expect(call()).rejects.toThrow("Span not found");
        await expect(call(false)).rejects.toThrow("Span not found");
        expect(await call(true)).toMatchObject({
          type: "span",
          span: { spanId: "debugspan0000001" },
        });
      } finally {
        await Promise.all([
          (repository as any)._flushScheduler.shutdown(),
          (repository as any)._llmMetricsFlushScheduler.shutdown(),
          (repository as any)._otlpMetricsFlushScheduler.shutdown(),
        ]);
      }
    }
  );
  containerTestWithClickhouse(
    "bounds a completed run's span at completedAt + 7d, like the tree",
    async ({ prisma, clickhouseContainer }) => {
      const user = await prisma.user.create({
        data: { email: "span-bound@example.com", authenticationMethod: "MAGIC_LINK" },
      });
      const organization = await prisma.organization.create({
        data: { title: "span-bound", slug: "span-bound" },
      });
      await prisma.orgMember.create({
        data: { organizationId: organization.id, userId: user.id, role: "MEMBER" },
      });
      const project = await prisma.project.create({
        data: {
          name: "span-bound",
          slug: "span-bound",
          organizationId: organization.id,
          externalRef: "proj_span_bound",
        },
      });
      const environment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "prod",
          type: "PRODUCTION",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "tr_prod_span_bound",
          pkApiKey: "pk_prod_span_bound",
          shortcode: "sc-span-bound",
        },
      });

      const traceId = "e".repeat(32);
      const day = 86_400_000;
      const createdAt = new Date("2026-09-01T10:00:00.000Z");
      const completedAt = new Date(createdAt.getTime() + 60 * 60_000);
      const run = await prisma.taskRun.create({
        data: {
          friendlyId: "run_span_bound",
          taskIdentifier: "my-task",
          status: "COMPLETED_SUCCESSFULLY",
          payload: "{}",
          payloadType: "application/json",
          traceId,
          spanId: "rootspan00000002",
          queue: "task/my-task",
          runtimeEnvironmentId: environment.id,
          projectId: project.id,
          organizationId: organization.id,
          environmentType: "PRODUCTION",
          engine: "V2",
          taskEventStore: "clickhouse_v2",
          createdAt,
          completedAt,
        },
      });

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "test",
      });
      const repository = new ClickhouseEventRepository({
        clickhouse,
        version: "v2",
        insertStrategy: "insert",
      });
      const startTime = new Date(createdAt.getTime() + 1_000);
      const row = (status: "PARTIAL" | "OK", insertedAt: Date) => ({
        environment_id: environment.id,
        organization_id: organization.id,
        project_id: project.id,
        task_identifier: "my-task",
        run_id: "run_span_bound",
        start_time: `${clickhouseDate(startTime).slice(0, 19)}.${String(
          startTime.getUTCMilliseconds() * 1_000_000
        ).padStart(9, "0")}`,
        inserted_at: convertDateToClickhouseDateTime(insertedAt),
        duration: "1000000",
        trace_id: traceId,
        span_id: "childspan0000002",
        parent_span_id: "rootspan00000002",
        message: "child span",
        kind: "SPAN",
        status,
        attributes: {},
        metadata: "{}",
        expires_at: clickhouseDate(new Date(Date.now() + day)),
      });
      const [insertError] = await clickhouse.taskEventsV2.insert([
        row("PARTIAL", startTime),
        row("OK", new Date(completedAt.getTime() + 8 * day)),
      ]);
      expect(insertError).toBeNull();

      wiring.runStore = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
      wiring.eventRepository = repository;

      const presenter = new SpanPresenter(prisma, prisma);
      const call = () =>
        presenter.call({
          userId: user.id,
          projectSlug: project.slug,
          envSlug: environment.slug,
          spanId: "childspan0000002",
          runFriendlyId: "run_span_bound",
        });

      try {
        expect(await call()).toMatchObject({ type: "span", span: { isPartial: true } });

        // A run that isn't final reads unbounded and sees the late final row.
        await prisma.taskRun.update({
          where: { id: run.id },
          data: { status: "EXECUTING", completedAt: null },
        });
        expect(await call()).toMatchObject({ type: "span", span: { isPartial: false } });
      } finally {
        await Promise.all([
          (repository as any)._flushScheduler.shutdown(),
          (repository as any)._llmMetricsFlushScheduler.shutdown(),
          (repository as any)._otlpMetricsFlushScheduler.shutdown(),
        ]);
      }
    }
  );
  containerTestWithClickhouse(
    "reads in the run's environment context and lists only that environment's child runs",
    async ({ prisma, clickhouseContainer }) => {
      const user = await prisma.user.create({
        data: { email: "span-ctx@example.com", authenticationMethod: "MAGIC_LINK" },
      });
      const organization = await prisma.organization.create({
        data: { title: "span-ctx", slug: "span-ctx" },
      });
      await prisma.orgMember.create({
        data: { organizationId: organization.id, userId: user.id, role: "MEMBER" },
      });
      const project = await prisma.project.create({
        data: {
          name: "span-ctx",
          slug: "span-ctx",
          organizationId: organization.id,
          externalRef: "proj_span_ctx",
        },
      });
      const environment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "prod",
          type: "PRODUCTION",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "tr_prod_span_ctx",
          pkApiKey: "pk_prod_span_ctx",
          shortcode: "sc-span-ctx",
        },
      });

      const traceId = "f".repeat(32);
      const createdAt = new Date(Date.now() - 60_000);
      await prisma.taskRun.create({
        data: {
          friendlyId: "run_span_ctx",
          taskIdentifier: "my-task",
          status: "COMPLETED_SUCCESSFULLY",
          payload: "{}",
          payloadType: "application/json",
          traceId,
          spanId: "rootspan00000003",
          queue: "task/my-task",
          runtimeEnvironmentId: environment.id,
          projectId: project.id,
          organizationId: organization.id,
          environmentType: "PRODUCTION",
          engine: "V2",
          taskEventStore: "clickhouse_v2",
          createdAt,
          completedAt: new Date(createdAt.getTime() + 10_000),
        },
      });

      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "test",
      });
      const repository = new ClickhouseEventRepository({
        clickhouse,
        version: "v2",
        insertStrategy: "insert",
      });
      const startTime = new Date(createdAt.getTime() + 1_000);
      const [insertError] = await clickhouse.taskEventsV2.insert([
        {
          environment_id: environment.id,
          organization_id: organization.id,
          project_id: project.id,
          task_identifier: "my-task",
          run_id: "run_span_ctx",
          start_time: `${clickhouseDate(startTime).slice(0, 19)}.${String(
            startTime.getUTCMilliseconds() * 1_000_000
          ).padStart(9, "0")}`,
          inserted_at: convertDateToClickhouseDateTime(startTime),
          duration: "1000000",
          trace_id: traceId,
          span_id: "childspan0000003",
          parent_span_id: "rootspan00000003",
          message: "child span",
          kind: "SPAN",
          status: "OK",
          attributes: {},
          metadata: "{}",
          expires_at: clickhouseDate(new Date(Date.now() + 86_400_000)),
        },
      ]);
      expect(insertError).toBeNull();

      // Three runs name the span as their parent: one in this environment, one in another
      // environment of the same project, and one in another organisation's environment. Span ids
      // are not tenant identifiers.
      const stagingEnvironment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "staging",
          type: "STAGING",
          projectId: project.id,
          organizationId: organization.id,
          apiKey: "tr_stg_span_ctx",
          pkApiKey: "pk_stg_span_ctx",
          shortcode: "sc-span-ctx-stg",
        },
      });
      const otherOrganization = await prisma.organization.create({
        data: { title: "span-ctx-other", slug: "span-ctx-other" },
      });
      const otherProject = await prisma.project.create({
        data: {
          name: "span-ctx-other",
          slug: "span-ctx-other",
          organizationId: otherOrganization.id,
          externalRef: "proj_span_ctx_other",
        },
      });
      const otherEnvironment = await prisma.runtimeEnvironment.create({
        data: {
          slug: "prod",
          type: "PRODUCTION",
          projectId: otherProject.id,
          organizationId: otherOrganization.id,
          apiKey: "tr_prod_span_ctx_other",
          pkApiKey: "pk_prod_span_ctx_other",
          shortcode: "sc-span-ctx-other",
        },
      });
      for (const [friendlyId, env, spanId] of [
        ["run_span_ctx_child", environment, "childrun00000003"],
        ["run_span_ctx_staging", stagingEnvironment, "stagrun000000003"],
        ["run_span_ctx_other", otherEnvironment, "otherrun00000003"],
      ] as const) {
        await prisma.taskRun.create({
          data: {
            friendlyId,
            taskIdentifier: "child-task",
            status: "COMPLETED_SUCCESSFULLY",
            payload: "{}",
            payloadType: "application/json",
            traceId: "e".repeat(32),
            spanId,
            parentSpanId: "childspan0000003",
            queue: "task/child-task",
            runtimeEnvironmentId: env.id,
            projectId: env.projectId,
            organizationId: env.organizationId!,
            environmentType: env.type,
            engine: "V2",
            createdAt,
          },
        });
      }

      // The environment each run-store read sees in the organisation context.
      const seen: Record<"findRun" | "findRuns", Array<string | undefined>> = {
        findRun: [],
        findRuns: [],
      };
      const store = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
      for (const name of ["findRun", "findRuns"] as const) {
        const original = (store[name] as (...args: unknown[]) => unknown).bind(store);
        (store as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
          seen[name].push(organizationContext.get()?.environmentId);
          return original(...args);
        };
      }
      wiring.runStore = store;
      wiring.eventRepository = repository;

      try {
        // The request middleware opens an empty context, as for the span panel's own request.
        const result = await organizationContext.run({}, () =>
          new SpanPresenter(prisma, prisma).call({
            userId: user.id,
            projectSlug: project.slug,
            envSlug: environment.slug,
            spanId: "childspan0000003",
            runFriendlyId: "run_span_ctx",
          })
        );
        expect(result).toMatchObject({ type: "span", span: { spanId: "childspan0000003" } });
        // The parent read names its run; the read by spanId and by parentSpanId name none.
        expect(seen.findRun).toEqual([undefined, environment.id]);
        expect(seen.findRuns).toEqual([environment.id]);
        // Only the run's own environment's child runs are listed.
        expect(
          (
            result as { span: { triggeredRuns: Array<{ friendlyId: string }> } }
          ).span.triggeredRuns.map((r) => r.friendlyId)
        ).toEqual(["run_span_ctx_child"]);
      } finally {
        await Promise.all([
          (repository as any)._flushScheduler.shutdown(),
          (repository as any)._llmMetricsFlushScheduler.shutdown(),
          (repository as any)._otlpMetricsFlushScheduler.shutdown(),
        ]);
      }
    }
  );
});
