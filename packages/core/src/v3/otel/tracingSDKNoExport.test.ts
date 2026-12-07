import { metrics } from "@opentelemetry/api";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { TracingSDK } from "./tracingSDK.js";

describe("TracingSDK with noExport", () => {
  it("sends no spans, logs or metrics", async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const tracingSDK = new TracingSDK({
        url: `http://127.0.0.1:${port}`,
        metricsUrl: `http://127.0.0.1:${port}/v1/metrics`,
        noExport: true,
        forceFlushTimeoutMillis: 5_000,
        diagLogLevel: "none",
      });

      tracingSDK.getTracer("test").startSpan("span").end();
      tracingSDK.getLogger("test").emit({ body: "log" });
      metrics.getMeter("test").createCounter("counter").add(1);

      await tracingSDK.flush();
      await tracingSDK.shutdown();

      expect(requests).toBe(0);
    } finally {
      server.close();
    }
  });
});
