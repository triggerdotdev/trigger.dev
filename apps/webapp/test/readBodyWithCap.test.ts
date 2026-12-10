import { afterEach, describe, expect, it, vi } from "vitest";
import { discardBody, readBodyWithCap } from "~/utils/readBodyWithCap.server";

function streamingRequest(chunks: Uint8Array[], options: { endless?: boolean } = {}) {
  const remaining = [...chunks];
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = remaining.shift();
      if (next) controller.enqueue(next);
      else if (options.endless) return new Promise<void>(() => {});
      else controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request("https://example.com/ingest", {
    method: "POST",
    body,
    // @ts-expect-error duplex isn't in the lib types yet but Node requires it for a stream body
    duplex: "half",
  });
  return { request, remaining: () => remaining.length, cancelled: () => cancelled };
}

const chunk = (n: number) => new Uint8Array(n).fill(122);
const chunks = (count: number, n: number) => Array.from({ length: count }, () => chunk(n));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readBodyWithCap", () => {
  it("returns the full body when under the cap", async () => {
    const { request } = streamingRequest([chunk(100), chunk(100)]);
    const bytes = await readBodyWithCap(request, 1024);
    expect(bytes).not.toBeNull();
    expect(bytes!.byteLength).toBe(200);
  });

  it("returns null and cancels the body when it exceeds the cap", async () => {
    const body = streamingRequest(chunks(3, 1024));
    expect(await readBodyWithCap(body.request, 2048)).toBeNull();
    expect(body.cancelled()).toBe(true);
  });

  it("returns null and reads the rest of the body with discardExcessUpTo", async () => {
    const body = streamingRequest(chunks(4, 1024));
    expect(await readBodyWithCap(body.request, 2048, { discardExcessUpTo: 4096 })).toBeNull();
    await expect.poll(body.remaining).toBe(0);
    expect(body.cancelled()).toBe(false);
  });

  it("counts the bytes already read against discardExcessUpTo", async () => {
    const body = streamingRequest(chunks(6, 1024));
    expect(await readBodyWithCap(body.request, 2048, { discardExcessUpTo: 4096 })).toBeNull();
    await expect.poll(body.cancelled).toBe(true);
  });

  it("treats an empty body as zero bytes", async () => {
    const bytes = await readBodyWithCap(
      new Request("https://example.com/ingest", { method: "POST" }),
      1024
    );
    expect(bytes).not.toBeNull();
    expect(bytes!.byteLength).toBe(0);
  });
});

describe("discardBody", () => {
  it("cancels a body that goes past maxBytes", async () => {
    const body = streamingRequest(chunks(10, 1024));
    discardBody(body.request, 4096);
    await expect.poll(body.cancelled).toBe(true);
    expect(body.remaining()).toBeGreaterThan(0);
  });

  it("cancels a body still arriving after 30 seconds", async () => {
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const body = streamingRequest([chunk(1024)], { endless: true });

    discardBody(body.request, 1024 * 1024);
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    await expect.poll(body.remaining).toBe(0);
    expect(body.cancelled()).toBe(false);

    timeout.abort();
    await expect.poll(body.cancelled).toBe(true);
  });
});
