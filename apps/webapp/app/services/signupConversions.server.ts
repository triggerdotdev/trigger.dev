import type {
  SignupConversionJob,
  SignupConversionPage,
  SignupConversionsController,
  SignupConversionsPlugin,
  SignupConversionUser,
} from "@trigger.dev/plugins";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";

const MODULE_NAME = "@triggerdotdev/plugins/signup-conversions";

type MaybeController = Promise<SignupConversionsController | null>;

/**
 * Loads the plugin. Null when it isn't installed (self-hosted). With REQUIRE_PLUGINS=1 a plugin
 * that doesn't load throws; the page path catches it.
 */
export async function loadSignupConversionsController({
  requirePlugins,
  moduleName = MODULE_NAME,
}: {
  requirePlugins: boolean;
  moduleName?: string;
}): Promise<SignupConversionsController | null> {
  try {
    const plugin = (
      (await import(/* @vite-ignore */ moduleName)) as { default: SignupConversionsPlugin }
    ).default;
    return plugin.create();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (requirePlugins) {
      throw new Error(`REQUIRE_PLUGINS=1 but plugin "${moduleName}" did not load: ${message}`, {
        cause: error,
      });
    }
    return null;
  }
}

// Lazy, so tests that pass a controller never load the startup config.
function getController(): MaybeController {
  return singleton("signupConversionsController", async () => {
    const { env } = await import("~/env.server");
    return loadSignupConversionsController({ requirePlugins: env.REQUIRE_PLUGINS === "1" });
  });
}

/** Only what the plugin needs: never the rest of the user row. */
export function signupConversionUser(user: {
  id: string;
  createdAt: Date;
  onboardingData: unknown;
}): SignupConversionUser {
  const data = user.onboardingData;
  const role =
    typeof data === "object" && data !== null && "role" in data && typeof data.role === "string"
      ? data.role
      : undefined;
  return role
    ? { id: user.id, createdAt: user.createdAt, role }
    : { id: user.id, createdAt: user.createdAt };
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// A slow queue must never hold up a sign-up page.
const ENQUEUE_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Asks the plugin what to do on a sign-up page and queues its conversions, each on its own: one
 * failing never blocks another. Returns the cookies of the jobs that were queued. Never throws: a
 * missing or broken plugin means no conversion, never a broken page.
 */
export async function signupConversionsForPage(
  request: Request,
  user: SignupConversionUser,
  {
    controller,
    enqueue = enqueueSignupConversionJob,
    enqueueTimeoutMs = ENQUEUE_TIMEOUT_MS,
  }: {
    controller?: MaybeController;
    enqueue?: (job: SignupConversionJob) => Promise<void>;
    enqueueTimeoutMs?: number;
  } = {}
): Promise<{ setCookies: string[] }> {
  let page: SignupConversionPage;
  try {
    const plugin = await (controller ?? getController());
    if (!plugin) return { setCookies: [] };
    page = await plugin.onSignupPage({ request, user });
    if (!Array.isArray(page?.jobs)) throw new Error("plugin returned no jobs array");
  } catch (error) {
    logger.error("Sign-up conversions failed on a sign-up page", { error: errorMessage(error) });
    return { setCookies: [] };
  }

  // Queued together, so the page waits at most one deadline however many jobs there are.
  const results = await Promise.allSettled(
    page.jobs.map((job) => withTimeout(enqueue(job), enqueueTimeoutMs))
  );
  const setCookies: string[] = [];
  results.forEach((result, index) => {
    const job = page.jobs[index]!;
    if (result.status === "fulfilled") {
      if (job.setCookie) setCookies.push(job.setCookie);
    } else {
      logger.error("Could not queue a sign-up conversion", {
        jobId: job.id,
        error: errorMessage(result.reason),
      });
    }
  });
  return { setCookies };
}

export const SignupConversionJobSchema = z.object({
  id: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

export const signupConversionJob = {
  schema: SignupConversionJobSchema,
  visibilityTimeoutMs: 60_000,
  retry: { maxAttempts: 5, minTimeoutInMs: 30_000, maxTimeoutInMs: 10 * 60_000, factor: 2 },
};

async function enqueueSignupConversionJob(job: SignupConversionJob) {
  // Lazy: a static import would pull the worker into the root loader's module graph.
  const { commonWorker } = await import("~/v3/commonWorker.server");
  const { setCookie: _cookie, ...queued } = job;
  await commonWorker.enqueueOnce({ id: job.id, job: "signupConversions.send", payload: queued });
}

/** Runs one queued conversion. A missing plugin drops it: there's nothing to send it with. */
export async function runSignupConversionJob(
  job: z.infer<typeof SignupConversionJobSchema>,
  controller?: MaybeController
): Promise<void> {
  const plugin = await (controller ?? getController());
  if (!plugin) {
    logger.warn("Dropped a sign-up conversion: plugin not loaded", { jobId: job.id });
    return;
  }
  await plugin.sendJob(job as SignupConversionJob);
}
