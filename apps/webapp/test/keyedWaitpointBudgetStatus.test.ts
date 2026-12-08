// Keyed waitpoint creation that runs out of its time budget under load used to reach the
// boundary as a 500. These tests pin the retryable status the create routes now answer with.
import { describe, expect, it, vi } from "vitest";
import {
  ActiveRunStoreUnavailableError,
  SnapshotWriteUnavailableError,
  WaitpointKeyTransactionBudgetExhaustedError,
} from "@internal/run-store";
import { logger } from "~/services/logger.server";
import { activeRunStoreUnavailableResponse } from "~/services/routeBuilders/activeRunStoreUnavailable.server";
import { keyedWaitpointBudgetResponse } from "~/services/routeBuilders/keyedWaitpointBudget.server";

describe("keyedWaitpointBudgetResponse", () => {
  // Catches: an over-budget keyed waitpoint creation answering 500 without x-should-retry.
  it("answers a retryable 503 when keyed waitpoint creation is over budget", async () => {
    const response = keyedWaitpointBudgetResponse(
      new WaitpointKeyTransactionBudgetExhaustedError(),
      {}
    );

    expect(response).toBeDefined();
    expect(response!.status).toBe(503);
    expect(response!.headers.get("x-should-retry")).toBe("true");
    await expect(response!.json()).resolves.toEqual({
      error: "Waitpoint creation is busy, please retry",
    });
  });

  // Catches: unrelated failures, including a plain Error with the same message, turning into a 503.
  it("declines an unrelated error so it still reaches the 500 path", () => {
    expect(
      keyedWaitpointBudgetResponse(
        new Error("Keyed waitpoint creation transaction budget exhausted"),
        {}
      )
    ).toBeUndefined();
    expect(keyedWaitpointBudgetResponse(undefined, {})).toBeUndefined();
  });
});

describe("activeRunStoreUnavailableResponse", () => {
  const refused = (refusal: "deadline" | "unavailable" | "misconfigured") =>
    new ActiveRunStoreUnavailableError(
      "run_1",
      "activeRunCreateRunBeforeDeadlineListedUnsettled not sent",
      {
        refusal,
        cause: new Error("cause"),
      }
    );

  // Catches: a write the in-memory run store refused before it applied answering other than a
  // retryable 503, logged at the wrong level for its refusal, or logged without the Error object
  // that sends a persistent refusal to Sentry.
  it("answers a retryable 503 for every refusal, logged by refusal", async () => {
    for (const refusal of ["deadline", "unavailable", "misconfigured"] as const) {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const error = vi.spyOn(logger, "error").mockImplementation(() => {});
      try {
        const response = activeRunStoreUnavailableResponse(refused(refusal), { url: "/x" });
        expect(response, refusal).toBeDefined();
        expect(response!.status, refusal).toBe(503);
        expect(response!.headers.get("x-should-retry"), refusal).toBe("true");
        // A browser caller of a CORS route can read the retry signal only when it is exposed.
        expect(response!.headers.get("access-control-expose-headers"), refusal).toBe(
          "x-should-retry"
        );
        await expect(response!.json(), refusal).resolves.toEqual({
          error: "Temporarily unavailable, please retry",
        });
        if (refusal === "misconfigured") {
          expect(warn, refusal).not.toHaveBeenCalled();
          expect(error, refusal).toHaveBeenCalledTimes(1);
          const [message, fields] = error.mock.calls[0] as [string, Record<string, unknown>];
          expect(message).toBe("In-memory run store refuses writes");
          expect(fields).toMatchObject({ url: "/x", runId: "run_1", refusal });
          expect(fields.error).toBeInstanceOf(ActiveRunStoreUnavailableError);
        } else {
          expect(error, refusal).not.toHaveBeenCalled();
          expect(warn, refusal).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0], refusal).toEqual([
            "In-memory run store write not applied",
            {
              url: "/x",
              runId: "run_1",
              refusal,
              error: refused(refusal).message,
            },
          ]);
        }
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    }
  });

  // Catches: the shared snapshot store's error (either phase), or any other failure, turning into
  // a 503 or a log line, which would change the answer of an organisation with no run in MemoryDB.
  it("declines every other error and logs nothing", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      for (const other of [
        new SnapshotWriteUnavailableError("run_1", "not sent", { phase: "transaction" }),
        new SnapshotWriteUnavailableError("run_1", "failed", { phase: "finalize" }),
        new Error("In-memory run store refuses writes"),
        undefined,
        new Response(null, { status: 503 }),
      ]) {
        expect(activeRunStoreUnavailableResponse(other, {})).toBeUndefined();
      }
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});
