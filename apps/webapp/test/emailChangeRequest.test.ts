import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  users: [] as { id: string; email: string; pendingEmail: string | null }[],
  sent: [] as string[],
  limited: false,
}));

vi.mock("~/db.server", () => ({
  $transaction: async () => {
    throw new Error("not used");
  },
  prisma: {
    user: {
      findFirst: async ({ where }: { where: { email?: string; id?: string } }) => {
        state.calls.push("user.findFirst");
        return (
          state.users.find((u) => (where.email ? u.email === where.email : u.id === where.id)) ??
          null
        );
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { pendingEmail: string | null };
      }) => {
        state.calls.push("user.update");
        const user = state.users.find((u) => u.id === where.id);
        if (user) user.pendingEmail = data.pendingEmail;
        return user;
      },
    },
  },
}));

vi.mock("~/env.server", () => ({
  env: { SESSION_SECRET: "test-session-secret", LOGIN_ORIGIN: "http://localhost:3030" },
}));

vi.mock("~/services/rateLimiter.server", () => ({
  createRedisRateLimitClient: () => ({}),
  RateLimiter: class {
    async limit() {
      state.calls.push("limit");
      return { success: !state.limited };
    }
  },
}));

vi.mock("~/services/ssoManagedIdentity.server", () => ({
  getEmailOwnership: async () => "user",
}));

vi.mock("~/services/scheduleEmail.server", () => ({
  scheduleEmail: async (data: { to: string }) => {
    state.sent.push(data.to);
  },
}));

import { requestEmailChange } from "~/services/emailChange.server";

const requester = { id: "user_requester", email: "requester@example.test" };

beforeEach(() => {
  state.calls = [];
  state.sent = [];
  state.limited = false;
  state.users = [
    { ...requester, pendingEmail: null },
    { id: "user_other", email: "taken@example.test", pendingEmail: null },
  ];
});

describe("requestEmailChange", () => {
  it("answers the same for an address in use and a free one", async () => {
    const taken = await requestEmailChange(requester, "taken@example.test");
    const free = await requestEmailChange(requester, "free@example.test");

    expect(taken).toEqual({ ok: true });
    expect(free).toEqual(taken);
  });

  it("keeps the address pending without emailing it when another account has it", async () => {
    await requestEmailChange(requester, "Taken@Example.test");

    expect(state.users[0].pendingEmail).toBe("taken@example.test");
    expect(state.sent).toEqual([]);
  });

  it("emails a confirmation link to a free address", async () => {
    await requestEmailChange(requester, "free@example.test");

    expect(state.users[0].pendingEmail).toBe("free@example.test");
    expect(state.sent).toEqual(["free@example.test"]);
  });

  it("applies the rate limit before looking up the address", async () => {
    await requestEmailChange(requester, "taken@example.test");

    expect(state.calls[0]).toBe("limit");
    expect(state.calls).toContain("user.findFirst");
  });

  it("changes nothing once the rate limit is reached", async () => {
    state.limited = true;

    for (const address of ["taken@example.test", "free@example.test"]) {
      expect(await requestEmailChange(requester, address)).toMatchObject({
        ok: false,
        status: 429,
      });
    }
    expect(state.calls).toEqual(["limit", "limit"]);
    expect(state.users[0].pendingEmail).toBeNull();
    expect(state.sent).toEqual([]);
  });

  it("rejects the account's current address", async () => {
    expect(await requestEmailChange(requester, " Requester@example.test ")).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(state.calls).toEqual([]);
  });
});
