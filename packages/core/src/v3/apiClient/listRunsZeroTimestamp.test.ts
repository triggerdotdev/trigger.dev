import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./index.js";

function mockEmptyRunsFetch() {
  const urls: URL[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    urls.push(new URL(raw));
    return new Response(JSON.stringify({ data: [], pagination: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { urls, fetchMock };
}

describe("ApiClient listRuns zero timestamp filters", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("includes filter[createdAt][from] and filter[createdAt][to] when numeric 0 is passed", async () => {
    const { urls } = mockEmptyRunsFetch();
    const client = new ApiClient("http://localhost:3000", "tr_pat_test");

    await client.listRuns({ from: 0, to: 0 });
    await client.listRuns({ from: new Date(0), to: new Date(0) });
    await client.listRuns({ from: 1, to: 1 });
    await client.listRuns({});

    expect(urls.map((u) => u.searchParams.get("filter[createdAt][from]"))).toEqual([
      "0",
      "0",
      "1",
      null,
    ]);
    expect(urls.map((u) => u.searchParams.get("filter[createdAt][to]"))).toEqual([
      "0",
      "0",
      "1",
      null,
    ]);
  });

  it("preserves numeric 0 bounds for listProjectRuns", async () => {
    const { urls } = mockEmptyRunsFetch();
    const client = new ApiClient("http://localhost:3000", "tr_pat_test");

    await client.listProjectRuns("proj_123", { from: 0, to: 0 });

    expect(urls[0]?.searchParams.get("filter[createdAt][from]")).toBe("0");
    expect(urls[0]?.searchParams.get("filter[createdAt][to]")).toBe("0");
  });
});
