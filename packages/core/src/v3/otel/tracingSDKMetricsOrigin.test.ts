import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { TracingSDK } from "./tracingSDK.js";

// Its own file: the global meter provider can be set once per process.
const TOKEN = "header.eyJlbnZpcm9ubWVudCI6InRlc3QifQ.signature";
const TOKEN_ATTRIBUTE = "$trigger.ingest_token";

describe("TracingSDK with a metrics endpoint on another origin", () => {
  const saved = {
    TRIGGER_OTEL_RESOURCE_ATTRIBUTES: process.env.TRIGGER_OTEL_RESOURCE_ATTRIBUTES,
    OTEL_EXPORTER_OTLP_HEADERS: process.env.OTEL_EXPORTER_OTLP_HEADERS,
  };
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // Catches: the credential reaching a metrics collector on another origin, or leaving the
  // ingest origin's own requests.
  it("sends the token to the ingest origin only, not to a metrics endpoint elsewhere", async () => {
    const listen = async (seen: { path: string; token: string | undefined }[]) => {
      const server = createServer((request, response) => {
        request.resume();
        request.on("end", () => {
          seen.push({
            path: request.url ?? "",
            token: request.headers["x-trigger-ingest-token"] as string | undefined,
          });
          response.statusCode = 200;
          response.end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { server, port: (server.address() as AddressInfo).port };
    };
    const ingestRequests: { path: string; token: string | undefined }[] = [];
    const metricsRequests: { path: string; token: string | undefined }[] = [];
    const ingest = await listen(ingestRequests);
    const collector = await listen(metricsRequests);

    process.env.TRIGGER_OTEL_RESOURCE_ATTRIBUTES = JSON.stringify({ [TOKEN_ATTRIBUTE]: TOKEN });
    // Where the runner also puts it, and where OpenTelemetry reads headers for every exporter.
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `x-trigger-ingest-token=Bearer%20${TOKEN}`;

    const tracingSDK = new TracingSDK({
      url: `http://127.0.0.1:${ingest.port}`,
      metricsUrl: `http://127.0.0.1:${collector.port}/v1/metrics`,
      forceFlushTimeoutMillis: 5_000,
      diagLogLevel: "none",
    });

    try {
      tracingSDK.getTracer("test").startSpan("work").end();
      metrics.getMeter("test").createCounter("test.count").add(1);
      await tracingSDK.flush();

      expect(ingestRequests.map((request) => request.path)).toContain("/v1/traces");
      for (const request of ingestRequests) {
        expect(request.token, request.path).toBe(`Bearer ${TOKEN}`);
      }
      expect(metricsRequests.map((request) => request.path)).toContain("/v1/metrics");
      for (const request of metricsRequests) {
        expect(request.token ?? "", request.path).toBe("");
      }
    } finally {
      await tracingSDK.shutdown().catch(() => {});
      ingest.server.close();
      collector.server.close();
    }
  });
});
