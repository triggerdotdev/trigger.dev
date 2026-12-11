import type { AdminPagesProvider } from "./adminUi.js";
import type { PluginDatabaseConfig } from "./databaseConfig.js";

export type FeatureFlagValueCheck =
  | { ok: true }
  /** `reads`, when present, is what the host's schema turns the value into: it passes only by coercion. */
  | { ok: false; message: string; reads?: unknown };

export type FeatureFlagRulesPluginConfig = {
  database: PluginDatabaseConfig;
  /** Checks a value against the host's flag schema. */
  validateFlagValue(key: string, value: unknown): FeatureFlagValueCheck;
  /** The flag keys the plugin may return values for. Any other key is never returned. */
  flagKeys(): string[];
  /** The global value of every flag that has one, as the host stores them. */
  globalFlagValues(): Promise<Record<string, unknown>>;
};

/** An override or global value change the host committed, for the plugin's change history. */
export type FeatureFlagChange = {
  kind: "global" | "override";
  flagKey: string;
  organizationId?: string;
  actorUserId?: string;
  before: unknown;
  after: unknown;
};

export interface FeatureFlagRulesController extends AdminPagesProvider {
  /** Resolves once the first snapshot has loaded. */
  ready(): Promise<void>;
  /** Rule values for one organization, from memory. Never throws, never waits. */
  ruleValues(organizationId: string): Readonly<Record<string, unknown>>;
  /** Recomputes groups that depend on organization attributes. The host calls it on a schedule. */
  refreshGroups(): Promise<void>;
  /** The host reports override and global value changes after it commits them. */
  recordChange(change: FeatureFlagChange): Promise<void>;
  /** Stops background work. */
  stop(): Promise<void>;
}

export interface FeatureFlagRulesPlugin {
  create(config: FeatureFlagRulesPluginConfig): FeatureFlagRulesController;
}
