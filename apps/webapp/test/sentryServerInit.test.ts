import * as Sentry from "@sentry/remix";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("sentry.server", () => {
  const previousDsn = process.env.SENTRY_DSN;
  const previousSampleRate = process.env.SENTRY_TRACES_SAMPLE_RATE;

  beforeAll(async () => {
    process.env.SENTRY_DSN = "https://public@example.invalid/1";
    delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    await import("../sentry.server");
  });

  afterAll(async () => {
    await Sentry.close(0);
    if (previousDsn === undefined) delete process.env.SENTRY_DSN;
    else process.env.SENTRY_DSN = previousDsn;
    if (previousSampleRate !== undefined)
      process.env.SENTRY_TRACES_SAMPLE_RATE = previousSampleRate;
  });

  it("initializes the Sentry client", () => {
    expect(Sentry.getClient()).toBeDefined();
  });

  it("keeps v10's logs and metrics buffers off and tracing disabled", () => {
    const options = Sentry.getClient()!.getOptions();
    expect(options.enableLogs).toBe(false);
    expect(options.enableMetrics).toBe(false);
    expect(options.tracesSampleRate).toBeUndefined();
    expect(options.tracesSampler).toBeUndefined();
  });
});
