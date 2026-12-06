import { describe, expect, it, vi } from "vitest";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));
vi.mock("~/env.server", () => ({
  env: {
    EVENTS_BATCH_SIZE: 1,
    EVENTS_BATCH_INTERVAL: 1000,
    EVENTS_DEFAULT_LOG_RETENTION: 1,
    TASK_EVENT_PARTITIONING_ENABLED: "0",
    TASK_EVENT_PARTITIONED_WINDOW_IN_SECONDS: 60,
  },
}));

const { EventRepository } = await import("~/v3/eventRepository/eventRepository.server");

function repositoryWith(
  findMany: (args: { where: Record<string, unknown> }) => Promise<unknown[]>
) {
  const client = { taskEvent: { findMany } } as never;
  return new EventRepository(client, client, {
    batchSize: 1,
    batchInterval: 1000,
    retentionInDays: 1,
  } as never);
}

describe("EventRepository.getSpan", () => {
  it("looks the span up within the given trace", async () => {
    const wheres: Record<string, unknown>[] = [];
    const repository = repositoryWith(async ({ where }) => {
      wheres.push(where);
      return [];
    });

    const span = await repository.getSpan(
      "taskEvent",
      "env_1",
      "span_1",
      "trace_1",
      new Date("2026-01-01T00:00:00Z")
    );

    expect(span).toBeUndefined();
    expect(wheres).toEqual([
      expect.objectContaining({ spanId: "span_1", traceId: "trace_1", environmentId: "env_1" }),
    ]);
  });
});
