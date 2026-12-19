import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { z } from "zod/v4";
import { describe, expect, it } from "vitest";
import { zodfetchCursorPage } from "./core.js";

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

async function recordCursorQueries(count: number) {
  const queries: URLSearchParams[] = [];
  const server = await serve((request, response) => {
    queries.push(new URL(request.url ?? "/", "http://localhost").searchParams);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: [], pagination: { next: "nextId", previous: "prevId" } }));
  });
  return { queries, server };
}

describe("cursor pagination directions", () => {
  it("sends only the backward cursor when going back a page", async () => {
    const { queries, server } = await recordCursorQueries(3);
    try {
      const first = await zodfetchCursorPage(z.string(), `${server.url}/items`, { limit: 1 });
      const second = await first.getNextPage();
      await second.getPreviousPage();

      expect(queries).toHaveLength(3);
      expect(queries[1].get("page[after]")).toBe("nextId");
      expect(queries[2].get("page[size]")).toBe("1");
      expect(queries[2].get("page[before]")).toBe("prevId");
      expect(queries[2].get("page[after]")).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("sends only the forward cursor when going forward again", async () => {
    const { queries, server } = await recordCursorQueries(3);
    try {
      const first = await zodfetchCursorPage(z.string(), `${server.url}/items`, { limit: 1 });
      const previous = await first.getPreviousPage();
      await previous.getNextPage();

      expect(queries).toHaveLength(3);
      expect(queries[1].get("page[before]")).toBe("prevId");
      expect(queries[2].get("page[size]")).toBe("1");
      expect(queries[2].get("page[after]")).toBe("nextId");
      expect(queries[2].get("page[before]")).toBeNull();
    } finally {
      await server.close();
    }
  });
});
