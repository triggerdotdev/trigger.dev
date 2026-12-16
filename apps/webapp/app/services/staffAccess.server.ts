import type {
  StaffAccessController,
  StaffAccessPlugin,
  StaffCapability,
  StaffGrantEnd,
  StaffTokenBinding,
} from "@trigger.dev/plugins";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import {
  decideStaffAccess,
  decideStaffCapabilities,
  type StaffAccessLevel,
  type StaffCapabilitiesAnswer,
} from "./staffAccessDecision";

export type { StaffAccessLevel };

const MODULE_NAME = "@triggerdotdev/plugins/staff-access";

/**
 * One line where a grant holder is refused: the admin API, `orStaff` and other gates, Support
 * Access start, plugin pages. The reason stays in this log; callers get a generic answer.
 * Not for checks that only decide what a page shows, which run on every page view.
 */
export function logStaffRefusal(fields: {
  userId: string;
  reason: string | undefined;
  path: string;
  capability?: string | readonly string[];
  organizationId?: string | null;
  /** When the request named the org by slug, which may not resolve to an id. */
  organizationSlug?: string;
  tokenId?: string;
}): void {
  logger.info("Staff access refused", { ...fields, reason: fields.reason ?? "no_grant" });
}

/** Null when no staff access plugin is loaded: only `User.admin` gets admin access. */
export function getStaffAccessController(): Promise<StaffAccessController | null> {
  return singleton("staffAccessController", loadStaffAccessPlugin);
}

async function loadStaffAccessPlugin(): Promise<StaffAccessController | null> {
  try {
    const module = (await import(/* @vite-ignore */ MODULE_NAME)) as {
      default: StaffAccessPlugin;
    };
    return module.default.create({
      database: {
        writerUrl: env.CONTROL_PLANE_DATABASE_URL ?? env.DATABASE_URL,
        readerUrl: env.CONTROL_PLANE_DATABASE_READ_REPLICA_URL ?? env.DATABASE_READ_REPLICA_URL,
        writerConnectionLimit: 2,
        readerConnectionLimit: 3,
      },
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    const message = error instanceof Error ? error.message : String(error);
    const isPluginMissing =
      (code === "ERR_MODULE_NOT_FOUND" ||
        code === "MODULE_NOT_FOUND" ||
        code === "ERR_PACKAGE_PATH_NOT_EXPORTED") &&
      (message.includes(MODULE_NAME) || message.includes("'@triggerdotdev/plugins'"));
    // Admins never reach the plugin, so a missing one only refuses grant holders. Logged, not thrown.
    if (!isPluginMissing || env.REQUIRE_PLUGINS === "1") {
      logger.error("Staff access plugin did not load", { error: message });
    }
    return null;
  }
}

const memos = new WeakMap<Request, Map<string, Promise<unknown>>>();

/**
 * `compute`'s answer, once per request and key, so a route's gate and its loader share it. Cached on
 * the request only: a revoke or a new grant counts on the next request.
 */
export function requestMemo<T>(
  request: Request,
  key: string,
  compute: () => Promise<T>
): Promise<T> {
  let byKey = memos.get(request);
  if (!byKey) memos.set(request, (byKey = new Map()));
  let answer = byKey.get(key) as Promise<T> | undefined;
  if (!answer) byKey.set(key, (answer = compute()));
  return answer;
}

/**
 * Everything `realUser`'s grants allow, asked of the plugin once per request: the questions a
 * page asks about it are answered from this. Pass the authenticated staff member.
 */
export function staffCapabilities(
  realUser: { id: string; admin: boolean },
  request: Request
): Promise<StaffCapabilitiesAnswer> {
  return requestMemo(request, `staffCapabilities:${realUser.id}`, () =>
    decideStaffCapabilities({
      realUser,
      controller: getStaffAccessController,
      logError: (message, fields) => logger.error(message, fields),
    })
  );
}

/**
 * What `realUser` may do in `organizationId` (null for platform capabilities). Pass the
 * authenticated staff member, never the impersonated user `getUserId` returns. With the request,
 * the answer comes from `staffCapabilities`.
 */
export function staffAccess(
  realUser: { id: string; admin: boolean },
  organizationId: string | null,
  capability: StaffCapability,
  request?: Request
): Promise<StaffAccessLevel> {
  const decide = () =>
    decideStaffAccess({
      realUser,
      organizationId,
      capability,
      controller: getStaffAccessController,
      capabilities: request && (() => staffCapabilities(realUser, request)),
      logError: (message, fields) => logger.error(message, fields),
    });
  if (!request) return decide();
  return requestMemo(
    request,
    `staffAccess:${realUser.id}:${organizationId ?? ""}:${capability}`,
    decide
  );
}

/**
 * What an admin API request may do with this personal access token: `User.admin` first, then the
 * plugin's `checkToken`, which needs the token bound to a live grant of `owner`. Pass
 * the token's owner and the PAT row id; CLI login, user-actor and MCP tokens never pass.
 */
export function staffTokenAccess(
  owner: { id: string; admin: boolean },
  tokenId: string,
  organizationId: string | null,
  capability: StaffCapability
): Promise<StaffAccessLevel> {
  return decideStaffAccess({
    realUser: owner,
    organizationId,
    capability,
    tokenId,
    controller: getStaffAccessController,
    logError: (message, fields) => logger.error(message, fields),
  });
}

/** How a staff member's grant ended, for the message when its session stops. Null if unknown. */
export async function staffGrantEnd(
  userId: string,
  grantId: string
): Promise<StaffGrantEnd | null> {
  try {
    return (await (await getStaffAccessController())?.grantEnd(userId, grantId)) ?? null;
  } catch (error) {
    logger.warn("Staff grant end lookup failed", { userId, grantId, error: String(error) });
    return null;
  }
}

/** The user's tokens bound to a live grant, for the tokens page. Empty without the plugin. */
export async function staffBoundTokens(userId: string): Promise<StaffTokenBinding[]> {
  try {
    return (await (await getStaffAccessController())?.boundTokens(userId)) ?? [];
  } catch (error) {
    logger.warn("Staff bound tokens lookup failed", { userId, error: String(error) });
    return [];
  }
}
