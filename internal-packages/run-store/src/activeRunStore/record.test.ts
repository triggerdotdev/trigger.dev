import type { Prisma, TaskRun } from "@trigger.dev/database";
import { describe, expect, it } from "vitest";
import {
  edgeRunOpsRow,
  fullRunOpsRow,
  minimalCreateRunData,
} from "../testFixtures/activeRunFixtures.js";
import type { CreateRunData } from "../types.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  ACTIVE_RUN_COLUMNS,
  activeRunRecordFromCreate,
  decodeActiveRunRecord,
  encodeActiveRunRecord,
  matchesActiveRunWhere,
  projectActiveRun,
} from "./record.js";

const RUN = "run_record_full";
const NOW = new Date("2026-04-02T03:04:05.678Z");
const COLUMNS = Object.keys(ACTIVE_RUN_COLUMNS) as Array<keyof TaskRun>;

// The nullable columns: those the edge row leaves null, and those it sets to an edge value.
const NULLABLE_COLUMNS = [
  ...COLUMNS.filter((column) => edgeRunOpsRow(RUN)[column] === null),
  ...(["statusReason", "concurrencyKey", "attemptNumber", "maxAttempts"] as const),
  ...(["maxDurationInSeconds", "delayUntil", "context", "traceContext"] as const),
  ...(["lockedRetryConfig", "gates"] as const),
];

function everyNullableNull(row: TaskRun): TaskRun {
  return { ...row, ...Object.fromEntries(NULLABLE_COLUMNS.map((column) => [column, null])) };
}

function createData(overrides: Record<string, unknown>): CreateRunData {
  return { ...minimalCreateRunData("run_record_refused"), ...overrides } as CreateRunData;
}

type Case = { name: string } & (
  | { kind: "roundTrip"; row: TaskRun; readBack?: TaskRun }
  | { kind: "stored"; data: CreateRunData; column: keyof TaskRun; readBack: unknown }
  | { kind: "refused"; data: CreateRunData; column: string }
  | { kind: "unsupported"; call: () => unknown; operation: string; detail: string }
  | { kind: "projection"; args: { select?: object; include?: object }; expected: object }
  | { kind: "filter"; where: Prisma.TaskRunWhereInput; expected: boolean; row?: TaskRun }
);

