import { describe, expect, it } from "vitest";
import { RunTokenRefresher, telemetryTokenReportFields } from "./managed/runTokenRefresh.js";
import {
  dropInheritedTelemetryToken,
  installTelemetryToken,
  withoutTelemetryTokenHeader,
  withTelemetryTokenVariable,
} from "./telemetryTokenEnv.js";

const attempt = (runId: string, number: number) => ({ run: { id: runId }, attempt: { number } });

describe("installTelemetryToken", () => {
  it("only replaces the token of the attempt it was minted for", () => {
    const env: NodeJS.ProcessEnv = { TRIGGER_TELEMETRY_TOKEN: "current" };
    const update = { runId: "run_a", attemptNumber: 1, token: "refreshed" };

    expect(installTelemetryToken(attempt("run_b", 1), update, env)).toBe(false);
    expect(installTelemetryToken(attempt("run_a", 2), update, env)).toBe(false);
    expect(env.TRIGGER_TELEMETRY_TOKEN).toBe("current");

    expect(installTelemetryToken(attempt("run_a", 1), update, env)).toBe(true);
    expect(env.TRIGGER_TELEMETRY_TOKEN).toBe("refreshed");
    // Catches: a headers variable invented for a process whose attempt was given none.
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
  });

  it("replaces the token in the OTLP headers variable and keeps the project's own headers", () => {
    const env: NodeJS.ProcessEnv = {
      TRIGGER_TELEMETRY_TOKEN: "current",
      OTEL_EXPORTER_OTLP_HEADERS:
        "x-api-key=abc,X-Trigger-Ingest-Token=Bearer%20current,team=a%2Cb",
    };

    installTelemetryToken(
      attempt("run_a", 1),
      { runId: "run_a", attemptNumber: 1, token: "refreshed" },
      env
    );

    // Catches: a child process started after a refresh being handed the expired token.
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe(
      "x-api-key=abc,x-trigger-ingest-token=Bearer%20refreshed,team=a%2Cb"
    );
  });

  it("leaves a headers variable that never carried the token alone", () => {
    const env: NodeJS.ProcessEnv = { OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc" };

    installTelemetryToken(
      attempt("run_a", 1),
      { runId: "run_a", attemptNumber: 1, token: "refreshed" },
      env
    );

    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe("x-api-key=abc");
  });
});

describe("dropInheritedTelemetryToken", () => {
  it("removes a previous run's token when the next attempt has none", () => {
    const env: NodeJS.ProcessEnv = { TRIGGER_TELEMETRY_TOKEN: "previous-run" };

    dropInheritedTelemetryToken({ TRIGGER_SECRET_KEY: "tr_prod" }, env);

    expect(env.TRIGGER_TELEMETRY_TOKEN).toBeUndefined();
  });
});

describe("withoutTelemetryTokenHeader", () => {
  it("takes only the token out of the headers variable", () => {
    const filtered = withoutTelemetryTokenHeader({
      TRIGGER_TELEMETRY_TOKEN: "current",
      OTEL_EXPORTER_OTLP_HEADERS:
        "x-api-key=abc,X-Trigger-Ingest-Token=Bearer%20current,team=a%2Cb",
    });

    // Catches: the project's own headers being dropped with the token, or the SDK's own
    // exporters losing the token they read from its variable.
    expect(filtered).toEqual({
      TRIGGER_TELEMETRY_TOKEN: "current",
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc,team=a%2Cb",
    });
  });

  it("removes the variable when the token was its only entry, so a refresh has nothing to replace", () => {
    const filtered = withoutTelemetryTokenHeader({
      TRIGGER_TELEMETRY_TOKEN: "current",
      OTEL_EXPORTER_OTLP_HEADERS: "x-trigger-ingest-token=Bearer%20current",
    });
    expect(filtered).toEqual({ TRIGGER_TELEMETRY_TOKEN: "current" });

    const env: NodeJS.ProcessEnv = { ...filtered };
    installTelemetryToken(
      { run: { id: "run_a" }, attempt: { number: 1 } },
      { runId: "run_a", attemptNumber: 1, token: "refreshed" },
      env
    );
    // Catches: a refreshed token reappearing in the variable the project asked it to stay out of.
    expect(env).toEqual({ TRIGGER_TELEMETRY_TOKEN: "refreshed" });
  });

  // Catches: an attempt that got the environment's long-lived token (carried only in the headers
  // variable) losing its only token to the filter, so its telemetry is refused.
  it("moves an environment token to the SDK's own variable when there is no telemetry token", () => {
    expect(
      withoutTelemetryTokenHeader({
        OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc,x-trigger-ingest-token=Bearer%20environment",
      })
    ).toEqual({
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc",
      TRIGGER_TELEMETRY_TOKEN: "environment",
    });
  });
});

describe("withTelemetryTokenVariable", () => {
  // Catches: an attempt that got the environment's long-lived token holding it where no
  // replacement can be installed and no expiry is watched.
  it("copies an environment token from the headers variable, which keeps its entry", () => {
    const executionEnv = {
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc,X-Trigger-Ingest-Token=Bearer%20environment",
    };

    expect(withTelemetryTokenVariable(executionEnv)).toEqual({
      ...executionEnv,
      TRIGGER_TELEMETRY_TOKEN: "environment",
    });
  });

  // Catches: a development attempt, which gets the environment's token in the resource
  // attributes variable, holding it where no replacement can be installed: its telemetry would
  // stop being accepted when the token expires, however long the process keeps running.
  it("copies an environment token from the resource attributes variable, which keeps it", () => {
    const executionEnv = {
      TRIGGER_OTEL_RESOURCE_ATTRIBUTES: JSON.stringify({
        "$trigger.task_event_store": "clickhouse",
        "$trigger.ingest_token": "environment",
      }),
    };

    expect(withTelemetryTokenVariable(executionEnv)).toEqual({
      ...executionEnv,
      TRIGGER_TELEMETRY_TOKEN: "environment",
    });

    const withoutToken = { TRIGGER_OTEL_RESOURCE_ATTRIBUTES: '{"$trigger.task_event_store":"x"}' };
    expect(withTelemetryTokenVariable(withoutToken)).toBe(withoutToken);
    const unreadable = { TRIGGER_OTEL_RESOURCE_ATTRIBUTES: "not json" };
    expect(withTelemetryTokenVariable(unreadable)).toBe(unreadable);
  });

  it("leaves an attempt that has a telemetry token, or no token, as it is", () => {
    const withToken = {
      TRIGGER_TELEMETRY_TOKEN: "telemetry",
      OTEL_EXPORTER_OTLP_HEADERS: "x-trigger-ingest-token=Bearer%20telemetry",
    };
    expect(withTelemetryTokenVariable(withToken)).toBe(withToken);

    // Catches: a token variable invented for an attempt the platform gave none.
    const withoutToken = { OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc" };
    expect(withTelemetryTokenVariable(withoutToken)).toBe(withoutToken);
    expect(withTelemetryTokenVariable({})).toEqual({});
  });

  it("gets a replacement in both places a later exporter or child process reads", () => {
    const env: NodeJS.ProcessEnv = withTelemetryTokenVariable({
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc,x-trigger-ingest-token=Bearer%20environment",
    });

    installTelemetryToken(
      attempt("run_a", 1),
      { runId: "run_a", attemptNumber: 1, token: "newer" },
      env
    );

    expect(env).toEqual({
      TRIGGER_TELEMETRY_TOKEN: "newer",
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc,x-trigger-ingest-token=Bearer%20newer",
    });
  });

  // Catches: a project that keeps the token out of the headers variable holding an environment
  // token nobody replaces, which its exporters treat as expired for the rest of the run.
  it("is kept fresh for a project that keeps the token out of the headers variable", async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const environmentToken = (exp: number) =>
      `${encode({ alg: "EdDSA", kid: "environment_key" })}.${encode({ sub: "env_a", exp })}.signature`;
    const env: NodeJS.ProcessEnv = withoutTelemetryTokenHeader({
      OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=abc,x-trigger-ingest-token=Bearer%20${environmentToken(1_800_000_000)}`,
    });
    const refresher = new RunTokenRefresher({
      runId: "run_a",
      attemptNumber: 1,
      initialToken: env.TRIGGER_TELEMETRY_TOKEN,
      install: async (update) =>
        installTelemetryToken(attempt("run_a", 1), update, env)
          ? { result: "success" }
          : { result: "failure", reason: "identity_mismatch" },
    });

    const sent = telemetryTokenReportFields(refresher, "restore");
    expect(sent).toEqual({ environmentToken: { expiresAt: 1_800_000_000, trigger: "restore" } });

    const newer = environmentToken(1_800_600_000);
    await refresher.handleHeartbeatResponse(sent.environmentToken, newer);

    expect(env).toEqual({
      OTEL_EXPORTER_OTLP_HEADERS: "x-api-key=abc",
      TRIGGER_TELEMETRY_TOKEN: newer,
    });
  });
});
