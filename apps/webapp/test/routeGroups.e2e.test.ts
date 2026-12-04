/**
 * Requires a pre-built webapp: pnpm run build --filter webapp
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestServer } from "@internal/testcontainers/webapp";
import { startTestServer } from "@internal/testcontainers/webapp";

vi.setConfig({ testTimeout: 60_000 });

let server: TestServer;

beforeAll(async () => {
  server = await startTestServer({ extraEnv: { ROUTE_GROUPS: "secret-proxy" } });
}, 180_000);

afterAll(async () => {
  await server?.stop();
}, 120_000);

describe("ROUTE_GROUPS=secret-proxy", () => {
  it("serves the health check and refuses routes outside its groups", async () => {
    expect((await server.webapp.fetch("/healthcheck")).status).toBe(200);
    expect((await server.webapp.fetch("/api/v1/whoami")).status).toBe(404);
    expect((await server.webapp.fetch("/login")).status).toBe(404);
  });

  it("refuses Socket.IO handshakes", async () => {
    const response = await server.webapp.fetch("/socket.io/?EIO=4&transport=polling");
    expect(response.status).toBe(403);
  });
});
