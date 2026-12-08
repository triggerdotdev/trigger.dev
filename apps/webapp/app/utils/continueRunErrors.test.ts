import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@trigger.dev/database";
import { LockAcquisitionTimeoutError } from "@internal/run-engine";
import { ActiveRunStoreUnavailableError, SnapshotWriteUnavailableError } from "@internal/run-store";
import { logger } from "~/services/logger.server";
import { continueRunErrorResponse } from "./continueRunErrors.server";

function prismaError(code: string) {
  return new Prisma.PrismaClientKnownRequestError(`prisma error ${code}`, {
    code,
    clientVersion: "test",
  });
}

async function respond(error: unknown, retryableErrors: boolean) {
  const response = continueRunErrorResponse(error, { retryableErrors });
  return response ? { status: response.status, body: await response.json() } : undefined;
}

const lockTimeout = new LockAcquisitionTimeoutError(["run_1"], 15_000, 10);
const unreachable = prismaError("P1001");
const mismatch = new Error("Snapshot ID doesn't match the latest snapshot in continueRunExecution");

const temporary = { status: 503, body: { error: "Temporarily unable to continue run execution" } };

describe("continueRunErrorResponse", () => {
  describe("with temporary-error retries on", () => {
    it.each(["P2024", "P2028", "P2034"])("returns 503 for %s", async (code) => {
      expect(await respond(prismaError(code), true)).toEqual(temporary);
    });

    it("returns 503 for an infrastructure error, with no database details", async () => {
      expect(await respond(unreachable, true)).toEqual(temporary);
    });

    it("returns 409 when the run lock is busy", async () => {
      expect(await respond(lockTimeout, true)).toEqual({
        status: 409,
        body: { error: "Run is busy, try again" },
      });
    });

    it("returns 422 with the error message for anything else", async () => {
      expect(await respond(mismatch, true)).toEqual({
        status: 422,
        body: { error: mismatch.message },
      });
      expect(await respond(prismaError("P2002"), true)).toEqual({
        status: 422,
        body: { error: "prisma error P2002" },
      });
    });

    it("returns 422 with a generic message for something that isn't an Error", async () => {
      expect(await respond("not an error", true)).toEqual({
        status: 422,
        body: { error: "Failed to continue run execution" },
      });
    });
  });

  describe("with temporary-error retries off", () => {
    it("lets an infrastructure error reach the generic 500 handler, as today", async () => {
      expect(await respond(unreachable, false)).toBeUndefined();
    });

    it("returns 422 for everything else, as today", async () => {
      expect(await respond(prismaError("P2028"), false)).toEqual({
        status: 422,
        body: { error: "prisma error P2028" },
      });
      expect(await respond(lockTimeout, false)).toMatchObject({ status: 422 });
      expect(await respond(mismatch, false)).toEqual({
        status: 422,
        body: { error: mismatch.message },
      });
    });
  });
});

describe("continueRunErrorResponse for a write the in-memory run store refused", () => {
  const plainCause = new Error("store refused");
  const connectionCause = new Error("connect ECONNREFUSED 127.0.0.1:1");

  async function respondWithLines(error: unknown, retryableErrors: boolean) {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const response = continueRunErrorResponse(error, { retryableErrors });
      return {
        answer: response
          ? {
              status: response.status,
              retry: response.headers.get("x-should-retry"),
              body: await response.json(),
            }
          : undefined,
        warn: warn.mock.calls.map(([message]) => message),
        error: logged.mock.calls.map(([message]) => message),
      };
    } finally {
      warn.mockRestore();
      logged.mockRestore();
    }
  }

  // Catches: a refused write answered 422 (on which the supervisor aborts the run), 503 without
  // x-should-retry, or the generic 500, or logged at the wrong level for its refusal.
  it("answers a retryable 503 for every refusal, with either setting", async () => {
    for (const retryableErrors of [true, false]) {
      for (const refusal of ["deadline", "unavailable", "misconfigured"] as const) {
        for (const cause of [plainCause, connectionCause]) {
          const label = `${refusal} ${cause.message} retryableErrors=${retryableErrors}`;
          const seen = await respondWithLines(
            new ActiveRunStoreUnavailableError(
              "run_1",
              "activeRunCommitWriteIndexedStateEveryEntryReturning not sent",
              {
                refusal,
                cause,
              }
            ),
            retryableErrors
          );
          expect(seen.answer, label).toEqual({
            status: 503,
            retry: "true",
            body: { error: "Temporarily unavailable, please retry" },
          });
          expect(seen, label).toMatchObject(
            refusal === "misconfigured"
              ? { warn: [], error: ["In-memory run store refuses writes"] }
              : { warn: ["In-memory run store write not applied"], error: [] }
          );
        }
      }
    }
  });

  // Catches: the shared snapshot store's error remapped, which would change the answer of an
  // organisation with no run in MemoryDB. Each value is what the function on base returns.
  it("answers the shared snapshot store's error of either phase as today", async () => {
    for (const phase of ["transaction", "finalize"] as const) {
      const plain = new SnapshotWriteUnavailableError("run_1", "prepare failed", {
        cause: plainCause,
        phase,
      });
      const connection = new SnapshotWriteUnavailableError("run_1", "prepare failed", {
        cause: connectionCause,
        phase,
      });
      const failed = { status: 422, retry: null, body: { error: plain.message } };
      for (const retryableErrors of [true, false]) {
        expect((await respondWithLines(plain, retryableErrors)).answer, phase).toEqual(failed);
      }
      expect((await respondWithLines(connection, true)).answer, phase).toEqual({
        ...temporary,
        retry: null,
      });
      expect((await respondWithLines(connection, false)).answer, phase).toBeUndefined();
    }
  });
});