// The expected projections, filter answers, refusals and stored values are the run-ops Postgres
// store's, as recorded for the same values.
const narrowed = { id: RUN, status: "COMPLETED_SUCCESSFULLY", taskIdentifier: "full-task" };
const cases: Case[] = [
  { name: "full row round trip", kind: "roundTrip", row: fullRunOpsRow(RUN) },
  {
    name: "edge row round trip",
    kind: "roundTrip",
    row: edgeRunOpsRow(RUN),
    readBack: { ...edgeRunOpsRow(RUN), costInCents: 0.3 },
  },
  ...(
    [
      ["costInCents", 123456.78901234567, 123456.7890123457],
      ["costInCents", 0.1 + 0.2, 0.3],
      ["maxDurationInSeconds", 1.5, 1],
      ["maxDurationInSeconds", 2.5, 2],
      ["maxDurationInSeconds", -1.5, -1],
      ["maxDurationInSeconds", 1.6, 1],
      ["maxDurationInSeconds", -0.5, 0],
      ["maxDurationInSeconds", 2147483647.9, 2147483647],
      ["maxDurationInSeconds", -2147483648.9, -2147483648],
      ["maxDurationInSeconds", NaN, null],
      ["maxDurationInSeconds", Infinity, null],
      ["depth", -0.5, 0],
      ["delayUntil", new Date("0000-01-01T00:00:00.000Z"), new Date("0000-01-01T00:00:00.000Z")],
      ["delayUntil", new Date("0001-01-01T00:00:00.000Z"), new Date("0001-01-01T00:00:00.000Z")],
      ["workerQueue", undefined, "main"],
      ["taskIdentifier", "a\ud83d\ude00", "a\ud83d\ude00"],
      ["runTags", ["a\ud83d\ude00"], ["a\ud83d\ude00"]],
      ["updatedAt", new Date("2026-03-01T10:00:00.103Z"), new Date("2026-03-01T10:00:00.103Z")],
    ] as const
  ).map(([column, value, readBack]): Case => ({
    name: `${column} ${value instanceof Date ? value.toISOString() : String(value)} reads back as ${readBack instanceof Date ? readBack.toISOString() : String(readBack)}`,
    kind: "stored",
    data: createData({ [column]: value }),
    column,
    readBack,
  })),
  // A Json number as the run-ops write stores it, recorded through the run-ops Postgres store for
  // each value at four paths: kept when its JSON text is an integer that fits a signed 64-bit
  // integer, otherwise rounded to 16 significant digits. Both sides of that bound are here. A value
  // a literal cannot hold exactly is given as its text.
  ...(
    [
      [0.30000000000000004, 0.3],
      [1.0000000000000002, 1],
      [123456789.12345679, 123456789.1234568],
      [0.7999999999999999, 0.7999999999999999],
      [0.123456789012345, 0.123456789012345],
      [Number("12345678901234567"), 12345678901234568],
      [Number("-12345678901234567"), -12345678901234568],
      [Number("9007199254740993"), 9007199254740992],
      [4611686018427387400, 4611686018427387400],
      [-4611686018427387400, -4611686018427387400],
      [10000000000000002000, 10000000000000000000],
      [-10000000000000002000, -10000000000000000000],
      [Number("12345678901234567890"), 12345678901234570000],
      [Number("-12345678901234567890"), -12345678901234570000],
      [Number("123456789012345678901"), 123456789012345700000],
      [1e21, 1e21],
      [1.5e-7, 1.5e-7],
      [5e-324, 5e-324],
      [-0.30000000000000004, -0.3],
      [-0, 0],
      ["0.30000000000000004", "0.30000000000000004"],
    ] as const
  ).map(([value, readBack]): Case => {
    const at = (v: unknown) => ({ top: v, twoDeep: { b: { c: v } }, inArray: [v], nested: [[v]] });
    return {
      name: `annotations ${JSON.stringify(value)} reads back as ${JSON.stringify(readBack)} at every depth`,
      kind: "stored",
      data: createData({ annotations: at(value) }),
      column: "annotations",
      readBack: at(readBack),
    };
  }),
  {
    name: "annotations that are the number 0.30000000000000004 read back as 0.3",
    kind: "stored",
    data: createData({ annotations: 0.30000000000000004 }),
    column: "annotations",
    readBack: 0.3,
  },
  {
    name: "a runTags element that looks like a number reads back unchanged",
    kind: "stored",
    data: createData({ runTags: ["0.30000000000000004"] }),
    column: "runTags",
    readBack: ["0.30000000000000004"],
  },
  {
    name: "every nullable column null round trip",
    kind: "roundTrip",
    row: everyNullableNull(fullRunOpsRow(RUN)),
  },
  {
    name: "create record round trip",
    kind: "roundTrip",
    row: activeRunRecordFromCreate(minimalCreateRunData("run_record_minimal"), NOW),
  },
  {
    name: "create refuses a key that is not a column",
    kind: "unsupported",
    call: () => activeRunRecordFromCreate(createData({ notAColumn: "x" }), NOW),
    operation: "createRun",
    detail: "notAColumn",
  },
  {
    name: "payload with U+0000",
    kind: "refused",
    data: createData({ payload: '{"a":"x\u0000y"}' }),
    column: "payload",
  },
  {
    name: "context string value with U+0000",
    kind: "refused",
    data: createData({ context: { note: "a\u0000b" } }),
    column: "context",
  },
  {
    name: "maxDurationInSeconds above the Int range",
    kind: "refused",
    data: createData({ maxDurationInSeconds: 2_147_483_648 }),
    column: "maxDurationInSeconds",
  },
  {
    name: "invalid createdAt",
    kind: "refused",
    data: createData({ createdAt: new Date(NaN) }),
    column: "createdAt",
  },
  {
    name: "delayUntil in the year 10000",
    kind: "refused",
    data: createData({ delayUntil: new Date("+010000-01-01T00:00:00.000Z") }),
    column: "delayUntil",
  },
  {
    name: "delayUntil before the year 1",
    kind: "refused",
    data: createData({ delayUntil: new Date("-000001-01-01T00:00:00.000Z") }),
    column: "delayUntil",
  },
  {
    name: "idempotencyKeyOptions with an unpaired surrogate",
    kind: "refused",
    data: createData({ idempotencyKeyOptions: { key: "a\ud800", scope: "run" } }),
    column: "idempotencyKeyOptions",
  },
  ...(
    [
      ["context", { "k\u0000": 1 }, "a Json key with U+0000"],
      ["context", { list: [["a\u0000"]] }, "U+0000 inside a Json array"],
      ["idempotencyKeyOptions", { key: "a\udc00", scope: "run" }, "a Json lone low surrogate"],
      ["runTags", ["ok", "a\u0000"], "a list element with U+0000"],
      ["runTags", ["\udc00"], "a list element lone low surrogate"],
      ["taskIdentifier", "a\ud800", "a string unpaired high surrogate"],
      ["taskIdentifier", "a\udc00b", "a string lone low surrogate"],
      ["maxDurationInSeconds", -2_147_483_649, "below the Int range"],
      ...(["number", "usageDurationMs", "priorityMs", "depth", "metadataVersion"] as const).flatMap(
        (column) =>
          [NaN, -Infinity].map(
            (value) => [column, value, `${value} in a non-nullable Int`] as const
          )
      ),
      ["costInCents", Number.MAX_VALUE, "a Float that rounds to Infinity"],
      ["costInCents", NaN, "a NaN Float"],
    ] as const
  ).map(([column, value, what]): Case => ({
    name: `${column}: ${what}`,
    kind: "refused",
    data: createData({ [column]: value }),
    column,
  })),
  { name: "no projection", kind: "projection", args: {}, expected: fullRunOpsRow(RUN) },
  {
    name: "select every column",
    kind: "projection",
    args: { select: Object.fromEntries(COLUMNS.map((column) => [column, true])) },
    expected: fullRunOpsRow(RUN),
  },
  {
    name: "narrowed select adds id",
    kind: "projection",
    args: { select: { status: true, taskIdentifier: true, runtimeEnvironmentId: true } },
    expected: { ...narrowed, runtimeEnvironmentId: `env_full_${RUN}` },
  },
  {
    name: "select with a false column",
    kind: "projection",
    args: { select: { status: false, id: true } },
    expected: { id: RUN },
  },
  {
    name: "include associatedWaitpoint",
    kind: "projection",
    args: { include: { associatedWaitpoint: true } },
    expected: { ...fullRunOpsRow(RUN), associatedWaitpoint: null },
  },
  {
    name: "select associatedWaitpoint",
    kind: "projection",
    args: { select: { id: true, associatedWaitpoint: true } },
    expected: { id: RUN, associatedWaitpoint: null },
  },
  {
    name: "select associatedWaitpoint false",
    kind: "projection",
    args: { select: { id: true, associatedWaitpoint: false } },
    expected: { id: RUN, associatedWaitpoint: null },
  },
  {
    name: "select a control-plane relation",
    kind: "unsupported",
    call: () =>
      projectActiveRun(fullRunOpsRow(RUN), { select: { runtimeEnvironment: true } }, "findRun"),
    operation: "findRun",
    detail: "select.runtimeEnvironment",
  },
  {
    name: "include a run-ops relation",
    kind: "unsupported",
    call: () =>
      projectActiveRun(fullRunOpsRow(RUN), { include: { parentTaskRun: true } }, "findRun"),
    operation: "findRun",
    detail: "include.parentTaskRun",
  },
  { name: "where id", kind: "filter", where: { id: RUN }, expected: true },
  {
    name: "where id and friendlyId",
    kind: "filter",
    where: { id: RUN, friendlyId: `run_full_${RUN}` },
    expected: true,
  },
  {
    name: "where matching environment",
    kind: "filter",
    where: { id: RUN, runtimeEnvironmentId: `env_full_${RUN}` },
    expected: true,
  },
  {
    name: "where another environment",
    kind: "filter",
    where: { id: RUN, runtimeEnvironmentId: "env_other" },
    expected: false,
  },
  {
    name: "where status in a list holding it",
    kind: "filter",
    where: { id: RUN, status: { in: ["COMPLETED_SUCCESSFULLY", "PENDING"] } },
    expected: true,
  },
  {
    name: "where status in a list without it",
    kind: "filter",
    where: { id: RUN, status: { in: ["PENDING"] } },
    expected: false,
  },
  { name: "where id equals", kind: "filter", where: { id: { equals: RUN } }, expected: true },
  {
    name: "where completedAt null",
    kind: "filter",
    where: { id: RUN, completedAt: null },
    expected: false,
  },
  {
    name: "where delayUntil its date",
    kind: "filter",
    where: { id: RUN, delayUntil: new Date("2026-03-01T10:00:00.108Z") },
    expected: true,
  },
  {
    name: "where context equals it with its keys reordered",
    kind: "filter",
    where: { id: RUN, context: { equals: { flags: [1, 2], organization: { slug: "acme" } } } },
    expected: true,
  },
  {
    name: "where context equals it with an array reordered",
    kind: "filter",
    where: { id: RUN, context: { equals: { organization: { slug: "acme" }, flags: [2, 1] } } },
    expected: false,
  },
  {
    name: "where context equals a subset of its keys",
    kind: "filter",
    where: { id: RUN, context: { equals: { organization: { slug: "acme" } } } },
    expected: false,
  },
  {
    name: "where delayUntil its date as an ISO string",
    kind: "filter",
    where: { id: RUN, delayUntil: "2026-03-01T10:00:00.108Z" },
    expected: true,
  },
  {
    name: "where delayUntil equals its instant as an ISO string with an offset",
    kind: "filter",
    where: { id: RUN, delayUntil: { equals: "2026-03-01T11:00:00.108+01:00" } },
    expected: true,
  },
  {
    name: "where delayUntil equals its instant as an ISO string with a microsecond past it",
    kind: "filter",
    where: { id: RUN, delayUntil: { equals: "2026-03-01T10:00:00.108123Z" } },
    expected: false,
  },
  {
    name: "where delayUntil in a list holding its instant with a microsecond past it",
    kind: "filter",
    where: { id: RUN, delayUntil: { in: ["2026-03-01T10:00:00.108001Z"] } },
    expected: false,
  },
  {
    name: "where delayUntil equals its instant as an ISO string with zero microseconds",
    kind: "filter",
    where: { id: RUN, delayUntil: { equals: "2026-03-01T10:00:00.108000Z" } },
    expected: true,
  },
  {
    name: "where delayUntil in a list of ISO strings without it",
    kind: "filter",
    where: { id: RUN, delayUntil: { in: ["2026-03-01T10:00:00.109Z"] } },
    expected: false,
  },
  {
    name: "where an undefined condition",
    kind: "filter",
    where: { id: RUN, runtimeEnvironmentId: undefined },
    expected: true,
  },
  {
    name: "where delayUntil equals an instant before 2000 with a microsecond past it",
    kind: "filter",
    row: { ...fullRunOpsRow(RUN), delayUntil: new Date("2000-01-01T00:00:00.000Z") },
    where: { id: RUN, delayUntil: { equals: "1999-12-31T23:59:59.999999Z" } },
    expected: false,
  },
  // Prisma's native engine truncates a seventh or later fraction digit toward 2000-01-01 and its pg
  // adapter lets Postgres round it, so the two disagree and the store refuses the string.
  {
    name: "where delayUntil equals a string with nine fraction digits",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(
        { ...fullRunOpsRow(RUN), delayUntil: new Date("2000-01-01T00:00:00.000Z") },
        { id: RUN, delayUntil: { equals: "1999-12-31T23:59:59.999999999Z" } },
        "findRun"
      ),
    operation: "findRun",
    detail: "where.delayUntil",
  },
  {
    name: "where delayUntil in a list holding a string with nine fraction digits",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(
        { ...fullRunOpsRow(RUN), delayUntil: new Date("1999-12-31T23:59:59.999Z") },
        { id: RUN, delayUntil: { in: ["1999-12-31T23:59:59.999000001Z"] } },
        "findRun"
      ),
    operation: "findRun",
    detail: "where.delayUntil",
  },
  // The check a read makes before it sends a command: an empty record, whose id already misses.
  {
    name: "where delayUntil a string with seven fraction digits, against an empty record",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(
        decodeActiveRunRecord({}),
        { id: RUN, delayUntil: "2026-03-01T10:00:00.1080000Z" },
        "findRun"
      ),
    operation: "findRun",
    detail: "where.delayUntil",
  },
  {
    name: "where with a key that is not a column",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(fullRunOpsRow(RUN), { id: RUN, notAColumn: 1 } as never, "findRun"),
    operation: "findRun",
    detail: "where.notAColumn",
  },
  // The full row's completedAt and costInCents, compared at, just before and just after the value.
  ...(
    [
      [
        "completedAt",
        new Date("2026-03-01T10:00:00.105Z"),
        "just before",
        [false, false, true, true],
      ],
      ["completedAt", new Date("2026-03-01T10:00:00.106Z"), "at", [false, true, false, true]],
      [
        "completedAt",
        new Date("2026-03-01T10:00:00.107Z"),
        "just after",
        [true, true, false, false],
      ],
      ["costInCents", 1.4, "just before", [false, false, true, true]],
      ["costInCents", 1.5, "at", [false, true, false, true]],
      ["costInCents", 1.6, "just after", [true, true, false, false]],
    ] as const
  ).flatMap(([column, operand, position, answers]) =>
    (["lt", "lte", "gt", "gte"] as const).map((operator, i): Case => ({
      name: `where ${column} ${operator} ${position} the value`,
      kind: "filter",
      where: { id: RUN, [column]: { [operator]: operand } },
      expected: answers[i],
    }))
  ),
  ...(["lt", "lte", "gt", "gte"] as const).map((operator): Case => ({
    name: `where a null completedAt ${operator} a time`,
    kind: "filter",
    row: edgeRunOpsRow(RUN),
    where: { id: RUN, completedAt: { [operator]: new Date("2026-03-01T10:00:00.106Z") } },
    expected: false,
  })),
  {
    name: "where organizationId not null on a set column",
    kind: "filter",
    where: { id: RUN, organizationId: { not: null } },
    expected: true,
  },
  {
    name: "where organizationId not null on a null column",
    kind: "filter",
    row: edgeRunOpsRow(RUN),
    where: { id: RUN, organizationId: { not: null } },
    expected: false,
  },
  {
    name: "where lte with a string operand on a DateTime column",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(
        fullRunOpsRow(RUN),
        { id: RUN, completedAt: { lte: "2026-03-01T10:00:00.106Z" } },
        "findRun"
      ),
    operation: "findRun",
    detail: "where.completedAt",
  },
  {
    name: "where gt on a string column",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(
        fullRunOpsRow(RUN),
        { id: RUN, status: { gt: "PENDING" } } as never,
        "findRun"
      ),
    operation: "findRun",
    detail: "where.status",
  },
  {
    name: "where with an operator not served",
    kind: "unsupported",
    call: () =>
      matchesActiveRunWhere(fullRunOpsRow(RUN), { id: RUN, status: { not: "PENDING" } }, "findRun"),
    operation: "findRun",
    detail: "where.status",
  },
];

