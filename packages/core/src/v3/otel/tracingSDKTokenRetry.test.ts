import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TracingSDK } from "./tracingSDK.js";

describe("TracingSDK flush with batching off", () => {
  let server: Server;
  let url: string;
  const logTokens: Array<string | undefined> = [];
  let sdk: TracingSDK;

  beforeAll(async () => {
    // Refuses the first log export as unauthenticated and accepts the rest.
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/v1/logs") {
          logTokens.push(req.headers["x-trigger-ingest-token"] as string | undefined);
          res.statusCode = logTokens.length === 1 ? 401 : 200;
        } else {
          res.statusCode = 200;
        }
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    delete process.env.TRIGGER_OTEL_BATCH_PROCESSING_ENABLED;
    process.env.TRIGGER_TELEMETRY_TOKEN = "stale";
    sdk = new TracingSDK({ url, forceFlushTimeoutMillis: 5_000, diagLogLevel: "none" });
  });

  afterAll(async () => {
    delete process.env.TRIGGER_TELEMETRY_TOKEN;
    await sdk?.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });

  it("waits for a log export refused for its token to be sent again with the new token", async () => {
    sdk.getLogger("test").emit({ body: "task log" });

    // The runner installs the replacement token after the refusal, while the flush is waiting.
    setTimeout(() => (process.env.TRIGGER_TELEMETRY_TOKEN = "fresh"), 300);
    await sdk.flush();

    // Catches: a log retried for a new token lost when the worker is stopped right after the flush.
    expect(logTokens).toEqual(["Bearer stale", "Bearer fresh"]);
  });
});
