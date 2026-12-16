import type { AdminPagesProvider } from "./adminUi.js";
import type { PluginDatabaseConfig } from "./databaseConfig.js";

/**
 * Scoped, time-limited admin access for staff who don't have `User.admin`. The host asks the
 * plugin a yes or no question; the plugin says yes only where it holds a live grant. Without a
 * plugin, `User.admin` alone decides, as before.
 */

/** Every capability a grant can hold. A break-glass grant holds all of them. */
export const STAFF_CAPABILITIES = [
  "IMPERSONATE",
  "BACK_OFFICE_VIEW",
  "BACK_OFFICE_EDIT",
  "ORG_ADMIN_UI",
  "BILLING_EDIT",
  "PLATFORM_DIRECTORY",
  "PLATFORM_CONFIG",
  "PLATFORM_OPS",
  "PLATFORM_SECURITY",
  "PLATFORM_BILLING",
] as const;

export type StaffCapability = (typeof STAFF_CAPABILITIES)[number];
export type PlatformCapability = Extract<StaffCapability, `PLATFORM_${string}`>;
export type OrgCapability = Exclude<StaffCapability, PlatformCapability>;

/** Platform capabilities act fleet-wide and take no org; the rest act in one org. */
export function isPlatformCapability(capability: string): capability is PlatformCapability {
  return capability.startsWith("PLATFORM_");
}

/** The grant pages' one page, as the plugin lists it and the host serves it at /admin/access. */
export const STAFF_ACCESS_PAGE = "access";

export type StaffAccessCheck = {
  /** The signed-in staff member. Never an impersonated user, never a token's owner. */
  userId: string;
  /** Null for platform capabilities. */
  organizationId: string | null;
  capability: StaffCapability;
};

export type StaffTokenCheck = Omit<StaffAccessCheck, "userId"> & {
  /** The token's owner, and the personal access token the admin API request came with. */
  userId: string;
  tokenId: string;
};

export type StaffAccessDecision =
  | { allowed: true; grantId: string; expiresAt: Date }
  /**
   * `reason` says why, for the host's server log only: never shown to the caller, in a response
   * body or an error message.
   */
  | { allowed: false; reason?: string };

/** How a grant ended: revoked by someone else, ended early by its holder, or ran out. */
export type StaffGrantEnd = "revoked" | "ended" | "expired";

/** A personal access token bound to a live grant, for the owner's tokens page. */
export type StaffTokenBinding = {
  tokenId: string;
  grantId: string;
  /** The org's title, or "Platform" and the like for grants without one org. */
  scopeLabel: string;
  expiresAt: Date;
};

/** The grant that allows a capability: when several do, the one that runs longest. */
export type StaffGrantHeld = { grantId: string; expiresAt: Date };

type Held<C extends StaffCapability> = Partial<Record<C, StaffGrantHeld>>;

/**
 * Everything a user's live grants allow, read in one go, so a page that asks about several
 * capabilities asks the plugin once. Answers what `check` would answer, through `heldGrant`.
 */
export type StaffCapabilities = {
  platform: Held<PlatformCapability>;
  /** Org capabilities held in every org: a break-glass grant. */
  everyOrganization: Held<OrgCapability>;
  /** Org capabilities held in these orgs, `everyOrganization` included. */
  organizations: Record<string, Held<OrgCapability>>;
  /** False when `organizations` was cut short: for an org it leaves out, ask `check`. */
  complete: boolean;
};

export const NO_STAFF_CAPABILITIES: StaffCapabilities = {
  platform: {},
  everyOrganization: {},
  organizations: {},
  complete: true,
};

/** The grant in `held` that allows `capability` in `organizationId` (ignored for platform ones). */
export function heldGrant(
  held: StaffCapabilities,
  organizationId: string | null,
  capability: StaffCapability
): StaffGrantHeld | undefined {
  if (isPlatformCapability(capability)) return held.platform[capability];
  if (!organizationId) return undefined;
  return held.organizations[organizationId]?.[capability] ?? held.everyOrganization[capability];
}

export interface StaffAccessController extends AdminPagesProvider {
  /** Session requests. The host calls this only for users without User.admin. */
  check(check: StaffAccessCheck): Promise<StaffAccessDecision>;
  /** Admin API requests. Allows only a token bound to a live grant of its owner. */
  checkToken(check: StaffTokenCheck): Promise<StaffAccessDecision>;
  /** Everything the user's live grants allow now, for a page that asks several questions. */
  capabilities(userId: string): Promise<StaffCapabilities>;
  /**
   * Who may open /admin/access: staff request grants, approvers also approve them. User.admin sees
   * it too. "own-orgs": any other account, only where own-org grants are enabled, to start one.
   */
  pageAccess(userId: string): Promise<"none" | "own-orgs" | "staff" | "approver">;
  /**
   * Whether an account with this email could hold a grant at all, without a query. False means the
   * host skips the plugin for it, so a customer's page asks nothing.
   */
  mayHoldGrant(email: string): boolean;
  /**
   * How the user's grant ended, so a session it carried can say why it stopped. Null while it is
   * still live, or when there is no such grant of theirs.
   */
  grantEnd(userId: string, grantId: string): Promise<StaffGrantEnd | null>;
  /** The user's tokens that are bound to a live grant of theirs. */
  boundTokens(userId: string): Promise<StaffTokenBinding[]>;
}

export type StaffAccessPluginConfig = { database: PluginDatabaseConfig };

export interface StaffAccessPlugin {
  create(config: StaffAccessPluginConfig): StaffAccessController;
}
