import { outro } from "@clack/prompts";
import type { Command } from "commander";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { BundleError } from "../build/bundle.js";
import { formatCommandError } from "../utilities/commandError.js";
import { readAuthConfigCurrentProfileName } from "../utilities/configFiles.js";
import { logger } from "../utilities/logger.js";
import { trackCommand, type CommandTracker } from "../utilities/productAnalytics.js";
import { VERSION } from "../version.js";
import { trace } from "@opentelemetry/api";

export const CommonCommandOptions = z.object({
  apiUrl: z.string().optional(),
  logLevel: z.enum(["debug", "info", "log", "warn", "error", "none"]).default("log"),
  skipTelemetry: z.boolean().default(false),
  profile: z.string().default(readAuthConfigCurrentProfileName()),
});

export type CommonCommandOptions = z.infer<typeof CommonCommandOptions>;

export function commonOptions(command: Command) {
  return command
    .option("--profile <profile>", "The login profile to use", readAuthConfigCurrentProfileName())
    .option("-a, --api-url <value>", "Override the API URL")
    .option(
      "-l, --log-level <level>",
      "The CLI log level to use (debug, info, log, warn, error, none). This does not effect the log level of your trigger.dev tasks.",
      "log"
    )
    .option("--skip-telemetry", "Opt-out of sending telemetry");
}

/** True only when `--profile` was passed, not when it fell back to the current profile. */
export function isExplicitProfile(command: Command) {
  return command.getOptionValueSource("profile") === "cli";
}

export class SkipLoggingError extends Error {}
export class SkipCommandError extends Error {}
export class OutroCommandError extends SkipCommandError {}

export async function handleTelemetry(action: () => Promise<void>) {
  try {
    await action();
  } catch (_e) {
    process.exitCode = 1;
  }
}

let activeTracker: CommandTracker | undefined;

// Exits only after the command's analytics event is flushed (bounded), keeping the exit code.
export async function exitAfterTracking(code: number): Promise<never> {
  await activeTracker?.finish(code === 0 ? "success" : "error");
  activeTracker = undefined;
  return process.exit(code);
}

/** `env set` takes a value, which may be a secret, so it is never logged. */
function redactValue(options: unknown) {
  return options && typeof options === "object" && "value" in options
    ? { ...options, value: "[redacted]" }
    : options;
}

export async function wrapCommandAction<T extends z.ZodObject<any>, TResult>(
  name: string,
  schema: T,
  options: unknown,
  action: (opts: z.output<T>) => Promise<TResult>
): Promise<TResult | undefined> {
  let tracker: CommandTracker = { finish: async () => {} };

  try {
    const parsedOptions = schema.safeParse(options);

    if (!parsedOptions.success) {
      throw new Error(fromZodError(parsedOptions.error).toString());
    }

    logger.loggerLevel = parsedOptions.data.logLevel as typeof logger.loggerLevel;

    logger.debug(`Running "${name}" with the following options`, {
      options: redactValue(options),
    });

    tracker = trackCommand(name, {
      skipTelemetry: (parsedOptions.data as { skipTelemetry?: boolean }).skipTelemetry,
      cliVersion: VERSION,
    });

    activeTracker = tracker;
    const result = await action(parsedOptions.data);

    activeTracker = undefined;
    await tracker.finish("success");

    return result;
  } catch (e) {
    await tracker.finish("error");

    if (e instanceof SkipLoggingError) {
      // do nothing
    } else if (e instanceof OutroCommandError) {
      outro(e.message ?? "Operation cancelled");
      process.exit(1);
    } else if (e instanceof SkipCommandError) {
      // do nothing
    } else if (e instanceof BundleError) {
      process.exit(1);
    } else {
      logger.commandError(formatCommandError(e));
    }

    throw e;
  }
}

export const tracer = trace.getTracer("trigger.dev/cli");

export function installExitHandler() {
  process.on("SIGINT", () => {
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    process.exit(0);
  });
}
