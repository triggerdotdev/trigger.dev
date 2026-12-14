import type { PluginDatabaseConfig } from "./databaseConfig.js";
import type { DeploymentAccessBillingStatus } from "./deploymentAccess.js";

/** How one deployment is checked. */
export type DeploymentCheckPlan = "gate" | "shadow" | "skip";

/** The plugin reads its own settings; the host only says which deployment finished. */
export type DeploymentCheckDecisionInput = {
  organizationId: string;
  deploymentId: string;
  /**
   * Which step asks: finalize, where the answer decides whether the deploy waits for a check, or
   * the job that checks it after it went live. Left out by hosts that predate it.
   */
  stage?: DeploymentCheckStage;
};

/**
 * Whether finalize compares the digest the client reported with the one its tag points to, for a
 * deployment the gate doesn't check. shadow only records the comparison; enforce refuses a
 * mismatch and stores the tag's digest. Left out means off.
 */
export type DeploymentDigestCheckMode = "off" | "shadow" | "enforce";

export type DeploymentCheckDecision = {
  plan: DeploymentCheckPlan;
  /** A short, low-cardinality label for logs and metrics. */
  selectedBy: string;
  digestCheck?: DeploymentDigestCheckMode;
  /**
   * Only with plan `gate`: how long finalize waits for the check, from 30 000 to 240 000 ms (any
   * other value is ignored). If its images have answered only `pass` or `flagged` by then, the
   * deployment goes on unchecked and is checked again after it went live; any other answer before
   * then refuses it as usual. Left out: finalize waits for the answer.
   */
  failOpenAfterMs?: number;
};

/**
 * The image as the host read it from its registry, so the check needs no registry access of its
 * own: the manifest exactly as the registry returned it, and one short-lived download URL per blob
 * it names (the config and every layer). The URLs are credentials: never log them.
 */
export type DeploymentCheckImage = {
  manifest: string;
  mediaType: string;
  /** Blob digest to download URL. */
  blobUrls: Record<string, string>;
};

export type DeploymentCheckInput = {
  organizationId: string;
  projectRef: string;
  deploymentId: string;
  imageDigest: string;
  /** The image to check, as the host read it. A host that can't read it doesn't ask for a check. */
  image: DeploymentCheckImage;
  decision: DeploymentCheckDecision & { plan: Exclude<DeploymentCheckPlan, "skip"> };
  /**
   * Where the host asks: `finalize`, while the deployment waits for the answer, or `job`, in the
   * check that runs after it went live.
   */
  stage?: DeploymentCheckStage;
};

export type DeploymentCheckStage = "finalize" | "job";

/**
 * pass, flagged and fail are answers. flagged is a pass that found something worth a look: it never
 * stops a deployment. unavailable means there is no answer.
 */
export type DeploymentCheckOutcome = "pass" | "flagged" | "fail" | "unavailable";

export type DeploymentCheckResult = {
  outcome: DeploymentCheckOutcome;
  /** Opaque. Ties this result to the plugin's own records. */
  id: string;
  /** Only for unavailable: asking again later may get an answer. */
  retryable: boolean;
  /**
   * Why the answer isn't a pass, as a short label for logs and metrics: one of the controller's
   * `reasons`. Left out for pass and flagged.
   */
  reason?: string;
};

/**
 * The organization's billing status and plan, as the host's billing client reports them. `type`
 * and `code` are billing's own names for the plan, left out when billing didn't give one.
 */
export type DeploymentCheckBillingPlan = {
  status: DeploymentAccessBillingStatus;
  type?: string;
  code?: string;
};

export type DeploymentChecksPluginConfig = {
  database: PluginDatabaseConfig;
  /** The organization's billing status, as the host's billing client reports it. */
  billingStatus(organizationId: string): Promise<DeploymentAccessBillingStatus>;
  /**
   * The organization's billing status and plan, from one lookup. Optional: without it, the plugin
   * knows only the status.
   */
  billingPlan?(organizationId: string): Promise<DeploymentCheckBillingPlan>;
};

export interface DeploymentChecksController {
  /** Never throws. */
  decide(input: DeploymentCheckDecisionInput): Promise<DeploymentCheckDecision>;
  /** Never throws. */
  check(input: DeploymentCheckInput): Promise<DeploymentCheckResult>;
  /**
   * Every `reason` this controller's answers can carry. The host counts a reason that isn't listed
   * as `other`, and keeps only a bounded number of short ones, so its metrics stay bounded.
   */
  readonly reasons?: readonly string[];
}

export interface DeploymentChecksPlugin {
  /** Null when the plugin can't run checks on this host. */
  create(config: DeploymentChecksPluginConfig): DeploymentChecksController | null;
}
