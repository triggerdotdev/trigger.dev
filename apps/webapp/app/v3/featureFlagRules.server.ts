import type { FeatureFlagRulesController, FeatureFlagRulesPlugin } from "@trigger.dev/plugins";
import { isDeepStrictEqual } from "node:util";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { isCloud } from "~/services/isCloud.server";
import { singleton } from "~/utils/singleton";
import { type FeatureFlagKey, FeatureFlagCatalog, ruleEligibleFlagKeys } from "./featureFlags";

const MODULE_NAME = "@triggerdotdev/plugins/feature-flag-rules";

/** How long startup waits for the plugin's first snapshot before serving without rule values. */
const FEATURE_FLAG_RULES_READY_TIMEOUT_MS = 10_000;

type RulesState = {
  /** Set as soon as the plugin is created. Before its first snapshot it returns no rule values. */
  controller: FeatureFlagRulesController | null;
  /** Settles once the plugin is ready, or after the startup wait, or at once without a plugin. */
  started: Promise<FeatureFlagRulesController | null>;
};

const state = singleton("featureFlagRules", (): RulesState => {
  const rulesState: RulesState = { controller: null, started: Promise.resolve(null) };
  rulesState.started = start(rulesState);
  return rulesState;
});

/** Whether this deploy loads the plugin at all. The group refresh is only scheduled when it does. */
export function featureFlagRulesEnabled(): boolean {
  if (env.FEATURE_FLAG_RULES_DISABLED === "1") return false;
  return env.REQUIRE_PLUGINS === "1" || isCloud();
}

async function start(rulesState: RulesState): Promise<FeatureFlagRulesController | null> {
  if (!featureFlagRulesEnabled()) return null;

  const controller = await loadFeatureFlagRulesPlugin();
  if (!controller) return null;
  rulesState.controller = controller;

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), FEATURE_FLAG_RULES_READY_TIMEOUT_MS);
    timer.unref?.();
  });
  const outcome = await Promise.race([controller.ready().then(() => "ready" as const), timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    logger.error(
      "Feature flag rules plugin not ready after the startup wait: serving without rules",
      {
        timeoutMs: FEATURE_FLAG_RULES_READY_TIMEOUT_MS,
      }
    );
  }
  return controller;
}

async function loadFeatureFlagRulesPlugin(): Promise<FeatureFlagRulesController | null> {
  try {
    const module = (await import(/* @vite-ignore */ MODULE_NAME)) as {
      default: FeatureFlagRulesPlugin;
    };
    return module.default.create({
      // The snapshot read needs its revision and rows from one connection on the primary. The
      // replica serves only the group refresh's read of every organization.
      database: {
        writerUrl: env.CONTROL_PLANE_DATABASE_URL ?? env.DATABASE_URL,
        readerUrl: env.CONTROL_PLANE_DATABASE_READ_REPLICA_URL ?? env.DATABASE_READ_REPLICA_URL,
        writerConnectionLimit: 1,
        readerConnectionLimit: 1,
      },
      validateFlagValue,
      flagKeys: ruleEligibleFlagKeys,
      globalFlagValues,
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const isPluginMissing =
      (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") &&
      (message.includes(`'${MODULE_NAME}'`) || message.includes("'@triggerdotdev/plugins'"));

    if (env.REQUIRE_PLUGINS === "1") {
      throw new Error(`REQUIRE_PLUGINS=1 but plugin "${MODULE_NAME}" did not load: ${message}`, {
        cause: error,
      });
    }
    if (!isPluginMissing) {
      logger.error("Feature flag rules plugin found but failed to load", { error: message });
    }
    return null;
  }
}

/**
 * A plugin value is accepted only when the flag's schema returns it unchanged. Several schemas
 * coerce (`z.coerce.boolean()` reads the text "false" as true), and a value that only passes that
 * way would serve something other than what the admin typed.
 */
export function validateFlagValue(key: string, value: unknown) {
  // Own keys only: "constructor" would otherwise find Object's and throw on safeParse.
  const schema = Object.hasOwn(FeatureFlagCatalog, key)
    ? FeatureFlagCatalog[key as FeatureFlagKey]
    : undefined;
  if (!schema) return { ok: false as const, message: `Unknown flag "${key}"` };
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false as const,
      message: `Not a valid value for ${key}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  if (!isDeepStrictEqual(parsed.data, value)) {
    return {
      ok: false as const,
      message: `${key} would read ${JSON.stringify(value)} as ${JSON.stringify(parsed.data)}. Enter ${JSON.stringify(parsed.data)} if that is what you mean.`,
      reads: parsed.data,
    };
  }
  return { ok: true as const };
}

/** Every stored global flag value. The table is small, so it is read whole. */
async function globalFlagValues(): Promise<Record<string, unknown>> {
  const rows = await prisma.featureFlag.findMany({ select: { key: true, value: true } });
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

/** Starts the plugin, waiting up to FEATURE_FLAG_RULES_READY_TIMEOUT_MS for its first snapshot. */
export function getFeatureFlagRulesController(): Promise<FeatureFlagRulesController | null> {
  return state.started;
}

/** The plugin's group refresh runs every 15 minutes. Admin pages say "every 15 minutes" too. */
export const FEATURE_FLAG_GROUPS_REFRESH_SCHEDULE = "*/15 * * * *";
/** Spreads the refresh over a minute so processes don't all start it at once. */
export const FEATURE_FLAG_GROUPS_REFRESH_JITTER_MS = 60_000;

/**
 * Recomputes the plugin's attribute-based groups. The common worker's schedule calls it. Without a
 * plugin it does nothing and returns false; a plugin failure (its data source unreachable) throws.
 */
export async function refreshFeatureFlagGroups(
  controller: () => Promise<FeatureFlagRulesController | null> = getFeatureFlagRulesController
): Promise<boolean> {
  const rules = await controller();
  if (!rules) return false;
  await rules.refreshGroups();
  return true;
}

/** The loaded plugin, or null: without a plugin, or before it has been created. */
export function currentFeatureFlagRulesController(): FeatureFlagRulesController | null {
  return state.controller;
}

/** For tests: use this controller (or none) instead of the loaded plugin. */
export function setFeatureFlagRulesControllerForTests(
  controller: FeatureFlagRulesController | null
) {
  state.controller = controller;
  state.started = Promise.resolve(controller);
}

const NO_RULE_VALUES: Readonly<Record<string, unknown>> = Object.freeze({});
const RULE_ELIGIBLE_KEYS: ReadonlySet<string> = new Set(ruleEligibleFlagKeys());

/**
 * Drops any key a rule may not set (graced, locked, org-locked, stored-only or unknown), whatever
 * the plugin returns, so a graced flag only ever changes through its own flip and grace window.
 */
function onlyRuleEligible(values: Readonly<Record<string, unknown>>) {
  if (Object.keys(values).every((key) => RULE_ELIGIBLE_KEYS.has(key))) return values;
  return Object.fromEntries(Object.entries(values).filter(([key]) => RULE_ELIGIBLE_KEYS.has(key)));
}

/** The plugin's values for this org. Empty without a plugin, before its first snapshot, or on error. */
export function ruleValuesFor(organizationId: string): Readonly<Record<string, unknown>> {
  const controller = state.controller;
  if (!controller) return NO_RULE_VALUES;
  try {
    return onlyRuleEligible(controller.ruleValues(organizationId));
  } catch (error) {
    logger.error("Feature flag rules plugin threw in ruleValues", {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return NO_RULE_VALUES;
  }
}
