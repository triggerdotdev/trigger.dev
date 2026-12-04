import { describe, expect, it } from "vitest";
import { formatErrorDetail } from "~/mcp/tools/format/errors";
import { renderRunStatus } from "~/mcp/tools/format/runStatus";
import { formatSpanDetail, formatStatus } from "~/mcp/tools/format/runs";
import { formatSessionDetails } from "~/mcp/tools/format/sessions";
import { renderTokenDetail } from "~/mcp/tools/format/waitpoints";

const session = (status: string) =>
  formatSessionDetails(
    {
      friendlyId: "session_abc",
      externalId: null,
      type: "chat",
      taskIdentifier: "agent",
      isTest: false,
      tags: [],
      status: "ACTIVE",
      createdAt: "1970-01-01T00:00:00.000Z",
      metadata: {},
      triggerConfig: {},
      updatedAt: "1970-01-01T00:00:00.000Z",
      currentRun: { friendlyId: "run_abc", status },
      runs: [
        {
          runFriendlyId: "run_abc",
          reason: "initial",
          triggeredAt: "1970-01-01T00:00:00.000Z",
          run: { status },
        },
      ],
    },
    []
  );

const waitpoint = (status: string) =>
  renderTokenDetail(
    {
      id: "waitpoint_abc",
      type: "MANUAL",
      status: "WAITING",
      userProvidedIdempotencyKey: false,
      outputType: null,
      outputIsError: false,
      createdAt: new Date(0),
      tags: [],
    },
    [{ friendlyId: "run_abc", taskIdentifier: "task", status }],
    true
  );

const errorRuns = (status: string) =>
  formatErrorDetail(
    {
      fingerprint: "abc123",
      state: { status: "UNRESOLVED" },
      taskIdentifier: "task",
      errorType: "Error",
      errorMessage: "boom",
      count: 1,
      firstSeen: new Date(0),
      lastSeen: new Date(0),
      affectedVersions: [],
    } as never,
    {
      runs: [
        {
          friendlyId: "run_abc",
          status,
          version: "20260101.1",
          createdAt: "1970-01-01T00:00:00.000Z",
        },
      ],
      pagination: {},
    } as never,
    { from: new Date(0), to: new Date(0) },
    undefined
  );

const spanRuns = (status: string) =>
  formatSpanDetail({
    spanId: "span1",
    runId: "run_abc",
    message: "m",
    level: "TRACE",
    startTime: new Date(0),
    durationMs: 1,
    triggeredRuns: [{ runId: "run_kid", taskIdentifier: "task", status }],
  } as never);

const cases = [
  ["COMPLETED_SUCCESSFULLY", "COMPLETED"],
  ["COMPLETED_WITH_ERRORS", "FAILED"],
  ["PENDING", "QUEUED"],
  ["WAITING_TO_RESUME", "WAITING"],
] as const;

describe("run status text", () => {
  it.each(cases)("%s prints as list_runs prints %s", (database, api) => {
    const text = formatStatus(api);
    const sessionText = session(database);
    expect(sessionText).toContain(`run_abc (${text})`);
    expect(sessionText).toContain(`triggered 1970-01-01T00:00:00.000Z · ${text}`);
    expect(sessionText).not.toContain(database);
    expect(waitpoint(database)).toContain(`| status ${text} | task`);
    expect(errorRuns(database)).toContain(`- run_abc | ${text} | 20260101.1`);
    expect(spanRuns(database)).toMatch(new RegExp(` - ${text}$`, "m"));
  });

  it("fences an unknown status", () => {
    const unknown = [
      session("NOT_A_STATUS"),
      waitpoint("NOT_A_STATUS"),
      errorRuns("NOT_A_STATUS"),
      spanRuns("NOT_A_STATUS"),
    ];
    for (const text of unknown) {
      const line = text.split("\n").find((l) => l.includes("NOT_A_STATUS"));
      expect(line).toContain("<untrusted-data");
    }
    expect(session("NOT_A_STATUS")).not.toMatch(/\(NOT_A_STATUS\)/);
    expect(waitpoint("NOT_A_STATUS")).not.toContain("status NOT_A_STATUS |");
    expect(errorRuns("NOT_A_STATUS")).not.toContain("| NOT_A_STATUS |");
    expect(renderRunStatus("NOT_A_STATUS", "s", 64)).not.toBe("NOT_A_STATUS");
  });
});
