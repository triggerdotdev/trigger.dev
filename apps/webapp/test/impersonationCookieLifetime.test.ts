import { describe, expect, it } from "vitest";
import {
  commitImpersonationSession,
  getImpersonationId,
  getRawImpersonationId,
  setImpersonationId,
} from "~/services/impersonation.server";

async function cookieFor(expiresInSeconds: number) {
  const session = await setImpersonationId("user_target", new Request("http://localhost/admin"), {
    organizationSlugs: ["acme"],
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
  });
  return commitImpersonationSession(session);
}

const maxAge = (cookie: string) => Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);

describe("impersonation cookie lifetime", () => {
  // Catches: the browser dropping the cookie at the session's end, so the server never sees the
  // session lapse and records no end.
  it("outlives a timed session by a short grace, and is inert once the session ends", async () => {
    expect(maxAge(await cookieFor(600))).toBeGreaterThan(600);

    const lapsed = await cookieFor(-1);
    expect(maxAge(lapsed)).toBeGreaterThan(0);
    const request = new Request("http://localhost/orgs/acme", {
      headers: { Cookie: lapsed.split(";")[0] },
    });
    expect(await getImpersonationId(request)).toBeUndefined();
    expect(await getRawImpersonationId(request)).toBe("user_target");
  });
});
