import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { zodfetch } from "./core.js";

// Real waits: Retry-After is whole seconds, so these tests take a few seconds each.
const retry = { maxAttempts: 2, minTimeoutInMs: 10, maxTimeoutInMs: 20, factor: 1 };

describe("zodfetch with Retry-After on 503", () => {
  let server: Server;
  let url: string;
  // How many 503s (with Retry-After: 1) the server sends before answering 200.
  let unavailableFor: number;
  let bodies: string[];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        bodies.push(data);
        if (bodies.length <= unavailableFor) {
          res.writeHead(503, { "retry-after": "1", "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Buffered trigger could not be stored" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "item_1" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/buffer`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(() => {
    bodies = [];
  });

  const call = (options: { retryAfterBudgetMs?: number }) =>
    zodfetch(
      z.object({ id: z.string() }),
      url,
      { method: "POST", body: '{"requestId":"r1"}' },
      { retry, ...options }
    ).then(
      (data) => data,
      (error: { status?: number }) => error.status
    );

  // Catches: a buffered trigger giving up after its few normal attempts during a store outage,
  // although the server asked it to come back.
  it("retries past maxAttempts at the server's pace, with the same body", async () => {
    unavailableFor = 3;
    const startedAt = Date.now();

    expect(await call({ retryAfterBudgetMs: 60_000 })).toEqual({ id: "item_1" });
    expect(bodies).toEqual(Array(4).fill('{"requestId":"r1"}'));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3_000);
  }, 15_000);

  it("gives up once the next wait would pass the budget", async () => {
    unavailableFor = Infinity;

    expect(await call({ retryAfterBudgetMs: 2_500 })).toBe(503);
    // Waits of 1 to 2s each fit at most twice into 2.5s.
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect(bodies.length).toBeLessThanOrEqual(3);
  }, 15_000);

  // Catches: other operations (webhook replay asks for 60s) losing their normal retries to the
  // buffer route's Retry-After budget.
  it("leaves Retry-After to the normal attempts when the request didn't opt in", async () => {
    unavailableFor = Infinity;

    // With the budget it would keep going past maxAttempts (and time out the test).
    expect(await call({})).toBe(503);
    expect(bodies).toHaveLength(2);
  });
});
