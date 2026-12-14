import { alwaysExternal } from "@trigger.dev/core/v3/build";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { fetchForcedExternals } from "./externals.js";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

type ReceivedRequest = { path?: string; headers: IncomingHttpHeaders };

async function serveForcedExternals(
  status: number,
  body: unknown
): Promise<{ url: string; requests: ReceivedRequest[] }> {
  const requests: ReceivedRequest[] = [];
  server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/externals.json`;
  return { url, requests };
}

describe("fetchForcedExternals", () => {
  test("returns the served list and records it as fetched", async () => {
    const { url } = await serveForcedExternals(200, { externals: ["served-only"] });

    expect(await fetchForcedExternals(url)).toEqual({
      externals: ["served-only"],
      source: "fetched",
    });
  });

  // characterization: the headers CliApiClient.retrieveExternals sent (a JSON content type, no
  // authorization header), checked against a URL the test supplies. The default URL
  // resolveAlwaysExternal() passes is not exercised here.
  test("asks the supplied URL for the list as JSON with no authorization header", async () => {
    const { url, requests } = await serveForcedExternals(200, { externals: ["served-only"] });

    await fetchForcedExternals(url);

    expect(requests.map(({ path }) => path)).toEqual(["/externals.json"]);
    expect(requests[0]!.headers["content-type"]).toBe("application/json");
    expect(requests[0]!.headers).not.toHaveProperty("authorization");
  });

  test("falls back to the built-in list when the response is not a list", async () => {
    const { url } = await serveForcedExternals(200, { unexpected: true });

    expect(await fetchForcedExternals(url)).toEqual({
      externals: alwaysExternal,
      source: "built-in",
    });
  });
});
