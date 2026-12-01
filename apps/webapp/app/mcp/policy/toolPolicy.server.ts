import { $transaction, prisma, type PrismaClientOrTransaction } from "~/db.server";

export type McpConfirmationMode = "ask" | "skip";

type StoredMode = "ASK" | "SKIP";

const toStored = (mode: McpConfirmationMode): StoredMode => (mode === "skip" ? "SKIP" : "ASK");
const fromStored = (mode: StoredMode): McpConfirmationMode => (mode === "SKIP" ? "skip" : "ask");

export async function getToolConfirmationMode(
  organizationId: string,
  tool: string,
  db: PrismaClientOrTransaction = prisma
): Promise<McpConfirmationMode> {
  const row = await db.mcpToolPolicy.findFirst({
    where: { organizationId, toolName: tool },
    select: { mode: true },
  });
  return row ? fromStored(row.mode) : "ask";
}

export async function listToolConfirmationModes(
  organizationId: string,
  db: PrismaClientOrTransaction = prisma
): Promise<
  Map<string, { mode: McpConfirmationMode; updatedAt: Date; updatedById: string | null }>
> {
  const rows = await db.mcpToolPolicy.findMany({
    where: { organizationId },
    select: { toolName: true, mode: true, updatedAt: true, updatedById: true },
  });
  return new Map(
    rows.map((row) => [
      row.toolName,
      { mode: fromStored(row.mode), updatedAt: row.updatedAt, updatedById: row.updatedById },
    ])
  );
}

export async function setToolConfirmationMode(
  i: {
    organizationId: string;
    tool: string;
    from: McpConfirmationMode;
    to: McpConfirmationMode;
    /** The `updatedAt` the caller saw, or null when it saw no stored row. */
    revision: Date | null;
    userId: string;
  },
  db: PrismaClientOrTransaction = prisma
): Promise<{ ok: true } | { ok: false; reason: "conflict" }> {
  const ok = { ok: true } as const;
  const conflict = { ok: false, reason: "conflict" } as const;

  if (i.from === i.to) {
    return (await getToolConfirmationMode(i.organizationId, i.tool, db)) === i.from ? ok : conflict;
  }

  if (i.revision === null && i.from !== "ask") return conflict;

  const key = { organizationId: i.organizationId, toolName: i.tool };
  const data = { mode: toStored(i.to), updatedById: i.userId };
  const revision = i.revision;

  const written = await $transaction(db, "mcp.setToolConfirmationMode", async (tx) => {
    await lockOrganizationToolPolicy(tx, i.organizationId);
    return revision === null
      ? // A rival insert holds the unique key until it commits; then this one is skipped.
        await tx.mcpToolPolicy.createMany({ data: [{ ...key, ...data }], skipDuplicates: true })
      : await tx.mcpToolPolicy.updateMany({
          where: { ...key, mode: toStored(i.from), updatedAt: revision },
          data,
        });
  });
  return written?.count === 1 ? ok : conflict;
}

/** Changes to one organization's tool confirmations take this lock and so run one at a time. */
function lockOrganizationToolPolicy(tx: PrismaClientOrTransaction, organizationId: string) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-tool-policy:${organizationId}`}, 0))`;
}

const ROLLBACK = Symbol("conflict");

/**
 * Sets every given tool to `to` in one transaction. Each tool carries the `updatedAt` the caller
 * saw (null: no stored row); if any differs, nothing is written. Tools already on `to` are left
 * as they are, so their last change keeps its author.
 */
export async function setToolConfirmationModes(
  i: {
    organizationId: string;
    tools: { tool: string; revision: Date | null }[];
    to: McpConfirmationMode;
    userId: string;
  },
  db: PrismaClientOrTransaction = prisma
): Promise<{ ok: true; changed: string[] } | { ok: false; reason: "conflict" }> {
  const data = { mode: toStored(i.to), updatedById: i.userId };
  try {
    const changed = await $transaction(db, "mcp.setToolConfirmationModes", async (tx) => {
      await lockOrganizationToolPolicy(tx, i.organizationId);
      const stored = await tx.mcpToolPolicy.findMany({
        where: {
          organizationId: i.organizationId,
          // oxlint-disable-next-line trigger-prisma/no-unbounded-list-filter -- the write tools of one area
          toolName: { in: i.tools.map((t) => t.tool) },
        },
        select: { toolName: true, mode: true, updatedAt: true },
      });
      const rows = new Map(stored.map((row) => [row.toolName, row]));

      const stale = i.tools.some(
        ({ tool, revision }) =>
          (rows.get(tool)?.updatedAt.getTime() ?? null) !== (revision?.getTime() ?? null)
      );
      if (stale) throw ROLLBACK;
      const pending = i.tools.filter(
        ({ tool }) => fromStored(rows.get(tool)?.mode ?? "ASK") !== i.to
      );

      for (const { tool, revision } of pending) {
        const key = { organizationId: i.organizationId, toolName: tool };
        const result =
          revision === null
            ? await tx.mcpToolPolicy.createMany({
                data: [{ ...key, ...data }],
                skipDuplicates: true,
              })
            : await tx.mcpToolPolicy.updateMany({ where: { ...key, updatedAt: revision }, data });
        if (result.count !== 1) throw ROLLBACK;
      }
      return pending.map(({ tool }) => tool);
    });
    return { ok: true, changed: changed ?? [] };
  } catch (error) {
    if (error === ROLLBACK) return { ok: false, reason: "conflict" };
    throw error;
  }
}
