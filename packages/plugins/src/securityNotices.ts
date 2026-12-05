import type { PluginDatabaseConfig } from "./databaseConfig.js";

/**
 * exposed: the exposed key still works fully. grace: it was regenerated but keeps working until
 * `apiKeyGraceEndsAt`. quarantined: it can only trigger tasks, until `apiKeyGraceEndsAt`.
 * revoked: the exposed key no longer works.
 */
export type SecurityNoticeApiKeyStatus = "exposed" | "grace" | "quarantined" | "revoked";

/** An affected environment. Its secret API key and every environment variable count as exposed. */
export type SecurityNoticeEnvironment = {
  /** Identifies this affected environment within the notice. */
  id: string;
  environmentId: string;
  environmentSlug: string;
  environmentType: string;
  branchName: string | null;
  exposedAt: Date;
  /**
   * The exposed API key, or null when it's the environment's secret (root) key. `issuedBy` is
   * SYSTEM for a key Trigger.dev made for a build, which has no page of its own.
   */
  exposedApiKey: {
    id: string;
    name: string;
    lastFour: string;
    issuedBy: "USER" | "SYSTEM";
  } | null;
  apiKeyStatus: SecurityNoticeApiKeyStatus;
  /** When the exposed key stops working, while it's in a grace period or quarantined. */
  apiKeyGraceEndsAt: Date | null;
  acknowledgedAt: Date | null;
  acknowledgedBy: { id: string; name: string | null; email: string } | null;
};

export type SecurityNotice = {
  id: string;
  title: string;
  summary: string;
  detailsUrl: string | null;
  publishedAt: Date;
  environments: SecurityNoticeEnvironment[];
};

/** Every affected environment in the project nobody has marked as handled yet, summed up. */
export type SecurityNoticeBanner = {
  /** The newest notice with open environments. */
  noticeId: string;
  title: string;
  /** Notices with open environments. */
  noticeCount: number;
  /** Open affected environments, one per exposed key. */
  openKeyCount: number;
  /** Distinct environments among them. */
  openEnvironmentCount: number;
  /** Exposed keys that are quarantined: they can still trigger tasks; `until` is the first to stop. */
  triggerOnlyKeys: { count: number; environmentSlug: string; until: Date } | null;
};

/** Development environments belong to one member, so their notices only reach `userId`'s own. */
export type SecurityNoticeScope = {
  organizationId: string;
  projectId: string;
  userId: string;
};

export type AcknowledgeSecurityNoticeResult = { ok: true } | { ok: false; reason: "not_found" };

/**
 * Reads published notices for one project. The host checks the user can access the project before
 * calling; every read and write is also filtered by the organization, the project, and the
 * ownership of development environments.
 */
export interface SecurityNoticesController {
  /** Sums up the project's open published notices. Runs on every project page. */
  getBanner(scope: SecurityNoticeScope): Promise<SecurityNoticeBanner | null>;
  listForProject(scope: SecurityNoticeScope): Promise<SecurityNotice[]>;
  acknowledge(
    params: SecurityNoticeScope & { noticeEnvironmentId: string }
  ): Promise<AcknowledgeSecurityNoticeResult>;
}

export type SecurityNoticesPluginConfig = {
  database: PluginDatabaseConfig;
};

export interface SecurityNoticesPlugin {
  create(config: SecurityNoticesPluginConfig): SecurityNoticesController;
}
