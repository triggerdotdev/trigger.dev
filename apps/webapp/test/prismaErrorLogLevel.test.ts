import { postgresTest } from "@internal/testcontainers";
import { afterEach, expect, test, vi } from "vitest";
import { buildWriterClient, logPrismaErrorEvent } from "~/db.server";
import { logger } from "~/services/logger.server";
import { nestedArrays } from "./utils/contextNesting";

vi.setConfig({ testTimeout: 60_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

// Catches: a caller's too-deeply-nested JSON (answered with a 400) paging as a server error.
postgresTest(
  "logs Prisma's recursion limit at warn and other errors at error",
  async ({ postgresContainer }) => {
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    const client = buildWriterClient({
      url: postgresContainer.getConnectionUri(),
      clientType: "writer",
      eagerConnect: false,
    });
    const errorLogs = (spy: typeof warn) =>
      spy.mock.calls.filter(([message]) => message === "PrismaClient error");

    try {
      await expect(
        client.taskRun.create({ data: { context: nestedArrays(200) } as never })
      ).rejects.toThrow(/recursion limit exceeded/);
      await vi.waitFor(() => expect(errorLogs(warn)).toHaveLength(1));
      expect(errorLogs(error)).toHaveLength(0);

      await expect(client.$queryRawUnsafe("SELECT * FROM no_such_table")).rejects.toThrow();
      await vi.waitFor(() => expect(errorLogs(error)).toHaveLength(1));
      expect(errorLogs(warn)).toHaveLength(1);
    } finally {
      await client.$disconnect();
    }
  }
);

// Catches: Prisma's serializer overflowing the stack on a caller's JSON nested a few thousand levels
// (answered with a 400) logged at error, so each such request reached the error tracker.
test("logs Prisma's stack overflow on a deep JSON argument at warn", () => {
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const fields = { clientType: "writer", event: { target: "session.create" } };

  logPrismaErrorEvent("PrismaClient error", "Maximum call stack size exceeded", fields);
  expect(warn).toHaveBeenCalledWith("PrismaClient error", fields);
  expect(error).not.toHaveBeenCalled();

  // Only that exact message, as the route's check matches it: a longer one stays at error.
  logPrismaErrorEvent("PrismaClient error", "In a hook: Maximum call stack size exceeded", fields);
  expect(error).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledTimes(1);
});

// Catches: a caller's NUL character or lone surrogate (answered with a 400) logged at error, so
// each such request reached the error tracker as a database failure.
postgresTest(
  "logs a NUL or a lone surrogate the database refuses at warn",
  async ({ postgresContainer }) => {
    const warn = vi.spyOn(logger, "warn");
    const error = vi.spyOn(logger, "error");
    const client = buildWriterClient({
      url: postgresContainer.getConnectionUri(),
      clientType: "writer",
      eagerConnect: false,
    });
    const errorLogs = (spy: typeof warn) =>
      spy.mock.calls.filter(([message]) => message === "PrismaClient error");

    try {
      await expect(
        client.secretStore.create({ data: { key: "nul", value: { a: "\u0000" } } })
      ).rejects.toThrow(/22P05/);
      await expect(
        client.secretStore.create({ data: { key: "a\u0000b", value: {} } })
      ).rejects.toThrow(/22021/);
      await expect(
        client.secretStore.create({ data: { key: "lone", value: { a: "\ud800" } } })
      ).rejects.toThrow(/hex escape/);
      await vi.waitFor(() => expect(errorLogs(warn).length).toBeGreaterThanOrEqual(3));
      expect(errorLogs(error)).toHaveLength(0);
      expect(error).not.toHaveBeenCalled();
      // The client still works. Prisma's $disconnect rethrows a lone surrogate refusal when it was
      // the client's last request, so this also lets the test disconnect.
      expect(await client.secretStore.count()).toBe(0);
    } finally {
      await client.$disconnect();
    }
  }
);
