import { containerTest, redisTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import { deploymentRefusedMessage } from "~/v3/deploymentChecks.server";
import {
  deploymentReviewLimits,
  deploymentReviewThrottle,
  refusalWithReview,
  requestDeploymentReview,
  type DeploymentReviewLimits,
  type DeploymentReviewRequest,
} from "~/v3/deploymentReview.server";
import {
  deploymentRefusedReviewMessage,
  deploymentReviewPath,
  offersDeploymentReview,
  withoutDeploymentReviewLink,
} from "~/utils/deploymentReview";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = "https://cloud.example.com";
const REFUSED_NAME = "DeploymentFailed";
const paying = async () => "paying" as const;

describe("refusalWithReview", () => {
  const deployment = { friendlyId: "deployment_abc123", organizationId: "org_1" };
  const refused = { name: REFUSED_NAME, message: deploymentRefusedMessage(deployment.friendlyId) };

  it("links a refused deploy of an org that pays to its review page", async () => {
    // Catches: a paying org's refusal still sending it to support, or a link that doesn't open
    // this deployment's review page on the dashboard's own origin.
    expect(
      await refusalWithReview(refused, deployment, { planState: paying, origin: ORIGIN })
    ).toEqual({
      name: REFUSED_NAME,
      message: deploymentRefusedReviewMessage(`${ORIGIN}/deployments/deployment_abc123/review`),
      reviewOffered: true,
    });
  });

  it("keeps the support message for an org that doesn't pay, or that billing can't answer for", async () => {
    // Catches: a free org, an unknown plan, a self-hosted install without billing, a billing error
    // or a slow billing getting the review link.
    const answers = [
      async () => "non_paying" as const,
      async () => "unknown" as const,
      async () => "not_configured" as const,
      async () => {
        throw new Error("billing down");
      },
      () => new Promise<"paying">(() => {}),
    ];
    for (const planState of answers) {
      expect(
        await refusalWithReview(refused, deployment, { planState, origin: ORIGIN, timeoutMs: 20 })
      ).toEqual(refused);
    }
  });

  it("leaves every other error alone, without asking billing", async () => {
    // Catches: a "deploy again" answer or another deployment's message getting a review link, or
    // billing asked on every failure.
    const planState = vi.fn(paying);
    const others = [
      {
        name: REFUSED_NAME,
        message:
          "This deployment could not be completed right now. Please deploy again in a few minutes.",
      },
      { name: REFUSED_NAME, message: deploymentRefusedMessage("deployment_other") },
    ];
    for (const error of others) {
      expect(await refusalWithReview(error, deployment, { planState, origin: ORIGIN })).toEqual(
        error
      );
    }
    expect(planState).not.toHaveBeenCalled();
  });
});

describe("offersDeploymentReview", () => {
  it("offers a review only for a failed deploy whose refusal links to its own review page", () => {
    // Catches: the button on a deploy that wasn't refused with a link, on another deployment's
    // link, or on one that isn't failed.
    const friendlyId = "deployment_abc123";
    const linked = {
      message: deploymentRefusedReviewMessage(`${ORIGIN}${deploymentReviewPath(friendlyId)}`),
    };
    expect(offersDeploymentReview({ friendlyId, status: "FAILED", errorData: linked })).toBe(true);
    expect(offersDeploymentReview({ friendlyId, status: "DEPLOYED", errorData: linked })).toBe(
      false
    );
    expect(
      offersDeploymentReview({
        friendlyId,
        status: "FAILED",
        errorData: { message: deploymentRefusedMessage(friendlyId) },
      })
    ).toBe(false);
    expect(
      offersDeploymentReview({
        friendlyId: "deployment_other",
        status: "FAILED",
        errorData: linked,
      })
    ).toBe(false);
    expect(offersDeploymentReview({ friendlyId, status: "FAILED", errorData: null })).toBe(false);
    expect(
      offersDeploymentReview({ friendlyId, status: "FAILED", errorData: { message: 7 } })
    ).toBe(false);
    expect(
      offersDeploymentReview({
        friendlyId,
        status: "FAILED",
        errorData: { message: `Unexpected endpoint: GET ${deploymentReviewPath(friendlyId)}` },
      })
    ).toBe(false);
  });
});

describe("requestDeploymentReview", () => {
  const reviewable = (friendlyId: string) =>
    deploymentRefusedReviewMessage(`${ORIGIN}${deploymentReviewPath(friendlyId)}`);

  async function seedOrg(prisma: PrismaClient) {
    const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });
    return { user, organization, project, environment };
  }

  // `marked`: stored with the mark only a refusal of a paying org gets.
  async function seedDeployment(
    prisma: PrismaClient,
    org: Awaited<ReturnType<typeof seedOrg>>,
    {
      message = reviewable,
      marked = true,
    }: { message?: (friendlyId: string) => string; marked?: boolean } = {}
  ) {
    const friendlyId = uniqueId("deployment");
    return prisma.workerDeployment.create({
      data: {
        friendlyId,
        shortCode: uniqueId("short"),
        contentHash: uniqueId("hash"),
        // Unique per environment.
        version: uniqueId("20260101"),
        projectId: org.project.id,
        environmentId: org.environment.id,
        status: "FAILED",
        failedAt: new Date("2026-01-01T00:00:00Z"),
        errorData: {
          name: REFUSED_NAME,
          message: message(friendlyId),
          ...(marked ? { reviewOffered: true } : {}),
        },
      },
    });
  }

  function sender(delivered: boolean | (() => boolean) = true) {
    const sent: DeploymentReviewRequest[] = [];
    return {
      sent,
      send: async (request: DeploymentReviewRequest) => {
        const ok = typeof delivered === "function" ? delivered() : delivered;
        if (ok) sent.push(request);
        return ok;
      },
    };
  }

  const depsIn = (redisOptions: RedisOptions) => ({
    limits: deploymentReviewLimits({ ...redisOptions, tlsDisabled: true }, uniqueId("review-test")),
    throttle: deploymentReviewThrottle(
      { ...redisOptions, tlsDisabled: true },
      uniqueId("review-attempts")
    ),
  });

  function asker(
    prisma: PrismaClient,
    deps: Parameters<typeof requestDeploymentReview>[2],
    details?: string
  ) {
    return (
      user: { id: string; email: string; isImpersonating?: boolean },
      deployment: { projectId: string; shortCode: string }
    ) =>
      requestDeploymentReview(
        prisma,
        {
          user: { ...user, name: "Ada", displayName: null },
          projectId: deployment.projectId,
          deploymentShortCode: deployment.shortCode,
          details,
        },
        { planState: paying, origin: ORIGIN, ...deps }
      );
  }

  containerTest(
    "sends a member's request for a refused deploy of an org that pays, once per deployment",
    async ({ prisma, redisOptions }) => {
      // Catches: a request missing the deployment, org, project or the requester's text, a
      // deployment reviewed twice, or requests sent at the same moment all getting through.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const s = sender();
      const ask = asker(
        prisma,
        { send: s.send, ...depsIn(redisOptions) },
        "  an AI agent that reviews pull requests  "
      );

      const results = await Promise.all([1, 2, 3].map(() => ask(org.user, deployment)));
      expect(results.filter((r) => r.kind === "sent")).toHaveLength(1);
      expect(results.filter((r) => r.kind === "already_requested")).toHaveLength(2);
      expect(s.sent).toEqual([
        {
          user: { id: org.user.id, email: org.user.email, name: "Ada" },
          organization: { id: org.organization.id, title: org.organization.title },
          project: { name: org.project.name, ref: org.project.externalRef },
          environment: { slug: org.environment.slug, type: "PRODUCTION" },
          deployment: {
            friendlyId: deployment.friendlyId,
            version: deployment.version,
            failedAt: new Date("2026-01-01T00:00:00Z"),
            url: `${ORIGIN}/deployments/${deployment.friendlyId}`,
          },
          details: "an AI agent that reviews pull requests",
        },
      ]);
    }
  );

  containerTest(
    "refuses a user outside the org, an impersonating admin, a deploy no refusal marked, and an org that doesn't pay",
    async ({ prisma, redisOptions }) => {
      // Catches: anyone signed in requesting reviews of other orgs' deployments, a request sent in
      // a customer's name by an admin acting as them, a review of a deploy that wasn't refused
      // with a link, or of one whose client failed it with the link in its own message (the fail
      // API takes any message, not the mark), or a free org getting one by visiting the link; or
      // billing that can't answer in time read as a final no rather than "try again".
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const notLinked = await seedDeployment(prisma, org, {
        message: (id) => deploymentRefusedMessage(id),
        marked: false,
      });
      const forged = await seedDeployment(prisma, org, { marked: false });
      const outsider = await createTestUser(prisma);
      const s = sender();
      const deps = { send: s.send, ...depsIn(redisOptions) };
      const ask = asker(prisma, deps);

      expect(await ask(outsider, deployment)).toEqual({ kind: "not_found" });
      expect(await ask({ ...org.user, isImpersonating: true }, deployment)).toEqual({
        kind: "impersonating",
      });
      expect(await ask(org.user, notLinked)).toEqual({ kind: "not_reviewable" });
      expect(await ask(org.user, forged)).toEqual({ kind: "not_reviewable" });
      expect(
        await asker(prisma, { ...deps, planState: async () => "non_paying" as const })(
          org.user,
          deployment
        )
      ).toEqual({ kind: "not_paying" });
      expect(
        await asker(prisma, {
          ...deps,
          planState: () => new Promise<"paying">(() => {}),
          billingTimeoutMs: 20,
        })(org.user, deployment)
      ).toEqual({ kind: "unavailable" });
      for (const planState of [
        async () => "unknown" as const,
        async () => {
          throw new Error("billing down");
        },
      ]) {
        expect(await asker(prisma, { ...deps, planState })(org.user, deployment)).toEqual({
          kind: "unavailable",
        });
      }
      expect(s.sent).toEqual([]);

      // None of these used up the deployment's request.
      expect(await ask(org.user, deployment)).toEqual({ kind: "sent" });
    }
  );

  containerTest(
    "stops an org at five requests a day, and gives back a request it couldn't deliver",
    async ({ prisma, redisOptions }) => {
      // Catches: an org sending unlimited requests, or a failed delivery using up the
      // deployment's request (so the user can't try again) or one of the org's.
      const org = await seedOrg(prisma);

      const undelivered = await seedDeployment(prisma, org);
      let deliver = false;
      const s = sender(() => deliver);
      const ask = asker(prisma, { send: s.send, ...depsIn(redisOptions) });
      expect(await ask(org.user, undelivered)).toEqual({ kind: "send_failed" });
      deliver = true;
      expect(await ask(org.user, undelivered)).toEqual({ kind: "sent" });

      // The failed attempt was given back to the org too: four more fill its five for the day.
      const results: Awaited<ReturnType<typeof ask>>[] = [];
      for (let i = 0; i < 4; i++) {
        results.push(await ask(org.user, await seedDeployment(prisma, org)));
      }
      expect(results).toEqual(Array(4).fill({ kind: "sent" }));
      const overLimit = await seedDeployment(prisma, org);
      expect(await ask(org.user, overLimit)).toEqual({ kind: "organization_limit" });
      expect(s.sent).toHaveLength(5);
    }
  );

  containerTest("refuses when the limits can't be read", async ({ prisma, redisOptions }) => {
    // Catches: a Redis outage letting every request through without limits.
    const org = await seedOrg(prisma);
    const deployment = await seedDeployment(prisma, org);
    const { maxRetriesPerRequest: _retries, ...options } = redisOptions;
    const unreachable = deploymentReviewLimits(
      { ...options, port: 1, tlsDisabled: true },
      uniqueId("review-test")
    );
    const s = sender();
    expect(
      await asker(prisma, { ...depsIn(redisOptions), send: s.send, limits: unreachable })(
        org.user,
        deployment
      )
    ).toEqual({ kind: "unavailable" });
    expect(s.sent).toEqual([]);
  });

  containerTest(
    "answers a repeat of a sent request without asking billing",
    async ({ prisma, redisOptions }) => {
      // Catches: every repeat of a request already sent asking billing again.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      let billingCalls = 0;
      const ask = asker(prisma, {
        ...depsIn(redisOptions),
        send: sender().send,
        planState: async () => {
          billingCalls += 1;
          return "paying" as const;
        },
      });
      expect(await ask(org.user, deployment)).toEqual({ kind: "sent" });
      expect(await ask(org.user, deployment)).toEqual({ kind: "already_requested" });
      expect(billingCalls).toBe(1);
    }
  );

  redisTest(
    "frees a held request that was never confirmed, and keeps a confirmed one",
    async ({ redisOptions }) => {
      // Catches: a request lost between being held and sent (a crash, a lost Redis reply)
      // blocking its deployment for 30 days, or a delivered one freed when the hold runs out.
      const limits = deploymentReviewLimits(
        { ...redisOptions, tlsDisabled: true },
        uniqueId("review-test"),
        { pendingSeconds: 1 }
      );
      const delivered = await limits.reserve("deployment_sent", "org_1");
      if (typeof delivered !== "object") throw new Error(`not held: ${delivered}`);
      await delivered.confirm();
      const lost = await limits.reserve("deployment_lost", "org_1");
      expect(typeof lost).toBe("object");
      // The lost one's one-second hold runs out; the confirmed one stays taken.
      await vi.waitFor(
        async () =>
          expect(typeof (await limits.reserve("deployment_lost", "org_1"))).toBe("object"),
        { timeout: 5_000, interval: 100 }
      );
      expect(await limits.reserve("deployment_sent", "org_1")).toBe("already_requested");
    }
  );

  redisTest(
    "never lets a request given back late free another request's hold",
    async ({ redisOptions }) => {
      // Catches: a request whose sending outlasted its hold giving it back after a second request
      // took the deployment, freeing it for a third (duplicate threads).
      const limits = deploymentReviewLimits(
        { ...redisOptions, tlsDisabled: true },
        uniqueId("review-test"),
        { pendingSeconds: 1 }
      );
      const late = await limits.reserve("deployment_1", "org_1");
      if (typeof late !== "object") throw new Error(`not held: ${late}`);
      let second: Awaited<ReturnType<typeof limits.reserve>> = "already_requested";
      await vi.waitFor(
        async () => {
          second = await limits.reserve("deployment_1", "org_1");
          expect(typeof second).toBe("object");
        },
        { timeout: 5_000, interval: 100 }
      );
      await late.release();
      expect(await limits.reserve("deployment_1", "org_1")).toBe("already_requested");
    }
  );

  containerTest(
    "gives back a request whose sending threw, so it can be sent again",
    async ({ prisma, redisOptions }) => {
      // Catches: a send that throws (rather than answering false) keeping the deployment and the
      // org's count taken, with nothing sent.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const deps = depsIn(redisOptions);
      const throwing = asker(prisma, {
        ...deps,
        send: async () => {
          throw new Error("plain down");
        },
      });
      expect(await throwing(org.user, deployment)).toEqual({ kind: "send_failed" });
      const s = sender();
      expect(await asker(prisma, { ...deps, send: s.send })(org.user, deployment)).toEqual({
        kind: "sent",
      });
      expect(s.sent).toHaveLength(1);
    }
  );

  containerTest(
    "keeps the request held when sending doesn't answer in time",
    async ({ prisma, redisOptions }) => {
      // Catches: a send that may still be delivered being given back, so a retry sends it twice.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const deps = depsIn(redisOptions);
      const hung = asker(prisma, {
        ...deps,
        send: () => new Promise<boolean>(() => {}),
        sendTimeoutMs: 50,
      });
      expect(await hung(org.user, deployment)).toEqual({ kind: "send_unconfirmed" });
      const retry = asker(prisma, { ...deps, send: sender().send });
      expect(await retry(org.user, deployment)).toEqual({ kind: "already_requested" });
    }
  );

  containerTest(
    "keeps a request whose sending answers after the timeout",
    async ({ prisma, redisOptions }) => {
      // Catches: a thread Plain created after the timeout going unrecorded, so a retry once the
      // hold runs out opens a second one.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const redis = { ...redisOptions, tlsDisabled: true };
      const limits = deploymentReviewLimits(redis, uniqueId("review-test"), { pendingSeconds: 1 });
      let delivered = false;
      const late = asker(prisma, {
        ...depsIn(redisOptions),
        limits,
        sendTimeoutMs: 20,
        send: () =>
          new Promise<boolean>((resolve) =>
            setTimeout(() => {
              delivered = true;
              resolve(true);
            }, 100)
          ),
      });
      expect(await late(org.user, deployment)).toEqual({ kind: "send_unconfirmed" });
      await vi.waitFor(() => expect(delivered).toBe(true), { timeout: 5_000, interval: 20 });

      // A one-second hold taken now runs out after the request's own would have.
      const probe = deploymentReviewLimits(redis, uniqueId("review-probe"), { pendingSeconds: 1 });
      await probe.reserve("probe", "org_probe");
      await vi.waitFor(
        async () => expect(typeof (await probe.reserve("probe", "org_probe"))).toBe("object"),
        { timeout: 5_000, interval: 100 }
      );
      const retry = asker(prisma, { ...depsIn(redisOptions), limits, send: sender().send });
      expect(await retry(org.user, deployment)).toEqual({ kind: "already_requested" });
    }
  );

  containerTest(
    "gives back a request whose sending fails after the timeout",
    async ({ prisma, redisOptions }) => {
      // Catches: a late failure keeping the deployment held and its org's slot for the day.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      const limits = deploymentReviewLimits(
        { ...redisOptions, tlsDisabled: true },
        uniqueId("review-test")
      );
      let released = false;
      const watched: DeploymentReviewLimits = {
        ...limits,
        reserve: async (deploymentId, organizationId) => {
          const reservation = await limits.reserve(deploymentId, organizationId);
          if (typeof reservation !== "object") return reservation;
          return {
            ...reservation,
            release: async () => {
              await reservation.release();
              released = true;
            },
          };
        },
      };
      const late = asker(prisma, {
        ...depsIn(redisOptions),
        limits: watched,
        sendTimeoutMs: 20,
        send: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
      });
      expect(await late(org.user, deployment)).toEqual({ kind: "send_unconfirmed" });
      await vi.waitFor(() => expect(released).toBe(true), { timeout: 5_000, interval: 20 });

      const retry = asker(prisma, { ...depsIn(redisOptions), limits, send: sender().send });
      expect(await retry(org.user, deployment)).toEqual({ kind: "sent" });
    }
  );

  it("shows a refused deploy's message without its link, and other messages unchanged", () => {
    // Catches: the page showing the raw link next to its button, or cutting another message short.
    const id = "deployment_abc123";
    const url = `https://app.example.com${deploymentReviewPath(id)}`;
    const refused = deploymentRefusedReviewMessage(url);
    const shown = withoutDeploymentReviewLink(refused, id);
    expect(shown).not.toContain(url);
    expect(shown.endsWith(".")).toBe(true);
    expect(refused.startsWith(shown.slice(0, -1))).toBe(true);
    for (const other of [
      "Build failed: exit code 1",
      `Unexpected endpoint: GET ${deploymentReviewPath(id)}`,
      `${refused} (retried)`,
    ]) {
      expect(withoutDeploymentReviewLink(other, id)).toBe(other);
    }
    expect(withoutDeploymentReviewLink(refused, "deployment_other")).toBe(refused);
  });

  containerTest(
    "stops a user at ten attempts a minute, before asking billing",
    async ({ prisma, redisOptions }) => {
      // Catches: one user sending requests without end, each of which asks billing.
      const org = await seedOrg(prisma);
      const deployment = await seedDeployment(prisma, org);
      let billingCalls = 0;
      const ask = asker(prisma, {
        ...depsIn(redisOptions),
        send: sender().send,
        planState: async () => {
          billingCalls += 1;
          return "non_paying" as const;
        },
      });
      const results: Awaited<ReturnType<typeof ask>>[] = [];
      for (let i = 0; i < 11; i++) results.push(await ask(org.user, deployment));
      expect(results.slice(0, 10)).toEqual(Array(10).fill({ kind: "not_paying" }));
      expect(results[10]).toEqual({ kind: "too_many_attempts" });
      expect(billingCalls).toBe(10);
    }
  );
});
