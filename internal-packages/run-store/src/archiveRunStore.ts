// The run store over the completed-run archive table.
//
// It serves a completed run by id, the id-less reads that find one, and the four changes a completed
// run still receives, by running the run-ops store's own statements over the archive's clients: the
// archive table has today's run columns under today's names, so the same statements answer the same
// way. Every other member, and every read that asks for a related record (the archive row has no
// relation), rejects before any statement is sent. It reads no flag: an archived run is a row of
// the archive table, and it is served whatever any setting says.

import { Prisma, type PrismaClientOrTransaction, type TaskRun } from "@trigger.dev/database";
import { DelegatingRunStore } from "./delegatingRunStore.js";
import { PostgresRunStore, type RunOpsCapableClient } from "./PostgresRunStore.js";
import { RUN_STORE_METHOD_NAMES } from "./runStoreMethodNames.js";
import type { ClearIdempotencyKeyInput, ReadClient } from "./types.js";

export class ArchiveOperationNotSupportedError extends Error {
  readonly operation: string;
  readonly relation?: string;

  constructor(operation: string, relation?: string) {
    super(
      relation === undefined
        ? `The archive store does not support ${operation}`
        : `The archive store does not support ${operation} reading the related record ${relation}`
    );
    this.name = "ArchiveOperationNotSupportedError";
    this.operation = operation;
    this.relation = relation;
  }
}

export const ARCHIVE_SUPPORTED_OPERATIONS = [
  "findRun",
  "findRunOrThrow",
  "findRunOnPrimary",
  "findRuns",
  "findRunsByIds",
  "pushTags",
  "recordBulkActionMembership",
  "clearIdempotencyKey",
  "updateMetadata",
] as const satisfies readonly (typeof RUN_STORE_METHOD_NAMES)[number][];

// The two members whose interface type returns a value synchronously: they throw rather than reject.
const SYNCHRONOUS_MEMBERS: readonly string[] = ["getWaitpointKeyScope", "getWaitpointKeyScopes"];

// The archive row's own columns, beside the run model's scalar fields.
const ARCHIVE_COLUMNS: readonly string[] = ["deleteAt", "changeSequence"];
const SCALAR_FIELDS = new Set<string>([
  ...Object.values(Prisma.TaskRunScalarFieldEnum),
  ...ARCHIVE_COLUMNS,
]);

type Projection = { select?: Record<string, unknown>; include?: Record<string, unknown> };

// The first key of the projection's `select` or `include` that is not a scalar column.
function relationKey(projection: Projection | undefined): string | undefined {
  for (const part of [projection?.select, projection?.include]) {
    if (part == null) continue;
    for (const key of Object.keys(part)) {
      if (!SCALAR_FIELDS.has(key)) return key;
    }
  }
  return undefined;
}

// The projection a by-id read carries in its second argument, recognised as the base store does.
function projectionArgument(arg: unknown): Projection | undefined {
  return typeof arg === "object" && arg !== null && ("select" in arg || "include" in arg)
    ? (arg as Projection)
    : undefined;
}

export class ArchiveRunStore extends DelegatingRunStore {
  constructor(clients: { writer: RunOpsCapableClient; replica: RunOpsCapableClient }) {
    // None of the supported operations opens a transaction, so the store takes no other option.
    super(
      new PostgresRunStore({
        prisma: clients.writer,
        readOnlyPrisma: clients.replica,
        schemaVariant: "dedicated",
      })
    );
    const supported: readonly string[] = ARCHIVE_SUPPORTED_OPERATIONS;
    for (const name of RUN_STORE_METHOD_NAMES) {
      if (supported.includes(name)) continue;
      const reject = SYNCHRONOUS_MEMBERS.includes(name)
        ? () => {
            throw new ArchiveOperationNotSupportedError(name);
          }
        : () => Promise.reject(new ArchiveOperationNotSupportedError(name));
      Object.defineProperty(this, name, { value: reject, writable: true, configurable: true });
    }
  }

