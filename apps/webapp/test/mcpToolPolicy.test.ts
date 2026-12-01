import { postgresTest } from "@internal/testcontainers";
import { PrismaClient } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { describe, expect } from "vitest";
import {
  getToolConfirmationMode,
  listToolConfirmationModes,
  setToolConfirmationMode,
  setToolConfirmationModes,
} from "~/mcp/policy/toolPolicy.server";
import {
  createTestOrgProjectWithMember,
  createTestUser,
} from "./fixtures/environmentVariablesFixtures";

const TOOL = "cancel_run";
const CONFLICT = { ok: false, reason: "conflict" };

async function untilBlockedBy(prisma: PrismaClient, pid: number) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiting > 0) return;
    await setTimeout(20);
  }
  throw new Error("the second write never waited on the rival insert");
}

// The backend blocked by `pid`, once there is one.
async function blockedBy(prisma: PrismaClient, pid: number) {
  await untilBlockedBy(prisma, pid);
  const [{ blocked }] = await prisma.$queryRaw<[{ blocked: number }]>`
    SELECT pid AS blocked FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
  return blocked;
}

// Settles once the promise has settled or some backend waits on `pid`.
async function settledOrBlockingOn(prisma: PrismaClient, promise: Promise<unknown>, pid: number) {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (settled) return;
    const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if (waiting > 0) return;
    await setTimeout(20);
  }
  throw new Error("the second area save neither finished nor waited");
}

const revisionOf = async (prisma: PrismaClient, organizationId: string) =>
  (await listToolConfirmationModes(organizationId, prisma)).get(TOOL)?.updatedAt ?? null;

describe("MCP tool confirmation policy", () => {
  postgresTest("no row reads as ask and lists nothing", async ({ prisma }) => {
    const { organization } = await createTestOrgProjectWithMember(prisma);

    expect(await getToolConfirmationMode(organization.id, TOOL, prisma)).toBe("ask");
    expect((await listToolConfirmationModes(organization.id, prisma)).size).toBe(0);
  });

  postgresTest("switches ask to skip and back, recording who", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const key = { organizationId: organization.id, tool: TOOL, userId: user.id, revision: null };

    expect(await setToolConfirmationMode({ ...key, from: "ask", to: "skip" }, prisma)).toEqual({
      ok: true,
    });
    expect(await getToolConfirmationMode(organization.id, TOOL, prisma)).toBe("skip");
    expect((await listToolConfirmationModes(organization.id, prisma)).get(TOOL)).toMatchObject({
      mode: "skip",
      updatedById: user.id,
    });

    expect(
      await setToolConfirmationMode(
        { ...key, from: "skip", to: "ask", revision: await revisionOf(prisma, organization.id) },
        prisma
      )
    ).toEqual({
      ok: true,
    });
    expect(await getToolConfirmationMode(organization.id, TOOL, prisma)).toBe("ask");
  });

  postgresTest("a stale from is a conflict and changes nothing", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const key = { organizationId: organization.id, tool: TOOL, userId: user.id, revision: null };

    expect(await setToolConfirmationMode({ ...key, from: "skip", to: "ask" }, prisma)).toEqual({
      ok: false,
      reason: "conflict",
    });
    await setToolConfirmationMode({ ...key, from: "ask", to: "skip" }, prisma);
    expect(await setToolConfirmationMode({ ...key, from: "ask", to: "skip" }, prisma)).toEqual({
      ok: false,
      reason: "conflict",
    });
    expect(await getToolConfirmationMode(organization.id, TOOL, prisma)).toBe("skip");
  });

  postgresTest("a change based on an older revision is a conflict", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const key = { organizationId: organization.id, tool: TOOL, userId: user.id };
    const flip = async (from: "ask" | "skip", to: "ask" | "skip") =>
      setToolConfirmationMode(
        { ...key, from, to, revision: await revisionOf(prisma, organization.id) },
        prisma
      );
    const rendered = new Date("2020-01-01T00:00:00.000Z");
    await prisma.mcpToolPolicy.create({
      data: { organizationId: organization.id, toolName: TOOL, mode: "ASK", updatedAt: rendered },
    });
    // Someone turns skip on and back off after the page rendered.
    expect([await flip("ask", "skip"), await flip("skip", "ask")]).toEqual([
      { ok: true },
      { ok: true },
    ]);

    expect({
      staleRevision: await setToolConfirmationMode(
        { ...key, from: "ask", to: "skip", revision: rendered },
        prisma
      ),
      noRowSeen: await setToolConfirmationMode(
        { ...key, from: "ask", to: "skip", revision: null },
        prisma
      ),
      mode: await getToolConfirmationMode(organization.id, TOOL, prisma),
    }).toEqual({ staleRevision: CONFLICT, noRowSeen: CONFLICT, mode: "ask" });
  });

  postgresTest("of two concurrent ask to skip switches only the first wins", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const rivalUser = await createTestUser(prisma);
    const input = {
      organizationId: organization.id,
      tool: TOOL,
      from: "ask",
      to: "skip",
      revision: null,
    } as const;

    const started = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const rival = prisma.$transaction(
      async (tx) => {
        const result = await setToolConfirmationMode({ ...input, userId: rivalUser.id }, tx);
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        started.resolve(pid);
        await release.promise;
        return result;
      },
      { timeout: 30_000 }
    );

    const pid = await started.promise;
    const second = setToolConfirmationMode({ ...input, userId: user.id }, prisma);
    await untilBlockedBy(prisma, pid);
    release.resolve();

    expect(await rival).toEqual({ ok: true });
    expect(await second).toEqual({ ok: false, reason: "conflict" });
    const rows = await prisma.mcpToolPolicy.findMany({
      where: { organizationId: organization.id },
    });
    expect(rows).toMatchObject([{ mode: "SKIP", updatedById: rivalUser.id }]);
  });

  postgresTest("organizations do not see or affect each other", async ({ prisma }) => {
    const a = await createTestOrgProjectWithMember(prisma);
    const b = await createTestOrgProjectWithMember(prisma);

    await setToolConfirmationMode(
      {
        organizationId: a.organization.id,
        tool: TOOL,
        from: "ask",
        to: "skip",
        userId: a.user.id,
        revision: null,
      },
      prisma
    );

    expect(await getToolConfirmationMode(b.organization.id, TOOL, prisma)).toBe("ask");
    expect((await listToolConfirmationModes(b.organization.id, prisma)).size).toBe(0);
    expect(
      await setToolConfirmationMode(
        {
          organizationId: b.organization.id,
          tool: TOOL,
          from: "ask",
          to: "skip",
          userId: b.user.id,
          revision: null,
        },
        prisma
      )
    ).toEqual({ ok: true });
  });

  postgresTest(
    "deleting the user keeps the row; deleting the org removes it",
    async ({ prisma }) => {
      const { organization } = await createTestOrgProjectWithMember(prisma);
      const editor = await createTestUser(prisma);
      await setToolConfirmationMode(
        {
          organizationId: organization.id,
          tool: TOOL,
          from: "ask",
          to: "skip",
          userId: editor.id,
          revision: null,
        },
        prisma
      );

      await prisma.user.delete({ where: { id: editor.id } });
      expect((await listToolConfirmationModes(organization.id, prisma)).get(TOOL)).toMatchObject({
        mode: "skip",
        updatedById: null,
      });

      await prisma.organization.delete({ where: { id: organization.id } });
      expect(await prisma.mcpToolPolicy.count({ where: { organizationId: organization.id } })).toBe(
        0
      );
    }
  );

  postgresTest("get throws when the database is unreachable", async () => {
    const unreachable = new PrismaClient({
      datasources: { db: { url: "postgresql://x:x@127.0.0.1:1/x" } },
    });
    try {
      await expect(getToolConfirmationMode("org", TOOL, unreachable)).rejects.toThrow();
    } finally {
      await unreachable.$disconnect();
    }
  });

  postgresTest(
    "of two overlapping area saves with opposite sides only one wins",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const rivalUser = await createTestUser(prisma);
      const stored = (toolName: string, mode: "ASK" | "SKIP") =>
        prisma.mcpToolPolicy.create({
          data: { organizationId: organization.id, toolName, mode, updatedById: user.id },
        });
      const x = await stored("tool_x", "ASK");
      const y = await stored("tool_y", "SKIP");
      const tools = [
        { tool: "tool_x", revision: x.updatedAt },
        { tool: "tool_y", revision: y.updatedAt },
      ];

      const started = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "McpToolPolicy" WHERE "id" = ${x.id} FOR UPDATE`;
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          started.resolve(pid);
          await release.promise;
        },
        { timeout: 30_000 }
      );
      const holderPid = await started.promise;

      const toSkip = setToolConfirmationModes(
        { organizationId: organization.id, tools, to: "skip", userId: user.id },
        prisma
      );
      const toSkipPid = await blockedBy(prisma, holderPid);
      const toAsk = setToolConfirmationModes(
        { organizationId: organization.id, tools, to: "ask", userId: rivalUser.id },
        prisma
      );
      await settledOrBlockingOn(prisma, toAsk, toSkipPid);
      release.resolve();
      await holder;

      const results = [await toSkip, await toAsk];
      const modes = await listToolConfirmationModes(organization.id, prisma);
      expect({
        results,
        modes: [modes.get("tool_x")?.mode, modes.get("tool_y")?.mode],
      }).toEqual({
        results: [{ ok: true, changed: ["tool_x"] }, CONFLICT],
        modes: ["skip", "skip"],
      });
    }
  );

  postgresTest(
    "an area save refuses a row deleted since the page showed it",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const row = await prisma.mcpToolPolicy.create({
        data: { organizationId: organization.id, toolName: TOOL, mode: "SKIP" },
      });
      await prisma.mcpToolPolicy.delete({ where: { id: row.id } });

      const result = await setToolConfirmationModes(
        {
          organizationId: organization.id,
          tools: [{ tool: TOOL, revision: row.updatedAt }],
          to: "ask",
          userId: user.id,
        },
        prisma
      );

      expect(result).toEqual(CONFLICT);
      expect((await listToolConfirmationModes(organization.id, prisma)).size).toBe(0);
    }
  );

  postgresTest("a row save waits for an area save that is writing", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const rivalUser = await createTestUser(prisma);
    const stored = (toolName: string, mode: "ASK" | "SKIP") =>
      prisma.mcpToolPolicy.create({
        data: { organizationId: organization.id, toolName, mode, updatedById: user.id },
      });
    const x = await stored("tool_x", "ASK");
    const y = await stored("tool_y", "SKIP");

    const started = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "McpToolPolicy" WHERE "id" = ${x.id} FOR UPDATE`;
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        started.resolve(pid);
        await release.promise;
      },
      { timeout: 30_000 }
    );
    const holderPid = await started.promise;

    const area = setToolConfirmationModes(
      {
        organizationId: organization.id,
        tools: [
          { tool: "tool_x", revision: x.updatedAt },
          { tool: "tool_y", revision: y.updatedAt },
        ],
        to: "skip",
        userId: user.id,
      },
      prisma
    );
    const areaPid = await blockedBy(prisma, holderPid);
    let rowSaved = false;
    const row = setToolConfirmationMode(
      {
        organizationId: organization.id,
        tool: "tool_y",
        from: "skip",
        to: "ask",
        revision: y.updatedAt,
        userId: rivalUser.id,
      },
      prisma
    ).then((result) => {
      rowSaved = true;
      return result;
    });
    await settledOrBlockingOn(prisma, row, areaPid);
    const savedWhileAreaWrote = rowSaved;
    release.resolve();
    await holder;
    const results = { area: await area, row: await row };

    const modes = await listToolConfirmationModes(organization.id, prisma);
    expect({
      savedWhileAreaWrote,
      ...results,
      modes: [modes.get("tool_x")?.mode, modes.get("tool_y")?.mode],
    }).toEqual({
      savedWhileAreaWrote: false,
      area: { ok: true, changed: ["tool_x"] },
      row: { ok: true },
      modes: ["skip", "ask"],
    });
  });

  postgresTest(
    "an area save conflicts with a row save that got there first",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const rivalUser = await createTestUser(prisma);
      const stored = (toolName: string, mode: "ASK" | "SKIP") =>
        prisma.mcpToolPolicy.create({
          data: { organizationId: organization.id, toolName, mode, updatedById: user.id },
        });
      const x = await stored("tool_x", "ASK");
      const y = await stored("tool_y", "SKIP");

      const started = Promise.withResolvers<number>();
      const release = Promise.withResolvers<void>();
      const row = prisma.$transaction(
        async (tx) => {
          const result = await setToolConfirmationMode(
            {
              organizationId: organization.id,
              tool: "tool_y",
              from: "skip",
              to: "ask",
              revision: y.updatedAt,
              userId: rivalUser.id,
            },
            tx
          );
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          started.resolve(pid);
          await release.promise;
          return result;
        },
        { timeout: 30_000 }
      );
      const rowPid = await started.promise;

      const area = setToolConfirmationModes(
        {
          organizationId: organization.id,
          tools: [
            { tool: "tool_x", revision: x.updatedAt },
            { tool: "tool_y", revision: y.updatedAt },
          ],
          to: "skip",
          userId: user.id,
        },
        prisma
      );
      await settledOrBlockingOn(prisma, area, rowPid);
      release.resolve();
      const results = { row: await row, area: await area };

      const modes = await listToolConfirmationModes(organization.id, prisma);
      expect({
        ...results,
        modes: [modes.get("tool_x")?.mode, modes.get("tool_y")?.mode],
      }).toEqual({
        row: { ok: true },
        area: CONFLICT,
        modes: ["ask", "ask"],
      });
    }
  );
});
