import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { metrics } from "@opentelemetry/api";
import type { Resource } from "@opentelemetry/resources";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { MetricReader, type ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-node";
import { afterEach, describe, expect, it } from "vitest";
import { TracingSDK } from "./tracingSDK.js";

const TOKEN = "header.eyJlbnZpcm9ubWVudCI6InRlc3QifQ.signature";
const TOKEN_ATTRIBUTE = "$trigger.ingest_token";
const STORE_ATTRIBUTE = "$trigger.task_event_store";

class CollectingReader extends MetricReader {
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
}

describe("TracingSDK with the environment's token in the resource attributes variable", () => {
  const saved = {
    resource: process.env.TRIGGER_OTEL_RESOURCE_ATTRIBUTES,
    external: process.env.TRIGGER_OTEL_EXTERNAL_TRACE_ID,
  };
  afterEach(() => {
    for (const [key, value] of [
      ["TRIGGER_OTEL_RESOURCE_ATTRIBUTES", saved.resource],
      ["TRIGGER_OTEL_EXTERNAL_TRACE_ID", saved.external],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  // Catches: the token reaching anything a project configures (a span processor, a metric
  // reader or an exporter of its own) through the resource every one of them is handed, or
  // the SDK's own exports no longer carrying it once it is out of the resource.
  it("sends the token as a request header and keeps it out of the resource", async () => {
    const requests: { path: string; token: string | undefined; body: Buffer }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({
          path: request.url ?? "",
          token: request.headers["x-trigger-ingest-token"] as string | undefined,
          body: Buffer.concat(chunks),
        });
        response.statusCode = 200;
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    process.env.TRIGGER_OTEL_RESOURCE_ATTRIBUTES = JSON.stringify({
      [STORE_ATTRIBUTE]: "clickhouse",
      [TOKEN_ATTRIBUTE]: TOKEN,
    });
    // A project's own exporters only receive telemetry of an externally sampled trace.
    process.env.TRIGGER_OTEL_EXTERNAL_TRACE_ID = "ffffffffffffffffffffffffffffffff";

    const seen: Record<string, Resource> = {};
    const reader = new CollectingReader();
    let exportedMetrics: ResourceMetrics | undefined;

    const tracingSDK = new TracingSDK({
      url: `http://127.0.0.1:${port}`,
      forceFlushTimeoutMillis: 5_000,
      diagLogLevel: "none",
      spanProcessors: [
        {
          onStart: (span) => void (seen.processorStart = span.resource),
          onEnd: (span: ReadableSpan) => void (seen.processorEnd = span.resource),
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
      exporters: [
        {
          export: (spans: ReadableSpan[], done) => {
            if (spans[0]) seen.spanExporter = spans[0].resource;
            done({ code: 0 });
          },
          shutdown: () => Promise.resolve(),
        },
      ],
      logExporters: [
        {
          export: (records: ReadableLogRecord[], done) => {
            if (records[0]) seen.logExporter = records[0].resource;
            done({ code: 0 });
          },
          shutdown: () => Promise.resolve(),
          forceFlush: () => Promise.resolve(),
        },
      ],
      metricExporters: [
        {
          export: (metrics, done) => {
            exportedMetrics = metrics;
            done({ code: 0 });
          },
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
      metricReaders: [reader],
    });

    try {
      tracingSDK.getTracer("test").startSpan("work").end();
      tracingSDK.getLogger("test").emit({ body: "hello" });
      metrics.getMeter("test").createCounter("test.count").add(1);
      const { resourceMetrics } = await reader.collect();
      seen.metricReader = resourceMetrics.resource;
      await tracingSDK.flush();
      if (exportedMetrics) seen.metricExporter = exportedMetrics.resource;

      expect(Object.keys(seen).sort()).toEqual([
        "logExporter",
        "metricExporter",
        "metricReader",
        "processorEnd",
        "processorStart",
        "spanExporter",
      ]);
      for (const [where, resource] of Object.entries(seen)) {
        expect(Object.keys(resource.attributes), where).not.toContain(TOKEN_ATTRIBUTE);
        expect(JSON.stringify(resource.attributes), where).not.toContain(TOKEN);
        // The rest of the variable is still merged in.
        expect(resource.attributes[STORE_ATTRIBUTE], where).toBe("clickhouse");
      }

      const paths = requests.map((request) => request.path);
      expect(paths).toContain("/v1/traces");
      expect(paths).toContain("/v1/logs");
      expect(paths).toContain("/v1/metrics");
      for (const request of requests) {
        expect(request.token, request.path).toBe(`Bearer ${TOKEN}`);
        expect(request.body.includes(TOKEN), request.path).toBe(false);
      }
    } finally {
      await tracingSDK.shutdown().catch(() => {});
      server.close();
    }
  });
});