  // Forwards a read unchanged, unless its projection names a related record.
  #read(operation: string, projection: Projection | undefined, args: unknown[]): unknown {
    const relation = relationKey(projection);
    if (relation !== undefined) {
      return Promise.reject(new ArchiveOperationNotSupportedError(operation, relation));
    }
    const member = (this.delegate as unknown as Record<string, (...a: unknown[]) => unknown>)[
      operation
    ];
    return member.apply(this.delegate, args);
  }

  override findRun<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }> | null>;
  override findRun<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }> | null>;
  override findRun(where: Prisma.TaskRunWhereInput, client?: ReadClient): Promise<TaskRun | null>;
  override findRun(...args: unknown[]): unknown {
    return this.#read("findRun", projectionArgument(args[1]), args);
  }

  override findRunOrThrow<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>>;
  override findRunOrThrow<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }>>;
  override findRunOrThrow(where: Prisma.TaskRunWhereInput, client?: ReadClient): Promise<TaskRun>;
  override findRunOrThrow(...args: unknown[]): unknown {
    return this.#read("findRunOrThrow", projectionArgument(args[1]), args);
  }

  override findRunOnPrimary<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    args: { select: S }
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }> | null>;
  override findRunOnPrimary<I extends Prisma.TaskRunInclude>(
    where: Prisma.TaskRunWhereInput,
    args: { include: I }
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }> | null>;
  override findRunOnPrimary(where: Prisma.TaskRunWhereInput): Promise<TaskRun | null>;
  override findRunOnPrimary(...args: unknown[]): unknown {
    return this.#read("findRunOnPrimary", projectionArgument(args[1]), args);
  }

  override findRuns<S extends Prisma.TaskRunSelect>(
    args: {
      where: Prisma.TaskRunWhereInput;
      select: S;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }>[]>;
  override findRuns<I extends Prisma.TaskRunInclude>(
    args: {
      where: Prisma.TaskRunWhereInput;
      include: I;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<Prisma.TaskRunGetPayload<{ include: I }>[]>;
  override findRuns(
    args: {
      where: Prisma.TaskRunWhereInput;
      orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
      take?: number;
      skip?: number;
      cursor?: Prisma.TaskRunWhereUniqueInput;
    },
    client?: ReadClient
  ): Promise<TaskRun[]>;
  override findRuns(...args: unknown[]): unknown {
    return this.#read("findRuns", args[0] as Projection | undefined, args);
  }

  override findRunsByIds<S extends Prisma.TaskRunSelect>(
    ids: string[],
    args: { select: S },
    client?: ReadClient
  ): Promise<Map<string, Prisma.TaskRunGetPayload<{ select: S }>>>;
  override findRunsByIds<I extends Prisma.TaskRunInclude>(
    ids: string[],
    args: { include: I },
    client?: ReadClient
  ): Promise<Map<string, Prisma.TaskRunGetPayload<{ include: I }>>>;
  override findRunsByIds(ids: string[], client?: ReadClient): Promise<Map<string, TaskRun>>;
  override findRunsByIds(...args: unknown[]): unknown {
    return this.#read("findRunsByIds", projectionArgument(args[1]), args);
  }

  // The four changes drop the caller's transaction, as the routing does, so a change always runs on
  // the archive's writer.
  override recordBulkActionMembership(
    runId: string,
    bulkActionId: string,
    _tx?: PrismaClientOrTransaction
  ): Promise<void> {
    return this.delegate.recordBulkActionMembership(runId, bulkActionId);
  }

  override updateMetadata(
    runId: string,
    data: {
      metadata: string | null;
      metadataType?: string;
      metadataVersion: { increment: number };
      updatedAt: Date;
    },
    options: { expectedMetadataVersion?: number },
    _tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    return this.delegate.updateMetadata(runId, data, options);
  }

  override clearIdempotencyKey(
    params: ClearIdempotencyKeyInput,
    _tx?: PrismaClientOrTransaction
  ): Promise<{ count: number }> {
    return this.delegate.clearIdempotencyKey(params);
  }

  override pushTags(
    runId: string,
    tags: string[],
    where: { runtimeEnvironmentId: string },
    _tx?: PrismaClientOrTransaction
  ): Promise<{ updatedAt: Date }> {
    return this.delegate.pushTags(runId, tags, where);
  }
}