function hashOf(set: string[]): Record<string, string> {
  const hash: Record<string, string> = {};
  for (let i = 0; i < set.length; i += 2) hash[set[i]] = set[i + 1];
  return hash;
}

describe("active run record", () => {
  // Catches: a column the record loses, mistypes or misdecodes; a value, create default, projection
  // or filter that reads back differently from the run-ops Postgres store; and a value the run-ops
  // write refuses that the record would hold, or the reverse.
  it.each(cases)("$name", (testCase) => {
    switch (testCase.kind) {
      case "roundTrip": {
        const { row } = testCase;
        const { set, unset } = encodeActiveRunRecord(row);
        const hash = hashOf(set);
        const decoded = decodeActiveRunRecord(hash);
        expect(decoded).toEqual(testCase.readBack ?? row);
        for (const column of COLUMNS) {
          if (row[column] instanceof Date) expect(decoded[column]).toBeInstanceOf(Date);
          if (row[column] === "") expect(hash[column]).toBe("");
          if (row[column] === null) {
            expect(Object.keys(hash)).not.toContain(column);
            expect(unset).toContain(column);
          }
        }
        const withUndefined = encodeActiveRunRecord({ ...row, metadata: undefined });
        expect(withUndefined.set).not.toContain("metadata");
        expect(withUndefined.unset).not.toContain("metadata");
        return;
      }
      case "stored": {
        const record = activeRunRecordFromCreate(testCase.data, NOW);
        const decoded = decodeActiveRunRecord(hashOf(encodeActiveRunRecord(record).set));
        expect(decoded[testCase.column]).toEqual(testCase.readBack);
        return;
      }
      case "refused": {
        const record = activeRunRecordFromCreate(testCase.data, NOW);
        let thrown: unknown;
        try {
          encodeActiveRunRecord(record);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ActiveRunRecordValueError);
        expect((thrown as ActiveRunRecordValueError).column).toBe(testCase.column);
        return;
      }
      case "unsupported": {
        let thrown: unknown;
        try {
          testCase.call();
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(ActiveRunStoreUnsupportedError);
        expect(thrown).toMatchObject({ operation: testCase.operation, detail: testCase.detail });
        return;
      }
      case "projection":
        expect(projectActiveRun(fullRunOpsRow(RUN), testCase.args, "findRun")).toEqual(
          testCase.expected
        );
        return;
      case "filter":
        expect(
          matchesActiveRunWhere(testCase.row ?? fullRunOpsRow(RUN), testCase.where, "findRun")
        ).toBe(testCase.expected);
        return;
    }
  });
});
