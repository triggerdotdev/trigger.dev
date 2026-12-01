import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import * as Sentry from "@sentry/remix";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("sentry.server http integration", () => {
  const exporter = new InMemorySpanExporter();
  const previousDsn = process.env.SENTRY_DSN;
  const previousSampleRate = process.env.SENTRY_TRACES_SAMPLE_RATE;
  let server: Server;

  beforeAll(async () => {
    new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }).register();
    server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.SENTRY_DSN = "https://public@example.invalid/1";
    process.env.SENTRY_TRACES_SAMPLE_RATE = "1";
    await import("../sentry.server");
  });

  afterAll(async () => {
    await Sentry.close(0);
    await new Promise((resolve) => server.close(resolve));
    if (previousDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previousDsn;
    if (previousSampleRate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = previousSampleRate;
  });

  it("starts with tracing enabled", () => {
    expect(Sentry.getClient()!.getOptions().tracesSampleRate).toBe(1);
  });

  it("records no span for an outgoing node:http request under an active span", async () => {
    const { port } = server.address() as AddressInfo;
    await Sentry.startSpan(
      { name: "parent" },
      () =>
        new Promise<void>((resolve, reject) => {
          get({ host: "127.0.0.1", port, path: "/ping" }, (res) => {
            res.resume();
            res.on("end", resolve);
          }).on("error", reject);
        })
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const spans = exporter.getFinishedSpans();

    expect(spans.map((span) => span.name)).toEqual(["parent"]);
  });
});
