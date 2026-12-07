import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chatExists: vi.fn(),
  answerRated: vi.fn(),
  isImpersonating: false,
}));

vi.mock("~/db.server", () => ({ $replica: {}, prisma: {} }));
vi.mock("~/services/session.server", () => ({
  requireUser: async () => ({
    id: "usr_real",
    admin: false,
    isImpersonating: mocks.isImpersonating,
  }),
  getImpersonatorUserId: async () => "usr_admin",
}));
vi.mock("~/v3/canAccessDashboardAgent.server", () => ({
  canAccessDashboardAgent: async () => true,
}));
vi.mock("~/models/project.server", () => ({
  findProjectWithOrgFlagsBySlug: async () => ({
    id: "proj_real",
    organizationId: "org_real",
    externalRef: "proj_ref_real",
    organization: { featureFlags: {} },
  }),
}));
vi.mock("~/models/runtimeEnvironment.server", () => ({
  findEnvironmentBySlug: async () => ({ id: "env_real", slug: "dev" }),
}));
vi.mock("~/services/dashboardAgent.server", () => ({
  dashboardAgentUserApiOrigin: () => "https://api.trigger.dev",
  isDashboardAgentConfigured: () => true,
  mintDashboardAgentToken: vi.fn(),
  mintDashboardAgentUserActorToken: vi.fn(),
  resolveDashboardAgentRepoSnapshot: async () => null,
  startDashboardAgentSession: vi.fn(),
}));
vi.mock("~/services/dashboardAgentHeadStart.server", () => ({
  startDashboardAgentHeadStart: vi.fn(),
}));
vi.mock("~/services/dashboardAgentDb.server", () => ({ dashboardAgentDb: {} }));
vi.mock("~/services/resolveTriggerUriInOrganization.server", () => ({
  resolveTriggerUrisInOrganization: async () => new Map(),
}));
vi.mock("@internal/dashboard-agent-db", () => ({
  chatExists: mocks.chatExists,
  createChat: vi.fn(),
  getChatMessages: vi.fn(),
  getSession: vi.fn(),
  listChatIdsWithOpenInvestigations: vi.fn(),
  listChats: vi.fn(),
  renameChat: vi.fn(),
  setChatPinned: vi.fn(),
  softDeleteChat: vi.fn(),
}));
vi.mock("~/services/telemetry.server", () => ({
  telemetry: { dashboardAgent: { answerRated: mocks.answerRated } },
}));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { action } from "~/routes/resources.orgs.$organizationSlug.projects.$projectParam.env.$envParam.dashboard-agent";

function rate(fields: Record<string, string | undefined>) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ intent: "rate", chatId: "chat_mine", ...fields })) {
    if (value !== undefined) body.set(key, value);
  }
  return action({
    request: new Request(
      "https://app.trigger.dev/resources/orgs/acme/projects/api/env/dev/dashboard-agent",
      { method: "POST", body }
    ),
    params: { organizationSlug: "acme", projectParam: "api", envParam: "dev" },
    context: {},
  } as any);
}

const IDENTITY = {
  userId: "usr_real",
  organizationId: "org_real",
  projectId: "proj_real",
  environmentId: "env_real",
};

describe("dashboard agent action — rating an answer", () => {
  beforeEach(() => {
    mocks.chatExists.mockReset().mockResolvedValue(true);
    mocks.answerRated.mockReset().mockReturnValue(true);
    mocks.isImpersonating = false;
  });

  it("refuses a chat the caller doesn't own and records nothing", async () => {
    mocks.chatExists.mockResolvedValue(false);

    const response = await rate({ messageId: "msg_1", kind: "rating", rating: "up" });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "Chat not found" });
    expect(mocks.chatExists).toHaveBeenCalledWith(
      {},
      {
        chatId: "chat_mine",
        userId: "usr_real",
        actingUserId: undefined,
        organizationId: "org_real",
      }
    );
    expect(mocks.answerRated).not.toHaveBeenCalled();
  });

  it("records a vote with the caller's identity", async () => {
    const response = await rate({
      messageId: "msg_1",
      kind: "rating",
      rating: "up",
      previousRating: "down",
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, recorded: true });
    expect(mocks.answerRated).toHaveBeenCalledWith({
      ...IDENTITY,
      chatId: "chat_mine",
      messageId: "msg_1",
      kind: "rating",
      rating: "up",
      previousRating: "down",
    });
  });

  it("passes the reasons and trimmed comment of a thumbs-down through", async () => {
    const response = await rate({
      messageId: "msg_1",
      kind: "details",
      rating: "down",
      reasons: JSON.stringify(["incorrect_information", "other"]),
      comment: "  Wrong queue  ",
    });

    expect(response.status).toBe(200);
    expect(mocks.answerRated).toHaveBeenCalledWith({
      ...IDENTITY,
      chatId: "chat_mine",
      messageId: "msg_1",
      kind: "details",
      rating: "down",
      reasons: ["incorrect_information", "other"],
      comment: "Wrong queue",
    });
  });

  it("records a thumbs-down details card submitted empty", async () => {
    const response = await rate({ messageId: "msg_1", kind: "details", rating: "down" });

    expect(response.status).toBe(200);
    expect(mocks.answerRated).toHaveBeenCalledWith({
      ...IDENTITY,
      chatId: "chat_mine",
      messageId: "msg_1",
      kind: "details",
      rating: "down",
    });
    expect(mocks.answerRated.mock.calls[0][0]).not.toHaveProperty("reasons");
    expect(mocks.answerRated.mock.calls[0][0]).not.toHaveProperty("comment");
  });

  it.each([
    ["reasons on a plain vote", { kind: "rating", rating: "down", reasons: '["other"]' }],
    ["a comment on a plain vote", { kind: "rating", rating: "down", comment: "meh" }],
    ["reasons on a thumbs-up", { kind: "details", rating: "up", reasons: '["other"]' }],
    ["a comment on a thumbs-up", { kind: "details", rating: "up", comment: "great" }],
    ["an unknown reason", { kind: "details", rating: "down", reasons: '["rude"]' }],
    ["a duplicate reason", { kind: "details", rating: "down", reasons: '["other","other"]' }],
    ["reasons that aren't JSON", { kind: "details", rating: "down", reasons: "other" }],
    ["an oversized comment", { kind: "details", rating: "down", comment: "x".repeat(4001) }],
    ["an unknown rating", { kind: "rating", rating: "meh" }],
    ["an unknown kind", { kind: "vote", rating: "up" }],
    ["an unknown previous rating", { kind: "rating", rating: "up", previousRating: "meh" }],
    ["an oversized messageId", { kind: "rating", rating: "up", messageId: "m".repeat(129) }],
    ["a missing messageId", { kind: "rating", rating: "up", messageId: undefined }],
  ])("rejects %s", async (_label, fields) => {
    const response = await rate({ messageId: "msg_1", ...fields });

    expect(response.status).toBe(400);
    expect(mocks.answerRated).not.toHaveBeenCalled();
  });

  it("still thanks the user when this instance doesn't record ratings", async () => {
    mocks.answerRated.mockReturnValue(false);

    const response = await rate({ messageId: "msg_1", kind: "rating", rating: "down" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, recorded: false });
  });

  it("records nothing for an admin impersonating the chat's owner", async () => {
    mocks.isImpersonating = true;

    const response = await rate({ messageId: "msg_1", kind: "rating", rating: "up" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, recorded: false });
    expect(mocks.answerRated).not.toHaveBeenCalled();
  });
});
