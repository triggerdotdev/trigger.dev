import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { describe, expect, it } from "vitest";
import { TracingSDK } from "./tracingSDK.js";

describe("TracingSDK logProcessors", () => {
  it("runs user log processors before exporters so records can be redacted", async () => {
    const exported: ReadableLogRecord[] = [];
    const tracingSDK = new TracingSDK({
      url: "http://127.0.0.1:1",
      noExport: true,
      diagLogLevel: "none",
      logProcessors: [
        {
          onEmit: (logRecord) => {
            logRecord.setAttribute("authorization", "[redacted]");
            if (typeof logRecord.body === "string") {
              logRecord.body = logRecord.body.replace("secret-token", "[redacted]");
            }
          },
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
        {
          onEmit: () => {
            throw new Error("processor boom");
          },
          forceFlush: () => Promise.resolve(),
          shutdown: () => Promise.resolve(),
        },
      ],
      logExporters: [
        {
          export: (records: ReadableLogRecord[], done) => {
            exported.push(...records);
            done({ code: 0 });
          },
          shutdown: () => Promise.resolve(),
          forceFlush: () => Promise.resolve(),
        },
      ],
    });

    try {
      // A throwing user processor must not escape into the logging call.
      expect(() =>
        tracingSDK.getLogger("test").emit({
          body: "auth secret-token",
          attributes: { authorization: "Bearer secret-token" },
        })
      ).not.toThrow();
      await tracingSDK.flush();

      expect(exported).toHaveLength(1);
      expect(exported[0]?.attributes.authorization).toBe("[redacted]");
      expect(exported[0]?.body).toBe("auth [redacted]");
    } finally {
      await tracingSDK.shutdown().catch(() => {});
    }
  });
});
