import type {
  AdminPageActionResult,
  AdminPageListing,
  AdminPagesProvider,
  AdminPanel,
} from "@trigger.dev/plugins";
import { PLUGIN_PAGE_PATH } from "~/components/admin/backOffice/adminLinks";
import { prisma } from "~/db.server";
import {
  getOrganizationAdminPanel,
  performOrganizationAdminAction,
} from "~/services/accessPolicy.server";
import { logger } from "~/services/logger.server";
import { getImpersonatorUserId } from "~/services/session.server";
import { resolvePluginAdmin } from "~/services/pluginAdminAccess";
import { getFeatureFlagRulesController } from "~/v3/featureFlagRules.server";

/** A loaded plugin that adds back-office pages. The id keeps its form intents apart. */
type PageProvider = { id: string; provider: AdminPagesProvider };

async function pageProviders(): Promise<PageProvider[]> {
  const flagRules = await getFeatureFlagRulesController();
  return flagRules ? [{ id: "flag-rules", provider: flagRules }] : [];
}

const ACCESS_POLICY_ID = "access-policy";

export async function requirePluginAdmin(
  request: Request,
  sessionUser: { id: string; admin: boolean }
): Promise<string> {
  return resolvePluginAdmin({
    sessionUser,
    impersonatorUserId: await getImpersonatorUserId(request),
    loadUser: (id) => prisma.user.findFirst({ where: { id }, select: { id: true, admin: true } }),
  });
}

/** Every listed page of every loaded plugin, for the back-office index. */
export async function listedAdminPages(): Promise<AdminPageListing[]> {
  const providers = await pageProviders();
  return providers.flatMap(({ provider }) => provider.adminPages().filter((page) => page.listed));
}

async function providerForPage(path: string): Promise<PageProvider | null> {
  if (!PLUGIN_PAGE_PATH.test(path)) return null;
  const providers = await pageProviders();
  return (
    providers.find(({ provider }) => provider.adminPages().some((p) => p.path === path)) ?? null
  );
}

export async function renderAdminPage(
  path: string,
  query: Record<string, string>,
  adminUserId: string
) {
  const found = await providerForPage(path);
  if (!found) return null;
  return found.provider.adminPage({ path, query, adminUserId });
}

export async function performAdminPageAction(
  path: string,
  input: { adminUserId: string; intent: string; fields: Record<string, string> }
): Promise<AdminPageActionResult | null> {
  const found = await providerForPage(path);
  if (!found) return null;
  return found.provider.handleAdminAction(input);
}

/** A plugin's sections on an organization's page. */
export type OrganizationPluginPanels = { pluginId: string; panels: AdminPanel[] };

/** Every loaded plugin's sections for this organization. A plugin that fails is left out and logged. */
export async function organizationPluginPanels(
  organizationId: string
): Promise<OrganizationPluginPanels[]> {
  const sections: OrganizationPluginPanels[] = [];
  const accessPolicy = await getOrganizationAdminPanel(organizationId);
  if (accessPolicy) sections.push({ pluginId: ACCESS_POLICY_ID, panels: [accessPolicy] });
  for (const { id, provider } of await pageProviders()) {
    try {
      const panels = await provider.organizationAdminPanels(organizationId);
      if (panels.length) sections.push({ pluginId: id, panels });
    } catch (error) {
      logger.error("Plugin organization panels failed", {
        pluginId: id,
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return sections;
}

export async function performOrganizationPluginAction(input: {
  pluginId: string;
  organizationId: string;
  adminUserId: string;
  intent: string;
  fields: Record<string, string>;
}): Promise<AdminPageActionResult> {
  const { pluginId, ...rest } = input;
  if (pluginId === ACCESS_POLICY_ID) return performOrganizationAdminAction(rest);
  const found = (await pageProviders()).find((p) => p.id === pluginId);
  if (!found) return { ok: false, errors: { intent: ["Unknown action."] } };
  return found.provider.handleAdminAction(rest);
}

const HOST_FIELDS = new Set(["intent", "plugin", "actionKey"]);

/** Form fields of a plugin action: every string field but the host's own. */
export function pluginActionFields(formData: FormData): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, value] of formData) {
    if (!HOST_FIELDS.has(name) && typeof value === "string") fields[name] = value;
  }
  return fields;
}
