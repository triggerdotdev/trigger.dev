import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { requestGrant, signGrant, verifyGrant } from "./gated-grant";
import { hasSignedInHint } from "./reader";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

// Catches: every anonymous docs view asking the dashboard who is reading.
it("asks the dashboard only when its signed-in hint is set", () => {
  expect(hasSignedInHint("")).toBe(false);
  expect(hasSignedInHint("ph_session=x; theme=dark")).toBe(false);
  expect(hasSignedInHint("docs_signed_in=")).toBe(false);
  expect(hasSignedInHint("not_docs_signed_in=1")).toBe(false);
  expect(hasSignedInHint("docs_signed_in=1")).toBe(true);
  expect(hasSignedInHint("theme=dark; docs_signed_in=1; ph=1")).toBe(true);
});

// Catches: a grant refused after the key pair is rotated leaving gated docs empty until it
// expires, every gated fetch on a page renewing it separately (also one refused after that
// renewal failed), and a failed renewal never retried by a later fetch.
it("renews a refused grant once per page, and again after a failed renewal", async () => {
  // The dashboard signs with the old pair's key, fails once, then signs with the new pair's; the
  // docs verify with the new.
  const [old, current] = [keyPair(), keyPair()];
  const replies = [old, 503, current] as const;
  let meCalls = 0;
  let renewalFailed = () => {};
  const failed = new Promise<void>((done) => (renewalFailed = done));
  const server = createServer((req, res) => {
    if (req.url === "/resources/docs/me") {
      const reply = replies[Math.min(meCalls++, 2)]!;
      // Slow enough that every refused fetch in the batch finds this renewal in flight.
      if (reply === 503)
        return setTimeout(() => {
          res.writeHead(503).end();
          renewalFailed();
        }, 200);
      const { privateKey } = reply;
      const flags = ["hasDocsPanel" as const];
      const grant = signGrant({ userId: "u1", flags, exp: Date.now() / 1000 + 600 }, privateKey);
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify({ user: { id: "u1" }, organizations: [], docsFlags: flags, grant })
      );
    }
    const auth = new Request("http://x", {
      headers: { authorization: req.headers.authorization ?? "" },
    });
    const status = verifyGrant(requestGrant(auth), current.publicKey) ? 200 : 401;
    // The "late" section is refused only once the failed renewal has been answered and handled.
    if (req.url?.includes("late"))
      // At most a second, so a client that never renews fails the assertions instead of hanging.
      return void Promise.race([failed, new Promise((done) => setTimeout(done, 1000))]).then(() =>
        setTimeout(() => res.writeHead(status).end(), 50)
      );
    res.writeHead(status).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_DOCS_PERSONALIZATION", "1");
  vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL", origin);
  // The browser pieces reader.ts reads; fetch resolves the docs' own paths as a page would.
  vi.stubGlobal("document", { cookie: "docs_signed_in=1", addEventListener() {} });
  vi.stubGlobal("window", { location: { href: `${origin}/docs/queues` } });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
    realFetch(new URL(url, origin), init)
  );
  try {
    const { fetchGated } = await import("./reader");
    const sections = ["ab12", "cd34", "late"].map((id) => fetchGated(`section/${id}`));
    expect((await Promise.all(sections)).map((r) => r?.status)).toEqual([401, 401, 401]);
    expect(meCalls).toBe(2);
    expect((await fetchGated("section/ab12"))?.status).toBe(200);
    expect(meCalls).toBe(3);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server.close();
  }
});
