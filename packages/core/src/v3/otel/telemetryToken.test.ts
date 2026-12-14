import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BasicTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exportsWithTokenSettled,
  retryExportRefusedForToken,
  telemetryTokenHeaders,
} from "./telemetryToken.js";

const INGEST_TOKEN_HEADER = "x-trigger-ingest-token";

const NOW_MS = 1_800_000_000_000;

function token(name: string, expiresInSeconds: number) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { run_id: name, exp: NOW_MS / 1_000 + expiresInSeconds };
  return `${encode({ alg: "RS256" })}.${encode(claims)}.signature`;
}

describe("telemetryTokenHeaders", () => {
  it("sends the token that is current at each export", async () => {
    let current: string | undefined = token("first", 3_600);
    const headers = telemetryTokenHeaders({ read: () => current, now: () => NOW_MS });

    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: `Bearer ${current}` });

    // Catches: an exporter that keeps the token it was built with after the runner replaced it.
    current = token("second", 3_600);
    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: `Bearer ${current}` });
  });

  it("sends an empty token header for a process that has no token", async () => {
    const headers = telemetryTokenHeaders({
      read: () => undefined,
      readEnvironmentToken: () => undefined,
      now: () => NOW_MS,
    });

    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: "" });
  });

  describe("in a process that serves one attempt after another", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("sends the environment token when the next attempt has no telemetry token", async () => {
      const received: Array<string | string[] | undefined> = [];
      const server = createServer((request, response) => {
        received.push(request.headers[INGEST_TOKEN_HEADER]);
        request.resume();
        response.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;

      try {
        // The first attempt: a telemetry token, in its own variable and in the headers variable
        // an OTLP exporter reads when it is built.
        const first = token("first-attempt", 3_600);
        vi.stubEnv("TRIGGER_TELEMETRY_TOKEN", first);
        vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", `${INGEST_TOKEN_HEADER}=Bearer%20${first}`);

        const provider = new BasicTracerProvider({
          spanProcessors: [
            new SimpleSpanProcessor(
              new OTLPTraceExporter({
                url: `http://127.0.0.1:${port}/v1/traces`,
                headers: telemetryTokenHeaders(),
              })
            ),
          ],
        });
        const tracer = provider.getTracer("test");

        tracer.startSpan("first attempt").end();
        await provider.forceFlush();

        // The next attempt got no telemetry token: the runner removes the variable and sets the
        // environment's long-lived token.
        vi.stubEnv("TRIGGER_TELEMETRY_TOKEN", undefined);
        vi.stubEnv(
          "TRIGGER_OTEL_RESOURCE_ATTRIBUTES",
          JSON.stringify({ "$trigger.ingest_token": "environment-token" })
        );

        tracer.startSpan("next attempt").end();
        await provider.forceFlush();

        // Catches: an attempt without a telemetry token exporting with the token of an earlier
        // attempt of the same process, which is refused once that token expires.
        expect(received).toEqual([`Bearer ${first}`, "Bearer environment-token"]);
      } finally {
        server.close();
      }
    });

    it("sends no token when the next attempt has neither token", async () => {
      const received: Array<string | string[] | undefined> = [];
      const server = createServer((request, response) => {
        received.push(request.headers[INGEST_TOKEN_HEADER]);
        request.resume();
        response.end();
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;

      try {
        const first = token("first-attempt", 3_600);
        vi.stubEnv("TRIGGER_TELEMETRY_TOKEN", first);
        vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", `${INGEST_TOKEN_HEADER}=Bearer%20${first}`);

        const provider = new BasicTracerProvider({
          spanProcessors: [
            new SimpleSpanProcessor(
              new OTLPTraceExporter({
                url: `http://127.0.0.1:${port}/v1/traces`,
                headers: telemetryTokenHeaders(),
              })
            ),
          ],
        });
        const tracer = provider.getTracer("test");

        tracer.startSpan("first attempt").end();
        await provider.forceFlush();

        // The next attempt has no token at all (tokens switched off in between): the runner
        // removes both variables, but the exporter merged the headers variable when it was built.
        vi.stubEnv("TRIGGER_TELEMETRY_TOKEN", undefined);
        vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", undefined);

        tracer.startSpan("next attempt").end();
        await provider.forceFlush();

        // Catches: an attempt without any token exporting with an earlier attempt's token, so its
        // telemetry is attributed to another run.
        expect(received).toEqual([`Bearer ${first}`, ""]);
      } finally {
        server.close();
      }
    });

    // Catches: a deployed attempt, whose environment token is in the headers variable only,
    // sending an earlier attempt's telemetry token instead, or no token at all.
    it("reads the environment token from the headers variable when the resource has none", async () => {
      const headers = telemetryTokenHeaders({ read: () => undefined, now: () => NOW_MS });

      vi.stubEnv("TRIGGER_OTEL_RESOURCE_ATTRIBUTES", JSON.stringify({ "$trigger.x": "1" }));
      vi.stubEnv(
        "OTEL_EXPORTER_OTLP_HEADERS",
        `x-api-key=abc,X-Trigger-Ingest-Token=Bearer%20deployed-token`
      );
      await expect(headers()).resolves.toEqual({
        [INGEST_TOKEN_HEADER]: "Bearer deployed-token",
      });

      vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "x-api-key=abc");
      await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: "" });
    });
  });

  it("holds an export back until an expired token has been replaced", async () => {
    const expired = token("before-suspend", -600);
    const fresh = token("after-restore", 3_600);
    let current = expired;
    let polls = 0;
    const headers = telemetryTokenHeaders({
      read: () => {
        // The runner installs the replacement while the export is waiting.
        if (++polls === 3) current = fresh;
        return current;
      },
      now: () => NOW_MS,
      waitMs: 5_000,
      pollIntervalMs: 1,
    });

    // Catches: the first export after a restore going out with the token from before the suspend.
    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: `Bearer ${fresh}` });
  });

  it("says a bounded number of times that a token has expired, so the worker can ask for a replacement", async () => {
    let current = token("before-sleep", -600);
    let now = NOW_MS;
    const noticedAt: number[] = [];
    const headers = telemetryTokenHeaders({
      read: () => current,
      now: () => now,
      waitMs: 0,
      onExpired: () => {
        noticedAt.push((now - NOW_MS) / 1_000);
      },
    });

    // One export a second for a minute, with a token that nothing replaces.
    for (let second = 0; second < 60; second++) {
      await headers();
      now += 1_000;
    }
    // Catches: a task process whose token is never replaced asking its runner for a heartbeat
    // every few seconds for the rest of the run.
    expect(noticedAt).toEqual([0, 5, 10]);

    // Ten minutes of the same: what the runner is asked for stays the scheduled heartbeats plus
    // these three.
    for (let second = 60; second < 600; second++) {
      await headers();
      now += 1_000;
    }
    expect(noticedAt).toHaveLength(3);

    // Catches: a later token that expires in the same process getting no notice of its own.
    current = token("also-expired", -600);
    await headers();
    await headers();
    expect(noticedAt).toHaveLength(4);

    const valid = telemetryTokenHeaders({
      read: () => token("valid", 3_600),
      now: () => NOW_MS,
      onExpired: () => {
        throw new Error("not expired");
      },
    });
    await expect(valid()).resolves.toHaveProperty(INGEST_TOKEN_HEADER);
  });

  it("sends the expired token once the wait is over rather than dropping the export here", async () => {
    const expired = token("before-suspend", -600);
    let now = NOW_MS;
    const headers = telemetryTokenHeaders({
      read: () => {
        now += 100;
        return expired;
      },
      now: () => now,
      waitMs: 300,
      pollIntervalMs: 1,
    });

    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: `Bearer ${expired}` });
  });

  it("waits once for an expired token, then sends it at once until it changes", async () => {
    let current = token("dead", -600);
    let now = NOW_MS;
    const headers = telemetryTokenHeaders({
      read: () => {
        now += 100;
        return current;
      },
      now: () => now,
      waitMs: 1_000,
      pollIntervalMs: 1,
    });
    const timed = async () => {
      const started = now;
      await headers();
      return now - started;
    };

    expect(await timed()).toBeGreaterThanOrEqual(1_000);
    // Catches: every export of a run whose token is never replaced waiting the whole wait again.
    expect(await timed()).toBeLessThan(1_000);
    expect(await timed()).toBeLessThan(1_000);

    current = token("also-dead", -600);
    expect(await timed()).toBeGreaterThanOrEqual(1_000);
  });

  it("waits no longer than a worker's shortest flush allows", async () => {
    let now = NOW_MS;
    const headers = telemetryTokenHeaders({
      read: () => {
        now += 100;
        return token("dead", -600);
      },
      now: () => now,
      pollIntervalMs: 1,
    });

    await headers();
    // Catches: a default wait longer than the 5 s a suspend gives a flush, counting the refusal wait too.
    expect(now - NOW_MS).toBeLessThanOrEqual(2_500);
  });

  it("does not wait on a token whose expiry it can't read", async () => {
    const headers = telemetryTokenHeaders({ read: () => "not-a-jwt", now: () => NOW_MS });

    await expect(headers()).resolves.toEqual({ [INGEST_TOKEN_HEADER]: "Bearer not-a-jwt" });
  });
});

