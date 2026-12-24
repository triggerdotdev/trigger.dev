import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "./index.js";

describe("ApiClient listRuns / listProjectRuns timestamp filters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves numeric 0 for from and to in listRuns", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [], pagination: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new ApiClient("https://api.example.com", "tr_dev_test");
    await client.listRuns({ from: 0, to: 0 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get("filter[createdAt][from]")).toBe("0");
    expect(url.searchParams.get("filter[createdAt][to]")).toBe("0");
  });

  it("preserves numeric 0 for from and to in listProjectRuns", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [], pagination: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new ApiClient("https://api.example.com", "tr_dev_test");
    await client.listProjectRuns("proj_123", { from: 0, to: 0 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.get("filter[createdAt][from]")).toBe("0");
    expect(url.searchParams.get("filter[createdAt][to]")).toBe("0");
  });

  it("omits from and to when undefined", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ data: [], pagination: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new ApiClient("https://api.example.com", "tr_dev_test");
    await client.listRuns({});

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.searchParams.has("filter[createdAt][from]")).toBe(false);
    expect(url.searchParams.has("filter[createdAt][to]")).toBe(false);
  });
});