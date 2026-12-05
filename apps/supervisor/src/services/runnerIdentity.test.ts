import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RunnerIdentity, sourceAddress } from "./runnerIdentity.js";

// An HTTP server in the run operator's place: the operator's side is covered by its own Rust
// tests, this checks what the supervisor sends and how it reads each answer.
type Answer = (req: IncomingMessage, res: ServerResponse) => void;
let answer: Answer = (_req, res) => res.writeHead(404).end();
const seen: { url?: string; authorization?: string }[] = [];
let server: Server;
let url: string;
let dir: string;
let tokenPath: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization });
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  dir = mkdtempSync(join(tmpdir(), "runner-identity-"));
  tokenPath = join(dir, "token");
  writeFileSync(tokenPath, "projected-token\n");
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  seen.length = 0;
});

const owner = (name: string) => (_req: IncomingMessage, res: ServerResponse) =>
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ name, uid: "u" }));

describe("RunnerIdentity", () => {
  it("reads an IPv4-mapped address as the IPv4 one, and refuses anything else", () => {
    expect(sourceAddress("::ffff:10.0.0.1")).toBe("10.0.0.1");
    expect(sourceAddress("not-an-ip")).toBeUndefined();
    expect(sourceAddress(undefined)).toBeUndefined();
  });

  it("asks for the caller's address with its projected token, and names the owner", async () => {
    answer = owner("runner_a");
    const identity = new RunnerIdentity({ url, tokenPath });

    expect(await identity.runnerIdFor("::ffff:10.0.0.1", { confirm: true })).toBe("runner_a");
    expect(seen).toEqual([
      { url: "/runners/by-ip/10.0.0.1", authorization: "Bearer projected-token" },
    ]);
  });

  it("takes the operator URL with or without a trailing slash", async () => {
    answer = owner("runner_a");
    const identity = new RunnerIdentity({ url: `${url}/`, tokenPath });

    expect(await identity.runnerIdFor("10.0.0.9", { confirm: true })).toBe("runner_a");
    expect(seen[0]?.url).toBe("/runners/by-ip/10.0.0.9");
  });

  it("names nobody the operator does not know", async () => {
    answer = (_req, res) => res.writeHead(404).end();
    const identity = new RunnerIdentity({ url, tokenPath });

    expect(await identity.runnerIdFor("10.0.0.2", { confirm: true })).toBeUndefined();
  });

  // Catches: an answer from a while ago granting access to whoever holds the address now
  it("asks again for anything that grants access, and reuses a recent answer otherwise", async () => {
    answer = owner("runner_a");
    const identity = new RunnerIdentity({ url, tokenPath });

    await identity.runnerIdFor("10.0.0.3", { confirm: true });
    expect(await identity.runnerIdFor("10.0.0.3")).toBe("runner_a");
    expect(seen).toHaveLength(1);
    await identity.runnerIdFor("10.0.0.3", { confirm: true });
    expect(seen).toHaveLength(2);
  });

  // Catches: an operator that is down or refusing being read as an answer
  it("names nobody when the operator fails, and holds the failure a moment", async () => {
    answer = (_req, res) => res.writeHead(503).end("the pod watch has not listed yet");
    const identity = new RunnerIdentity({ url, tokenPath });

    const first = identity.runnerIdFor("10.0.0.4", { confirm: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const second = identity.runnerIdFor("10.0.0.4", { confirm: true });
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it("names nobody when the operator cannot be reached", async () => {
    const identity = new RunnerIdentity({ url: "http://127.0.0.1:1", tokenPath });

    expect(await identity.runnerIdFor("10.0.0.5", { confirm: true })).toBeUndefined();
  });

  // Catches: a stalled operator holding every request from the address
  it("gives up on an operator that never answers", { timeout: 10_000 }, async () => {
    answer = () => {};
    const identity = new RunnerIdentity({ url, tokenPath });

    const started = Date.now();
    expect(await identity.runnerIdFor("10.0.0.6", { confirm: true })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(6_000);
  });
});