describe("retryExportRefusedForToken", () => {
  const refused = { code: 1, error: Object.assign(new Error("Unauthorized"), { code: 401 }) };
  const success = { code: 0 };

  // An exporter that answers each export with the next scripted result and records what the
  // process's token was when it was asked to send.
  function exporter(
    results: Array<{ code: number; error?: Error }>,
    read: () => string | undefined
  ) {
    const sentWith: Array<string | undefined> = [];
    return {
      sentWith,
      export(_items: string[], done: (result: { code: number; error?: Error }) => void) {
        sentWith.push(read());
        setTimeout(() => done(results.shift() ?? success), 1);
      },
    };
  }

  const exportOnce = (target: ReturnType<typeof exporter>) =>
    new Promise<{ code: number; error?: Error }>((resolve) => target.export(["span"], resolve));

  it("sends a refused export again once the token has been replaced", async () => {
    let current = "stale";
    const target = retryExportRefusedForToken(
      exporter([refused, success], () => current),
      {
        read: () => current,
        waitMs: 2_000,
        pollIntervalMs: 1,
      }
    );
    // The runner installs the replacement a moment after the refusal.
    setTimeout(() => (current = "fresh"), 20);

    // Catches: telemetry lost after a restore when the worker's clock still reads snapshot time.
    await expect(exportOnce(target)).resolves.toEqual(success);
    expect(target.sentWith).toEqual(["stale", "fresh"]);
  });

  it("reports the refusal when no replacement arrives, and retries only once", async () => {
    const unchanged = retryExportRefusedForToken(
      exporter([refused], () => "stale"),
      {
        read: () => "stale",
        waitMs: 20,
        pollIntervalMs: 1,
      }
    );
    await expect(exportOnce(unchanged)).resolves.toEqual(refused);
    expect(unchanged.sentWith).toEqual(["stale"]);

    let current = "stale";
    const twice = retryExportRefusedForToken(
      exporter([refused, refused], () => current),
      {
        read: () => current,
        waitMs: 2_000,
        pollIntervalMs: 1,
      }
    );
    setTimeout(() => (current = "fresh"), 5);
    await expect(exportOnce(twice)).resolves.toEqual(refused);
    expect(twice.sentWith).toEqual(["stale", "fresh"]);
  });

  it("waits once for a refused token, then reports refusals at once until it changes", async () => {
    let current = "dead";
    const target = retryExportRefusedForToken(
      exporter([refused, refused, refused, refused], () => current),
      {
        read: () => current,
        waitMs: 200,
        pollIntervalMs: 1,
      }
    );
    const timed = async () => {
      const started = Date.now();
      await expect(exportOnce(target)).resolves.toEqual(refused);
      return Date.now() - started;
    };

    expect(await timed()).toBeGreaterThanOrEqual(200);
    // Catches: every export of a run whose token is refused waiting the whole wait again.
    expect(await timed()).toBeLessThan(150);
    expect(await timed()).toBeLessThan(150);

    current = "also-dead";
    expect(await timed()).toBeGreaterThanOrEqual(200);
  });

  it("lets an exporter's synchronous throw reach the caller, and doesn't hold a flush on it", async () => {
    const throwing = retryExportRefusedForToken(
      {
        export(_items: string[], _done: (result: { code: number }) => void): void {
          throw new TypeError("Converting circular structure to JSON");
        },
      },
      { read: () => "token" }
    );

    // Catches: a log body the exporter can't serialize becoming an unhandled rejection.
    expect(() => throwing.export(["log"], () => {})).toThrow(TypeError);
    await expect(exportsWithTokenSettled()).resolves.toBeUndefined();
  });

  it("leaves other failures, and exporters without a token, alone", async () => {
    const serverError = { code: 1, error: Object.assign(new Error("Bad Gateway"), { code: 502 }) };
    const other = retryExportRefusedForToken(
      exporter([serverError], () => "token"),
      {
        read: () => "token",
        waitMs: 20,
        pollIntervalMs: 1,
      }
    );
    await expect(exportOnce(other)).resolves.toEqual(serverError);

    // Catches: a worker on the long-lived token waiting on a replacement that never comes.
    const noToken = retryExportRefusedForToken(
      exporter([refused], () => undefined),
      {
        read: () => undefined,
        waitMs: 5_000,
      }
    );
    const started = Date.now();
    await expect(exportOnce(noToken)).resolves.toEqual(refused);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
