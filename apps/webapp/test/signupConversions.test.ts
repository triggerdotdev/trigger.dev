import type { SignupConversionsController } from "@trigger.dev/plugins";
import { describe, expect, it } from "vitest";
import {
  loadSignupConversionsController,
  runSignupConversionJob,
  signupConversionsForPage,
  signupConversionUser,
} from "~/services/signupConversions.server";
import {
  enteringSignupConversionPage,
  isSignupConversionPage,
} from "~/utils/signupConversionPages";

const user = { id: "user_1", createdAt: new Date() };
const request = new Request("https://cloud.trigger.dev/orgs/new");

function controller(
  overrides: Partial<SignupConversionsController> = {}
): Promise<SignupConversionsController> {
  return Promise.resolve({
    onSignupPage: async () => ({
      jobs: [
        { id: "x:user_1", payload: { provider: "x" }, setCookie: "x_sent=1" },
        { id: "google:user_1", payload: { provider: "google" }, setCookie: "g_sent=1" },
      ],
    }),
    sendJob: async () => {},
    ...overrides,
  });
}

const noPlugin = Promise.resolve(null);

describe("loadSignupConversionsController", () => {
  it("is null when the plugin isn't installed (self-hosted)", async () => {
    await expect(
      loadSignupConversionsController({ requirePlugins: false, moduleName: "@nope/missing-plugin" })
    ).resolves.toBeNull();
  });

  it("throws with REQUIRE_PLUGINS=1 when the plugin doesn't load", async () => {
    await expect(
      loadSignupConversionsController({ requirePlugins: true, moduleName: "@nope/missing-plugin" })
    ).rejects.toThrow(/REQUIRE_PLUGINS=1/);
  });

  it("creates the plugin from its module", async () => {
    const loaded = await loadSignupConversionsController({
      requirePlugins: true,
      moduleName: new URL("./fixtures/signupConversionsTestPlugin.ts", import.meta.url).pathname,
    });
    await expect(loaded!.onSignupPage({ request, user })).resolves.toEqual({
      jobs: [{ id: "f1", payload: {}, setCookie: "fixture=1" }],
    });
  });
});

describe("signupConversionsForPage", () => {
  it("queues every job and returns the cookies of the queued ones", async () => {
    const queued: string[] = [];
    const result = await signupConversionsForPage(request, user, {
      controller: controller(),
      enqueue: async (job) => {
        queued.push(job.id);
      },
    });
    expect(queued).toEqual(["x:user_1", "google:user_1"]);
    expect(result).toEqual({ setCookies: ["x_sent=1", "g_sent=1"] });
  });

  it("queues each job on its own: one failing doesn't block or unmark the others", async () => {
    const queued: string[] = [];
    const result = await signupConversionsForPage(request, user, {
      controller: controller(),
      enqueue: async (job) => {
        if (job.id.startsWith("x:")) throw new Error("redis down");
        queued.push(job.id);
      },
    });
    expect(queued).toEqual(["google:user_1"]);
    expect(result).toEqual({ setCookies: ["g_sent=1"] });
  });

  it("starts every enqueue together rather than one after another", async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const pending = signupConversionsForPage(request, user, {
      controller: controller(),
      enqueue: async (job) => {
        started.push(job.id);
        await gate;
      },
    });
    // Let the plugin answer; neither enqueue has finished yet.
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(["x:user_1", "google:user_1"]);
    release();
    await expect(pending).resolves.toEqual({ setCookies: ["x_sent=1", "g_sent=1"] });
  });

  it("gives up on an enqueue that never finishes, keeping the others", async () => {
    const result = await signupConversionsForPage(request, user, {
      controller: controller(),
      enqueueTimeoutMs: 20,
      enqueue: (job) => (job.id.startsWith("x:") ? new Promise(() => {}) : Promise.resolve()),
    });
    expect(result).toEqual({ setCookies: ["g_sent=1"] });
  });

  it("contains a plugin that returns no jobs array", async () => {
    const malformed = controller({
      onSignupPage: async () => ({ jobs: null }) as unknown as { jobs: [] },
    });
    await expect(
      signupConversionsForPage(request, user, { controller: malformed })
    ).resolves.toEqual({ setCookies: [] });
  });

  it("never breaks the page: no plugin, a broken plugin or a failed load all mean no conversion", async () => {
    const none = { setCookies: [] };
    await expect(
      signupConversionsForPage(request, user, { controller: noPlugin })
    ).resolves.toEqual(none);
    const broken = controller({
      onSignupPage: async () => {
        throw new Error("boom");
      },
    });
    await expect(signupConversionsForPage(request, user, { controller: broken })).resolves.toEqual(
      none
    );
    const failedLoad = loadSignupConversionsController({
      requirePlugins: true,
      moduleName: "@nope/missing-plugin",
    });
    await expect(
      signupConversionsForPage(request, user, { controller: failedLoad })
    ).resolves.toEqual(none);
  });
});

describe("signupConversionUser", () => {
  const row = { id: "user_1", createdAt: new Date("2026-12-08T00:00:00Z") };

  it("passes the onboarding role and nothing else from the user row", () => {
    const fullRow = {
      ...row,
      email: "someone@example.com",
      name: "Someone",
      onboardingData: { role: "Some role", referralSource: "Event" },
    };
    expect(signupConversionUser(fullRow)).toEqual({ ...row, role: "Some role" });
  });

  it("leaves the role out before onboarding or when it isn't a string", () => {
    for (const onboardingData of [null, undefined, "role", [], {}, { role: 7 }, { role: "" }]) {
      expect(signupConversionUser({ ...row, onboardingData })).toEqual(row);
    }
  });
});

describe("runSignupConversionJob", () => {
  const job = { id: "j1", payload: { a: 1 } };

  it("hands the job to the plugin", async () => {
    const sent: unknown[] = [];
    await runSignupConversionJob(
      job,
      controller({
        sendJob: async (j) => {
          sent.push(j);
        },
      })
    );
    expect(sent).toEqual([job]);
  });

  it("drops it without a plugin", async () => {
    await expect(runSignupConversionJob(job, noPlugin)).resolves.toBeUndefined();
  });

  it("lets the plugin's retryable errors through so the worker retries", async () => {
    const failing = controller({
      sendJob: async () => {
        throw new Error("503");
      },
    });
    await expect(runSignupConversionJob(job, failing)).rejects.toThrow("503");
  });
});

describe("sign-up pages", () => {
  it("only matches the sign-up pages, ignoring case, encoding and a trailing slash", () => {
    for (const pathname of [
      "/confirm-basic-details",
      "/orgs/new",
      "/Orgs/New",
      "/orgs/new/",
      "/%6Frgs/new",
    ]) {
      expect(isSignupConversionPage(pathname)).toBe(true);
    }
    for (const pathname of ["/", "/orgs/acme/projects/web", "/vercel/onboarding"]) {
      expect(isSignupConversionPage(pathname)).toBe(false);
    }
  });

  it("re-runs root data when navigating into a sign-up page", () => {
    const url = (path: string) => new URL(`https://cloud.trigger.dev${path}`);
    expect(enteringSignupConversionPage(url("/orgs/acme"), url("/orgs/new"))).toBe(true);
    expect(enteringSignupConversionPage(url("/orgs/new"), url("/orgs/new"))).toBe(false);
  });
});
