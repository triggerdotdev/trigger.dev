import {
  EditVaultValueButton,
  SealedInVault,
  VaultBanner,
  VaultDomains,
  VaultValueDialog,
} from "./SecretProxy";
import { agentVaultEnabled } from "~/v3/sandboxTasksFlag.server";
import { envvarAvailabilityCliVersion } from "~/v3/cliVersionPolicyInstance.server";
import {
  canDisableProjectVault,
  projectHasVaultValues,
} from "~/services/secretProxy/projectVault.server";
import { parseProxyPolicyForm } from "~/services/secretProxy/placeholder.server";
import { isInVault } from "~/services/secretProxy/variables.server";
import { QuestionMarkIcon } from "~/assets/icons/QuestionMarkIcon";
import * as Ariakit from "@ariakit/react";
import { parseEnvironmentVariableForm } from "~/v3/environmentVariables/forms";
import {
  AdjustmentsHorizontalIcon,
  ArrowsRightLeftIcon,
  ExclamationCircleIcon,
  InformationCircleIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/20/solid";
import {
  Link,
  Outlet,
  useFetcher,
  useLocation,
  useNavigate,
  useParams,
  useRevalidator,
  type ShouldRevalidateFunction,
} from "@remix-run/react";
import { json } from "@remix-run/server-runtime";
import { useVirtualizer } from "@tanstack/react-virtual";
import { matchSorter } from "match-sorter";
import { fromPromise } from "neverthrow";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { DocsHeaderButton } from "~/components/DocsPanel";
import {
  EnvironmentCombo,
  EnvironmentIcon,
  environmentFullTitle,
  environmentTextClassName,
} from "~/components/environments/EnvironmentLabel";
import { PageBody, PageContainer } from "~/components/layout/AppLayout";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { Callout } from "~/components/primitives/Callout";
import { Checkbox } from "~/components/primitives/Checkbox";
import { Header2 } from "~/components/primitives/Headers";
import { NavBar, PageAccessories, PageTitle } from "~/components/primitives/PageHeader";
import { PaginationControls } from "~/components/primitives/Pagination";
import { Paragraph } from "~/components/primitives/Paragraph";
import {
  RESIZABLE_PANEL_ANIMATION,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  collapsibleHandleClassName,
} from "~/components/primitives/Resizable";
import { SearchInput } from "~/components/primitives/SearchInput";
import {
  SelectedItemsProvider,
  useSelectedItems,
  useTickedBeforeHydration,
} from "~/components/primitives/SelectedItemsProvider";
import SegmentedControl from "~/components/primitives/SegmentedControl";
import { Select, SelectItem } from "~/components/primitives/Select";
import { Switch } from "~/components/primitives/Switch";
import {
  Table,
  TableBody,
  TableCell,
  TableCellMenu,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { TruncatedText } from "~/components/primitives/TruncatedText";
import { CopyKeyButton } from "./CopyKeyButton";
import { prisma } from "~/db.server";
import { env as serverEnv } from "~/env.server";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { useSearchParams } from "~/hooks/useSearchParam";
import { redirectWithSuccessMessage } from "~/models/message.server";
import { EnvironmentVariableKeyPresenter } from "~/presenters/v3/EnvironmentVariableKeyPresenter.server";
import { EnvironmentVariablesPresenter } from "~/presenters/v3/EnvironmentVariablesPresenter.server";
import { type EnvironmentVariablesEnvironment } from "~/presenters/v3/environmentVariablesEnvironments.server";
import { isUsingAuditLogPlugin } from "~/services/auditLogs/auditLogs.server";
import { hasAuditLogsAccess } from "~/services/auditLogs/auditLogsAccess.server";
import { recordDashboardEnvironmentVariablesListed } from "~/services/auditLogs/envVarReadAudit.server";
import { getImpersonationState } from "~/services/impersonation.server";
import { logger } from "~/services/logger.server";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { requireRecentMfa } from "~/services/mfa/mfaPolicy.server";
import { dashboardAction, dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { VercelIntegrationService } from "~/services/vercelIntegration.server";
import { cn } from "~/utils/cn";
import {
  EnvironmentParamSchema,
  organizationAuditLogPath,
  v3EnvironmentVariableKeyPath,
  v3EnvironmentVariablesAttentionPath,
  v3EnvironmentVariablesComparePath,
  v3EnvironmentVariablesPath,
  v3NewEnvironmentVariablesPath,
} from "~/utils/pathBuilder";
import {
  COMPARE_LEFT_PARAM,
  COMPARE_RIGHT_PARAM,
  COMPARE_KEY_PARAM,
  compareSelectedLink,
  compareSideValue,
  resolveCompareSides,
} from "~/v3/environmentVariables/compare";
import {
  ALL_BRANCHES,
  availableEnvironmentVariablesFilters,
  canSortEnvironmentVariablesView,
  environmentTypeForFilter,
  listViewSearch,
  nextEnvironmentVariablesSort,
  parseEnvironmentVariablesFilter,
  parseEnvironmentVariablesSort,
  selectEnvironmentVariablesFilter,
  type EnvironmentVariablesFilter,
} from "~/v3/environmentVariables/environmentFilter";
import {
  keyPanelViewSearch,
  listedPreviewBase,
  navigationKeepsList,
  type PreviewBaseState,
} from "~/v3/environmentVariables/environmentVariableKey";
import {
  availabilityError,
  editAvailability,
} from "~/v3/environmentVariables/dashboardAvailability";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { envVarAvailabilityUiEnabled } from "~/v3/environmentVariables/availabilityFlag.server";
import { batchDeleteRefusalMessage } from "~/v3/environmentVariables/batchDeleteRefusal.server";
import { DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT } from "~/v3/environmentVariables/repository";
import { findTargetEnvironments } from "~/v3/environmentVariables/targetEnvironments.server";
import { findRefusedEnvironments, findUnauthorizedEnvironmentId } from "~/v3/writableEnvironments";
import {
  isPullEnvVarsEnabledForEnvironment,
  shouldSyncEnvVar,
  type TriggerEnvironmentType,
} from "~/v3/vercel/vercelProjectIntegrationSchema";
import { sectionAgentPageContext } from "~/components/dashboard-agent/suggested-prompts";
import { WhenAgentUnavailable } from "~/components/dashboard-agent/WhenAgentUnavailable";
import type { Handle } from "~/utils/handle";
import { isExternalOidcEnabled } from "~/services/oidc/externalOidc.server";
import { attentionReturnPath } from "~/v3/environmentVariables/attention";
import {
  availabilityFilterLabels,
  availabilityLabels,
  parseAvailabilityFilter,
  type AvailabilityFilter,
  type AvailabilityReading,
} from "~/v3/environmentVariables/availabilityView";
import { cliVersionLabel } from "~/v3/environmentVariables/cliVersionLabel";
import { availabilitySummary } from "~/v3/environmentVariables/bulkAvailability";
import { BatchAvailabilityDialog } from "./BatchAvailability";
import { BatchDeleteDialog, selectionId } from "./BatchDelete";
import { SelectionBar, tickCellClassName } from "./SelectionBar";
import {
  DeleteEnvironmentVariableButton,
  EditEnvironmentVariablePanel,
  EnvironmentVariableUpdated,
  EnvironmentVariableValue,
  maskEnvironmentVariable,
  schema,
  type EnvironmentVariablesPageLoaderData,
  type MaskedEnvironmentVariable,
  type PageVercelIntegration,
} from "./EnvironmentVariableControls";

export const handle: Handle = {
  agentPageContext: () => sectionAgentPageContext("envvars"),
};
import { pageMeta } from "~/utils/pageTitle";
import { orgFlags } from "~/v3/featureFlags.server";

export const meta = pageMeta("Environment variables");

/** What the list hands the route under it: the key panel or the create dialog. */
export type EnvironmentVariablesOutletContext = {
  revealAll: boolean;
  /** Set by the compare view: the key panel is read-only there, and closes back to it. */
  compare?: { closePath: string };
  /** Set by the needs attention page: the panel is opened under it, and closes back to it. */
  attention?: { path: string; closePath: string };
};

// The key panel keeps its own search params (its branches search and page) next to the
// list's. A navigation that changes only those, on the same project and environment, leaves
// the list as it is, so don't reload it. Anything after a form submission still revalidates.
export const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  currentParams,
  nextParams,
  formMethod,
  defaultShouldRevalidate,
}) => {
  if (
    (formMethod === undefined || formMethod.toUpperCase() === "GET") &&
    navigationKeepsList({ currentUrl, nextUrl, currentParams, nextParams })
  ) {
    return false;
  }

  return defaultShouldRevalidate;
};

export const loader = dashboardLoader(
  {
    params: EnvironmentParamSchema,
    searchParams: z.object({
      page: z.coerce.number().int().min(1).catch(1),
      search: z.string().trim().min(1).optional().catch(undefined),
      // dev | stg | prod | preview | all. Anything else is treated as absent, which means the
      // type of the environment in the URL.
      env: z.string().optional().catch(undefined),
      // updated | updated-asc. Anything else is alphabetical by key.
      sort: z.string().optional().catch(undefined),
      // runs-and-builds | runs | builds. Anything else lists every value.
      availability: z.string().optional().catch(undefined),
    }),
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
    // No hard authorization: the page can list every environment. Values in
    // environments the role can't read are masked per-tier below.
  },
  async ({ params, searchParams, user, ability, context, request }) => {
    const { projectId } = context;
    if (!projectId) {
      throw new Response("Not Found", { status: 404 });
    }
    await requireRecentMfa(request, {
      userId: user.id,
      action: "environmentVariables",
      organizationId: context.organizationId,
    });

    try {
      const presenter = new EnvironmentVariablesPresenter();
      const {
        vaultEnabled,
        vaultAvailable,
        environmentVariables,
        environments,
        filter,
        filterEnvironmentIds,
        filterBranchEnvironmentIds,
        attentionCount,
        projectHasNoVariables,
        hasStaging,
        vercelIntegration,
        pagination,
        allowEmptyEnvironmentVariableValues,
        availabilityEnabled,
        availabilityFilter,
        availabilityUnreadable,
        availabilityOlderCli,
      } = await presenter.call({
        userId: user.id,
        projectId,
        page: searchParams.page,
        search: searchParams.search,
        environmentFilter: parseEnvironmentVariablesFilter(searchParams.env),
        // One `branch` per preview branch name, or "all" for every branch. Only used with the
        // Preview filter; unknown names are ignored.
        branches: new URL(request.url).searchParams.getAll("branch"),
        currentEnvironmentSlug: params.envParam,
        sort: parseEnvironmentVariablesSort(searchParams.sort),
        canRead: (envType) => ability.can("read", { type: "envvars", envType }),
        isOidcEnabled: isExternalOidcEnabled,
        availabilityEnabled: envVarAvailabilityUiEnabled(),
        availabilityFilter: parseAvailabilityFilter(searchParams.availability),
        recentDeploysSince: new Date(
          Date.now() - serverEnv.DEPLOY_CLI_VERSION_WARNING_LOOKBACK_DAYS * 24 * 60 * 60 * 1000
        ),
        canReadDeployments: (envType) => ability.can("read", { type: "deployments", envType }),
        availabilityCliVersion: envvarAvailabilityCliVersion,
      });

      const accessibleEnvironmentIds = environments
        .filter((env) => ability.can("read", { type: "envvars", envType: env.type }))
        .map((env) => env.id);
      const accessible = new Set(accessibleEnvironmentIds);

      // Write access is a separate grant from read: gate write controls (edit,
      // delete, create) on this set, not on read-accessibility.
      const writableEnvironmentIds = environments
        .filter((env) => ability.can("write", { type: "envvars", envType: env.type }))
        .map((env) => env.id);

      // Withhold values (and the "who/when" metadata) for environments the
      // role can't read — never serialize them to the client.
      const masked: MaskedEnvironmentVariable[] = environmentVariables.map((variable) =>
        accessible.has(variable.environment.id) ? variable : maskEnvironmentVariable(variable)
      );

      // The page sends values to the browser on load ("Reveal" is client-side), so a load is a read.
      if (context.organizationId) {
        recordDashboardEnvironmentVariablesListed({
          organizationId: context.organizationId,
          projectId,
          environments,
          readEnvironmentIds: masked
            .filter((variable) => !variable.permissionDenied)
            .map((variable) => variable.environment.id),
        });
      }

      // "View history": shown where the org has the audit log, enabled for roles that can read it.
      const { isImpersonating, isViewingAsUser } = await getImpersonationState(request, user.id);
      const auditLog =
        context.organizationId &&
        (await isUsingAuditLogPlugin()) &&
        (await hasAuditLogsAccess({ admin: user.admin, isImpersonating }, context.organizationId))
          ? { canView: ability.can("manage", { type: "audit-logs" }) }
          : null;

      return typedjson({
        vaultEnabled,
        canEnableVault: vaultAvailable && ability.can("manage", { type: "project" }),
        // Platform admins only, usually impersonating, and only while Vault is on. Hidden while
        // "viewing as user". Can't disable with values in it.
        vaultDisable:
          vaultEnabled && !isViewingAsUser && (await canDisableProjectVault(request, user))
            ? { blocked: await projectHasVaultValues(prisma, projectId) }
            : null,
        environmentVariables: masked,
        allowEmptyEnvironmentVariableValues,
        availabilityEnabled,
        availabilityCliVersion: envvarAvailabilityCliVersion,
        availabilityFilter,
        availabilityUnreadable,
        availabilityOlderCli,
        environments,
        filter,
        filterEnvironmentIds,
        filterBranchEnvironmentIds,
        attentionCount,
        projectHasNoVariables,
        hasStaging,
        vercelIntegration,
        accessibleEnvironmentIds,
        writableEnvironmentIds,
        pagination,
        search: searchParams.search,
        auditLog,
      });
    } catch (error) {
      console.error(error);
      throw new Response(undefined, {
        status: 400,
        statusText: "Something went wrong, if this problem persists please contact support.",
      });
    }
  }
);

export const action = dashboardAction(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
    // Per-environment write:envvars is enforced in the handler — the target
    // environment tier comes from the submission, not the route params.
  },
  async ({ request, params, user, ability, context }) => {
    const userId = user.id;
    const { organizationSlug, projectParam, envParam } = params;

    const { projectId } = context;
    if (!projectId) {
      throw new Response("Not Found", { status: 404 });
    }
    await requireRecentMfa(request, {
      userId: user.id,
      action: "environmentVariables",
      organizationId: context.organizationId,
    });

    const project = await prisma.project.findFirst({
      where: { id: projectId, organization: { members: { some: { userId } } } },
      select: {
        id: true,
        secretProxyEnabled: true,
        organization: { select: { id: true, featureFlags: true } },
      },
    });
    if (!project) {
      throw new Response("Not Found", { status: 404 });
    }

    if (request.method.toUpperCase() !== "POST") {
      throw new Response("Method Not Allowed", { status: 405 });
    }

    const formData = await request.formData();
    if (formData.get("action") === "enable-vault") {
      if (
        !agentVaultEnabled(orgFlags(project.organization)) ||
        !ability.can("manage", { type: "project" })
      ) {
        throw new Response("Forbidden", { status: 403 });
      }
      await prisma.project.update({ where: { id: projectId }, data: { secretProxyEnabled: true } });
      return json({ success: true });
    }
    if (formData.get("action") === "remove-from-vault") {
      const environmentId = String(formData.get("environmentId") ?? "");
      const targets = await findTargetEnvironments(prisma, projectId, [environmentId]);
      const [env] = targets;
      if (
        !env ||
        // A Development environment is its owner's only, as on every other write.
        findUnauthorizedEnvironmentId(targets, [environmentId], userId) ||
        !ability.can("write", { type: "envvars", envType: env.type }) ||
        !ability.can("read", { type: "envvars", envType: env.type })
      ) {
        return json({ error: "You can't change this value." }, { status: 403 });
      }
      const result = await new EnvironmentVariablesRepository(prisma).removeFromVault(projectId, {
        environmentId,
        id: String(formData.get("id") ?? ""),
        userId,
      });
      return result.success
        ? json({ success: true })
        : json({ error: result.error }, { status: 400 });
    }
    if (formData.get("action") === "save-vault") {
      const environmentId = String(formData.get("environmentId") ?? "");
      const id = String(formData.get("id") ?? "");
      const [env] = await findTargetEnvironments(prisma, projectId, [environmentId]);
      const current = await prisma.environmentVariableValue.findFirst({
        where: { variableId: id, environmentId, variable: { projectId } },
        select: { id: true },
      });
      const inVault = current ? await isInVault(prisma, projectId, id, [environmentId]) : false;
      if (
        !current ||
        !project.secretProxyEnabled ||
        !env ||
        env.type === "DEVELOPMENT" ||
        !ability.can("write", { type: "envvars", envType: env.type }) ||
        !ability.can("read", { type: "envvars", envType: env.type })
      ) {
        return json({ error: "You can't use Secret Proxy for this value." }, { status: 403 });
      }
      const parsed = parseProxyPolicyForm(
        String(formData.get("domains") ?? ""),
        String(formData.get("headers") ?? "")
      );
      if (!parsed.policy) return json({ error: parsed.message }, { status: 400 });
      const policy = parsed.policy;
      const submittedValue = formData.get("value");
      const value =
        inVault && typeof submittedValue === "string" && submittedValue !== ""
          ? submittedValue
          : undefined;
      const result = await new EnvironmentVariablesRepository(prisma).saveVaultValue(projectId, {
        environmentId,
        id,
        policy,
        value,
        userId,
      });
      return result.success
        ? json({ success: true })
        : json({ error: result.error }, { status: 400 });
    }
    const submission = parseEnvironmentVariableForm(formData, schema);

    if (submission.status !== "success") {
      return json(submission.reply());
    }

    if (submission.value.action === "set-values-availability") {
      if (!envVarAvailabilityUiEnabled()) {
        return json(submission.reply({ formErrors: ["This action is not available."] }), {
          status: 404,
        });
      }
      const values = submission.value.values;
      const environmentIds = values.map((value) => value.environmentId);
      const environments = await findTargetEnvironments(prisma, projectId, environmentIds);
      // Read too: unlike an edit, this can open a value to builds without supplying it.
      const refused = findRefusedEnvironments(
        environments,
        environmentIds,
        userId,
        (envType) =>
          ability.can("write", { type: "envvars", envType }) &&
          ability.can("read", { type: "envvars", envType })
      );
      if (refused.length > 0) {
        return json(
          submission.reply({
            formErrors: [
              await batchDeleteRefusalMessage(prisma, projectId, values, refused, "change"),
            ],
          })
        );
      }

      const choice = submission.value.availability;
      const result = await new EnvironmentVariablesRepository(prisma).setValuesAvailability(
        projectId,
        { values, choice, userId }
      );
      if (!result.success) {
        return json(submission.reply({ formErrors: [result.error] }));
      }

      const { panelKey } = submission.value;
      const slugs = [
        { slug: organizationSlug },
        { slug: projectParam },
        { slug: envParam },
      ] as const;
      const summary = availabilitySummary(result, choice, "done");
      return redirectWithSuccessMessage(
        panelKey
          ? `${v3EnvironmentVariableKeyPath(...slugs, panelKey)}${keyPanelViewSearch(request.url)}`
          : `${v3EnvironmentVariablesPath(...slugs)}${listViewSearch(request.url)}`,
        request,
        [...summary.changes, ...summary.others].join(" ")
      );
    }

    if (submission.value.action === "delete-values") {
      // The same value named twice is one value.
      const values = [
        ...new Map(
          submission.value.values.map((value) => [`${value.id}:${value.environmentId}`, value])
        ).values(),
      ];

      // Every environment in the submission has to be one of this project's, not archived, and
      // writable by this role and user, before anything is deleted: the list is user-supplied.
      // One refused environment refuses the whole request.
      const environmentIds = values.map((value) => value.environmentId);
      const environments = await findTargetEnvironments(prisma, projectId, environmentIds);
      const refused = findRefusedEnvironments(environments, environmentIds, userId, (envType) =>
        ability.can("write", { type: "envvars", envType })
      );
      if (refused.length > 0) {
        return json(
          submission.reply({
            formErrors: [await batchDeleteRefusalMessage(prisma, projectId, values, refused)],
          })
        );
      }

      const repository = new EnvironmentVariablesRepository(prisma);
      const result = await repository.deleteValues(projectId, values);
      if (!result.success) {
        return json(submission.reply({ formErrors: [result.error] }));
      }

      // Clean up syncEnvVarsMapping if Vercel integration exists (best-effort). The mapping is
      // per key and environment type.
      const environmentTypes = new Map(environments.map((env) => [env.id, env.type]));
      await fromPromise(
        new VercelIntegrationService().removeSyncEnvVars(
          projectId,
          result.deleted.map(({ key, environmentId }) => ({
            key,
            type: environmentTypes.get(environmentId) as TriggerEnvironmentType,
          }))
        ),
        (error) => error
      ).mapErr((error) => {
        logger.error("Failed to remove Vercel sync mapping", { error });
        return error;
      });

      // Stay on the view the delete was made from (the loader falls back to the last page that
      // still exists), with the key panel still open when its key has a value left.
      const { panelKey } = submission.value;
      const slugs = [
        { slug: organizationSlug },
        { slug: projectParam },
        { slug: envParam },
      ] as const;
      const keepPanelOpen =
        panelKey !== undefined &&
        (await new EnvironmentVariableKeyPresenter().isSet({ userId, projectId, key: panelKey }));
      const count = result.deleted.length;

      return redirectWithSuccessMessage(
        // Posted from the needs attention page: back to it.
        attentionReturnPath(request.url, params, keepPanelOpen ? panelKey : undefined) ??
          (keepPanelOpen
            ? `${v3EnvironmentVariableKeyPath(...slugs, panelKey)}${keyPanelViewSearch(request.url)}`
            : `${v3EnvironmentVariablesPath(...slugs)}${listViewSearch(request.url)}`),
        request,
        count === 0
          ? "Those values were already deleted"
          : `Deleted ${count} environment variable ${count === 1 ? "value" : "values"}`
      );
    }

    // Enforce env-tier write:envvars on the targeted environment, so a role
    // that can't write a deployed tier can't mutate it via a direct POST.
    // Archived environments are left out, so an archived id answers "Environment not found".
    const submittedEnvs =
      submission.value.action === "update-vercel-sync"
        ? []
        : await findTargetEnvironments(prisma, projectId, [submission.value.environmentId]);
    const targetEnvType =
      submission.value.action === "update-vercel-sync"
        ? submission.value.environmentType
        : submittedEnvs[0]?.type;
    if (!targetEnvType) {
      return json(submission.reply({ formErrors: ["Environment not found"] }));
    }
    if (!ability.can("write", { type: "envvars", envType: targetEnvType })) {
      return json(
        submission.reply({
          formErrors: [
            "You don't have permission to manage environment variables in this environment.",
          ],
        })
      );
    }

    // Per-env write gate for the mutating value actions: `environmentId` is a
    // user-supplied hidden field and the repository only checks project
    // membership. Mirrors the create route's check.
    // The submitted environment's branch name, for the delete toast.
    let submittedBranchName: string | null = null;
    if (
      submission.value.action === "edit" ||
      submission.value.action === "set-availability" ||
      submission.value.action === "delete"
    ) {
      submittedBranchName = submittedEnvs[0]?.branchName ?? null;
      const unauthorizedEnvironmentId = findUnauthorizedEnvironmentId(
        submittedEnvs,
        [submission.value.environmentId],
        userId
      );
      if (unauthorizedEnvironmentId) {
        return json(submission.reply({ formErrors: ["This environment is not writable by you."] }));
      }
    }

    switch (submission.value.action) {
      case "edit": {
        const { availableInRuns, availableInBuilds, availabilityTouched, ...edit } =
          submission.value;
        const setting = editAvailability(
          { availableInRuns, availableInBuilds, availabilityTouched },
          {
            enabled: envVarAvailabilityUiEnabled(),
            environmentType: targetEnvType,
          }
        );
        if ("error" in setting) {
          return json(submission.reply({ formErrors: [setting.error] }));
        }
        const repository = new EnvironmentVariablesRepository(prisma);
        const result = await repository.editValue(projectId, {
          ...edit,
          availability: setting.availability,
          lastUpdatedBy: {
            type: "user",
            userId,
          },
        });

        if (!result.success) {
          return json(submission.reply({ formErrors: [result.error] }));
        }

        return json({ ...submission.reply(), success: true });
      }
      case "set-availability": {
        const { id, environmentId, availableInRuns, availableInBuilds } = submission.value;
        if (!envVarAvailabilityUiEnabled()) {
          return json(submission.reply({ formErrors: ["You cannot change this setting."] }));
        }
        // Read too: unlike an edit, this can open a value to builds without supplying it.
        if (!ability.can("read", { type: "envvars", envType: targetEnvType })) {
          return json(
            submission.reply({
              formErrors: [
                "You do not have permission to change where values in this environment are available.",
              ],
            })
          );
        }
        const availability = { runs: availableInRuns, builds: availableInBuilds };
        const error = availabilityError(availability, [targetEnvType]);
        if (error) {
          return json(submission.reply({ formErrors: [error] }));
        }
        const result = await new EnvironmentVariablesRepository(prisma).setAvailability(projectId, {
          id,
          environmentId,
          availability,
          userId,
        });
        if (!result.success) {
          return json(submission.reply({ formErrors: [result.error] }));
        }
        return json({ ...submission.reply(), success: true });
      }
      case "delete": {
        const repository = new EnvironmentVariablesRepository(prisma);
        const result = await repository.deleteValue(projectId, submission.value);

        if (!result.success) {
          return json(submission.reply({ formErrors: [result.error] }));
        }

        // Clean up syncEnvVarsMapping if Vercel integration exists (best-effort)
        const { environmentId, key } = submission.value;
        const vercelService = new VercelIntegrationService();
        await fromPromise(
          (async () => {
            const integration = await vercelService.getVercelProjectIntegration(projectId);
            if (integration) {
              const runtimeEnv = await prisma.runtimeEnvironment.findUnique({
                where: { id: environmentId },
                select: { type: true },
              });
              if (runtimeEnv) {
                await vercelService.removeSyncEnvVarForEnvironment(
                  projectId,
                  key,
                  runtimeEnv.type as TriggerEnvironmentType
                );
              }
            }
          })(),
          (error) => error
        ).mapErr((error) => {
          logger.error("Failed to remove Vercel sync mapping", { error });
          return error;
        });

        // Stay on the view the delete was made from, with the key panel still open when it
        // was open and its key has a value left.
        const { panelKey } = submission.value;
        const slugs = [
          { slug: organizationSlug },
          { slug: projectParam },
          { slug: envParam },
        ] as const;
        const keepPanelOpen =
          panelKey !== undefined &&
          (await new EnvironmentVariableKeyPresenter().isSet({ userId, projectId, key: panelKey }));

        return redirectWithSuccessMessage(
          // Posted from the needs attention page: back to it.
          attentionReturnPath(request.url, params, keepPanelOpen ? panelKey : undefined) ??
            (keepPanelOpen
              ? `${v3EnvironmentVariableKeyPath(...slugs, panelKey)}${keyPanelViewSearch(request.url)}`
              : `${v3EnvironmentVariablesPath(...slugs)}${listViewSearch(request.url)}`),
          request,
          submittedBranchName
            ? `Removed the ${submission.value.key} override on ${submittedBranchName}`
            : `Deleted ${submission.value.key} environment variable`
        );
      }
      case "update-vercel-sync": {
        const vercelService = new VercelIntegrationService();
        const integration = await vercelService.getVercelProjectIntegration(projectId);

        if (!integration) {
          return json(submission.reply({ formErrors: ["Vercel integration not found"] }));
        }

        // Update the sync mapping for the specific env var and environment
        await vercelService.updateSyncEnvVarForEnvironment(
          projectId,
          submission.value.key,
          submission.value.environmentType,
          submission.value.syncEnabled
        );

        return json({ success: true });
      }
    }
  }
);

const SSR_ROW_WINDOW = 50;
const ROW_ESTIMATE_HEIGHT = 44;
const VIRTUAL_OVERSCAN = 10;

type GroupedEnvironmentVariable = MaskedEnvironmentVariable & {
  isFirstTime: boolean;
  isLastTime: boolean;
  occurences: number;
  /** For a Preview branch's row: whether the key has a Preview value the branch falls back to. */
  previewBase: PreviewBaseState;
  /** Whether the row gets a checkbox: the user can read and write this environment's values. */
  canSeal: boolean;
  selectable: boolean;
};

type ListPageLoaderData = EnvironmentVariablesPageLoaderData & {
  availabilityFilter?: AvailabilityFilter;
  availabilityUnreadable?: boolean;
  availabilityOlderCli?: Awaited<
    ReturnType<EnvironmentVariablesPresenter["call"]>
  >["availabilityOlderCli"];
};

/** Ticks or unticks a row; with Shift held, every row from the last one ticked to this one. */
type ToggleRow = (id: string, shiftKey: boolean) => void;

export default function Page() {
  const loaderData = useTypedLoaderData<ListPageLoaderData>();

  return (
    // The cap is the most one delete takes, so the selection can never ask for more.
    <SelectedItemsProvider
      initialSelectedItems={[]}
      maxSelectedItemCount={DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT}
    >
      <EnvironmentVariablesListPage loaderData={loaderData} />
    </SelectedItemsProvider>
  );
}

function EnvironmentVariablesListPage({ loaderData }: { loaderData: ListPageLoaderData }) {
  const [revealAll, setRevealAll] = useState(false);
  const {
    environmentVariables,
    environments,
    filter,
    filterBranchEnvironmentIds,
    filterEnvironmentIds,
    projectHasNoVariables,
    vercelIntegration,
    pagination,
    search,
    writableEnvironmentIds,
    attentionCount,
    auditLog,
    availabilityEnabled,
    availabilityFilter,
    availabilityUnreadable,
    availabilityCliVersion,
    availabilityOlderCli,
  } = loaderData;
  const location = useLocation();
  const hasSearch = Boolean(search);
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  // Whether the view a URL's search params ask for can be sorted by last update: the rule the
  // loader applies, worked out here so a click can tell before the next page loads.
  const canSortView = (params: URLSearchParams) =>
    canSortEnvironmentVariablesView(
      selectEnvironmentVariablesFilter({
        environments,
        requested: parseEnvironmentVariablesFilter(params.get("env")),
        requestedBranches: params.getAll("branch"),
        currentEnvironmentId: environment.id,
        currentEnvironmentType: environment.type,
      })
    );
  // Read from the URL, so the header arrow moves on click while the next page loads. A view that
  // can't be sorted ignores the param.
  const currentSearchParams = new URLSearchParams(location.search);
  const isSortableView = canSortView(currentSearchParams);
  // The environments the list shows, from the URL like the sort: "View history" covers these, not
  // the route's environment, which picking another environment doesn't change.
  const shownEnvironmentIds = selectEnvironmentVariablesFilter({
    environments,
    requested: parseEnvironmentVariablesFilter(currentSearchParams.get("env")),
    requestedBranches: currentSearchParams.getAll("branch"),
    currentEnvironmentId: environment.id,
    currentEnvironmentType: environment.type,
  }).environmentIds;
  // The audit log filters by one environment: several shown (All, Preview branches) is the project.
  const historyEnvironmentId =
    shownEnvironmentIds.length === 1 ? shownEnvironmentIds[0] : undefined;
  const selectedSort = isSortableView
    ? parseEnvironmentVariablesSort(currentSearchParams.get("sort"))
    : undefined;
  const navigate = useNavigate();
  const { value: searchParamValue, values: searchParamValues } = useSearchParams();
  const filteredItems = environmentVariables;
  // The key open in the side panel, carried by the nested key route.
  const { keyParam } = useParams();
  const isShowingKeyPanel = keyParam !== undefined;
  const outletContext: EnvironmentVariablesOutletContext = { revealAll };

  const filterOptions = useMemo(
    () => availableEnvironmentVariablesFilters(environments),
    [environments]
  );
  // Follow the URL while the next page loads, so the control moves on click.
  const urlFilter = parseEnvironmentVariablesFilter(searchParamValue("env"));
  const selectedFilter = urlFilter && filterOptions.includes(urlFilter) ? urlFilter : filter;

  const previewBranches = useMemo(
    () => environments.filter((env) => env.type === "PREVIEW" && env.parentEnvironmentId !== null),
    [environments]
  );
  // The ticked branch environment ids; none means every branch. Follows the URL like the filter
  // does, and falls back to the loader's (the current branch on a branch URL).
  // Memoized on the URL so the picker gets the same array until the selection changes.
  const urlBranchesKey = searchParamValues("branch").join("\n");
  const selectedBranchIds = useMemo(() => {
    const urlBranches = urlBranchesKey ? urlBranchesKey.split("\n") : [];
    if (urlBranches.includes(ALL_BRANCHES)) {
      return [];
    }
    const urlBranchIds = previewBranches
      .filter((env) => env.branchName !== null && urlBranches.includes(env.branchName))
      .map((env) => env.id);
    return urlBranchIds.length > 0 ? urlBranchIds : filterBranchEnvironmentIds;
  }, [urlBranchesKey, previewBranches, filterBranchEnvironmentIds]);

  // Picking a view adds a history entry, so Back returns to the previous one. Search replaces.
  const navigateToView = (
    values: Record<string, string | string[] | undefined>,
    { replace = false }: { replace?: boolean } = {}
  ) => {
    const params = new URLSearchParams(location.search);
    for (const [name, value] of Object.entries(values)) {
      params.delete(name);
      for (const v of value === undefined ? [] : Array.isArray(value) ? value : [value]) {
        params.append(name, v);
      }
    }
    // The sort doesn't follow into a view that can't be sorted.
    if (!canSortView(params)) {
      params.delete("sort");
    }
    navigate(`${location.pathname}?${params.toString()}`, { replace });
  };

  // The first tick after the branch picker opens adds a history entry and the rest replace it,
  // so Back undoes one round of picking.
  const branchPickPushedRef = useRef(false);
  const selectBranches = (picked: string[]) => {
    // The reset row is never in the selection, so it's only in `picked` when it was just clicked.
    const reset = picked.includes(RESET_BRANCHES_VALUE);
    if (reset && selectedBranchIds.length === 0) {
      return;
    }
    const branchIds = reset ? [] : picked;
    const names = previewBranches
      .filter((env) => branchIds.includes(env.id) && env.branchName !== null)
      .map((env) => env.branchName!);
    navigateToView(
      {
        env: "preview",
        // On a branch URL no branch means that branch, so "All branches" has to be explicit.
        branch:
          names.length > 0
            ? names
            : environment.type === "PREVIEW" && environment.branchName
              ? ALL_BRANCHES
              : undefined,
        page: undefined,
      },
      { replace: branchPickPushedRef.current }
    );
    branchPickPushedRef.current = true;
  };

  const selectedAvailability = availabilityEnabled
    ? parseAvailabilityFilter(searchParamValue("availability"))
    : undefined;

  // The unsearched view's key count. With a search active the page only has the searched count.
  const searchPlaceholder = hasSearch
    ? "Search variables…"
    : `Search ${pagination.totalCount} ${pagination.totalCount === 1 ? "key" : "keys"}…`;

  // The create dialog reads the filter from this route's loader data, so its URL keeps the
  // search params. That also brings the user back to the same view when it closes.
  // With the key panel open the dialog opens over it, from the panel's own create route.
  const newVariablePath = `${
    keyParam !== undefined
      ? `${v3EnvironmentVariableKeyPath(organization, project, environment, keyParam)}/new`
      : v3NewEnvironmentVariablesPath(organization, project, environment)
  }${location.search}`;

  // The same list for every environment. Keeps the search, starts at the first page.
  const allEnvironmentsSearchParams = new URLSearchParams(location.search);
  allEnvironmentsSearchParams.set("env", "all");
  allEnvironmentsSearchParams.delete("page");
  allEnvironmentsSearchParams.delete("sort");
  const allEnvironmentsPath = `${location.pathname}?${allEnvironmentsSearchParams.toString()}`;

  // The compare view, starting with the one environment the list is filtered to on the left
  // (with All, or Preview without a single branch picked, the environment in the URL). Carries
  // the list's filter, so the view's way back returns to it.
  const compareSides = resolveCompareSides({
    environments,
    left:
      selectedFilter === "preview"
        ? selectedBranchIds.length === 1
          ? environments.filter((env) => env.id === selectedBranchIds[0]).map(compareSideValue)[0]
          : undefined
        : selectedFilter,
    currentEnvironmentId: environment.id,
  });
  const compareSearchParams = new URLSearchParams(
    compareSides && {
      [COMPARE_LEFT_PARAM]: compareSideValue(compareSides.left),
      [COMPARE_RIGHT_PARAM]: compareSideValue(compareSides.right),
    }
  );
  for (const name of ["env", "branch"]) {
    for (const value of currentSearchParams.getAll(name)) {
      compareSearchParams.append(name, value);
    }
  }
  const comparePath = `${v3EnvironmentVariablesComparePath(organization, project, environment)}?${compareSearchParams.toString()}`;
  // The needs attention page, on the environment the list is filtered to (with All or a branch,
  // the environment in the URL). Carries the list's filter for the way back.
  const attentionSearch = new URLSearchParams();
  for (const name of ["env", "branch"]) {
    for (const value of currentSearchParams.getAll(name)) {
      attentionSearch.append(name, value);
    }
  }
  const attentionPath = `${v3EnvironmentVariablesAttentionPath(organization, project, environment)}${
    attentionSearch.size > 0 ? `?${attentionSearch.toString()}` : ""
  }`;

  // The bar's Compare: the ticked rows' keys, between their two environments when they are in
  // exactly two, otherwise the sides the toolbar's Compare opens with.
  const compareSelectedPath = (rows: Array<{ key: string; environment: { id: string } }>) => {
    const environmentIds = new Set(rows.map((row) => row.environment.id));
    const picked =
      environmentIds.size === 2
        ? environments.filter((env) => environmentIds.has(env.id))
        : undefined;
    // Keep the toolbar's left on the left when it is one of the two.
    if (picked && compareSides && picked[1]?.id === compareSides.left.id) {
      picked.reverse();
    }
    const sides =
      (picked &&
        resolveCompareSides({
          environments,
          left: compareSideValue(picked[0]!),
          right: compareSideValue(picked[1]!),
        })) ||
      compareSides;
    const params = new URLSearchParams(
      sides && {
        [COMPARE_LEFT_PARAM]: compareSideValue(sides.left),
        [COMPARE_RIGHT_PARAM]: compareSideValue(sides.right),
      }
    );
    for (const key of new Set(rows.map((row) => row.key))) {
      params.append(COMPARE_KEY_PARAM, key);
    }
    for (const name of ["env", "branch"]) {
      for (const value of currentSearchParams.getAll(name)) {
        params.append(name, value);
      }
    }
    return `${v3EnvironmentVariablesComparePath(organization, project, environment)}?${params.toString()}`;
  };

  const tableScrollRef = useRef<HTMLDivElement>(null);

  // Add isFirst and isLast to each environment variable
  // They're set based on if they're the first or last time that `key` has been seen in the list
  const groupedEnvironmentVariables = useMemo((): GroupedEnvironmentVariable[] => {
    // Create a map to track occurrences of each key
    const keyOccurrences = new Map<string, number>();

    // First pass: count total occurrences of each key
    filteredItems.forEach((variable) => {
      keyOccurrences.set(variable.key, (keyOccurrences.get(variable.key) || 0) + 1);
    });

    // Second pass: add isFirstTime, isLastTime, and occurrences flags
    const seenKeys = new Set<string>();
    const currentOccurrences = new Map<string, number>();
    const previewEnvironmentId = environments.find(
      (env) => env.type === "PREVIEW" && env.parentEnvironmentId === null
    )?.id;

    return filteredItems.map((variable) => {
      // Track current occurrence number for this key
      const currentCount = (currentOccurrences.get(variable.key) || 0) + 1;
      currentOccurrences.set(variable.key, currentCount);

      const totalOccurrences = keyOccurrences.get(variable.key) || 1;
      const isFirstTime = !seenKeys.has(variable.key);
      const isLastTime = currentCount === totalOccurrences;

      if (isFirstTime) {
        seenKeys.add(variable.key);
      }

      return {
        ...variable,
        isFirstTime,
        isLastTime,
        occurences: totalOccurrences,
        // The delete's own rule: a value the role can read, in an environment it can write.
        // Archived branches aren't listed at all.
        canSeal: !!loaderData.vaultEnabled && variable.environment.type !== "DEVELOPMENT",
        selectable:
          !variable.permissionDenied && writableEnvironmentIds.includes(variable.environment.id),
        // The availability filter can hide the Preview base's row.
        previewBase: availabilityFilter
          ? "unknown"
          : listedPreviewBase(
              variable.key,
              filteredItems,
              previewEnvironmentId,
              filterEnvironmentIds
            ),
      };
    });
  }, [
    filteredItems,
    environments,
    filterEnvironmentIds,
    writableEnvironmentIds,
    loaderData.vaultEnabled,
    availabilityFilter,
  ]);

  // The selection is this page's rows only: the ticked ones that are listed and still selectable.
  const { selectedItems, has, select, deselect, toggle, deselectAll } = useSelectedItems();
  const selectableRows = groupedEnvironmentVariables.filter((variable) => variable.selectable);
  const selectableIds = selectableRows.map(selectionId);
  const selectedRows = selectableRows.filter((variable) => has(selectionId(variable)));
  const isEverySelected = selectedRows.length > 0 && selectedRows.length === selectableRows.length;
  // Nothing more can be ticked: every row is, or the most one delete takes are.
  const isSelectionFull =
    selectedRows.length >=
    Math.min(selectableRows.length, DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT);

  const [isBatchDeleteOpen, setIsBatchDeleteOpen] = useState(false);
  const [isBatchAvailabilityOpen, setIsBatchAvailabilityOpen] = useState(false);

  // When the bar goes away under the keyboard focus: the header's box, or with no rows left the
  // list's first control, so the focus doesn't fall to the page.
  const focusListStart = useCallback(() => {
    const list = tableScrollRef.current;
    const target =
      list?.querySelector<HTMLElement>(`input[value="${SELECT_ALL_VALUE}"]`) ??
      list?.querySelector<HTMLElement>("a[href], button:not([disabled]), input:not([disabled])");
    target?.focus();
  }, []);

  const lastToggledRef = useRef<string | null>(null);
  const toggleRow: ToggleRow = (id, shiftKey) => {
    const from = lastToggledRef.current ? selectableIds.indexOf(lastToggledRef.current) : -1;
    const to = selectableIds.indexOf(id);
    lastToggledRef.current = id;
    if (shiftKey && from !== -1 && to !== -1 && from !== to) {
      const range = selectableIds.slice(Math.min(from, to), Math.max(from, to) + 1);
      // The range takes the state the clicked row is moving to.
      if (has(id)) {
        deselect(range);
      } else {
        select(range);
      }
      return;
    }
    toggle(id);
  };

  // A ticked row that left the list (deleted elsewhere, or its branch archived) is unticked, so it
  // no longer counts toward the cap.
  const selectableKey = selectableIds.join(" ");
  useEffect(() => {
    const listed = new Set(selectableKey.split(" "));
    const gone = [...selectedItems].filter((id) => !listed.has(id));
    if (gone.length > 0) {
      deselect(gone);
    }
  }, [selectableKey, selectedItems, deselect]);

  // A page past the end (its last rows were just deleted) shows the last page: put that page in
  // the URL, so the pagination and Back agree with what's shown. Covers the single and batch delete.
  const urlPage = Number(currentSearchParams.get("page") ?? 1);
  useEffect(() => {
    if (!(urlPage > pagination.totalPages)) {
      return;
    }
    const params = new URLSearchParams(location.search);
    if (pagination.currentPage > 1) {
      params.set("page", String(pagination.currentPage));
    } else {
      params.delete("page");
    }
    navigate(`${location.pathname}?${params.toString()}${location.hash}`, {
      replace: true,
      preventScrollReset: true,
    });
  }, [urlPage, pagination.totalPages, pagination.currentPage, location, navigate]);

  // Ticks made before the page hydrated: select them (the header's box stands for every row).
  useTickedBeforeHydration(tableScrollRef, (values) =>
    select(values.includes(SELECT_ALL_VALUE) ? selectableIds : values)
  );

  // Another filter, branch, search, sort or page is another list: start with nothing ticked.
  // Not on mount, where nothing is ticked but what the line above just selected.
  const listView = listViewSearch(new URLSearchParams(location.search));
  const clearedListViewRef = useRef(listView);
  useEffect(() => {
    if (clearedListViewRef.current === listView) {
      return;
    }
    clearedListViewRef.current = listView;
    deselectAll();
    lastToggledRef.current = null;
  }, [listView, deselectAll]);

  const shouldVirtualize = groupedEnvironmentVariables.length > SSR_ROW_WINDOW;
  const [isVirtualized, setIsVirtualized] = useState(false);

  useLayoutEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
    setIsVirtualized(shouldVirtualize);
  }, [shouldVirtualize]);

  const staticRows = useMemo(() => {
    if (shouldVirtualize) {
      return groupedEnvironmentVariables.slice(0, SSR_ROW_WINDOW);
    }
    return groupedEnvironmentVariables;
  }, [groupedEnvironmentVariables, shouldVirtualize]);

  const tableColumnCount = (vercelIntegration?.enabled ? 7 : 6) + (availabilityEnabled ? 1 : 0);

  return (
    <PageContainer>
      <NavBar>
        <PageTitle
          title="Environment variables"
          accessory={
            loaderData.canEnableVault || loaderData.vaultEnabled ? (
              <SimpleTooltip
                delayDuration={0}
                button={
                  <QuestionMarkIcon className="size-4 text-text-dimmed transition hover:text-text-bright" />
                }
                side="bottom"
                className="max-w-sm p-3"
                content="Secret Proxy keeps secrets out of task code. It adds the real values only to outbound requests to allowed domains."
              />
            ) : undefined
          }
        />
        <PageAccessories>
          {auditLog ? (
            auditLog.canView ? (
              <LinkButton
                to={organizationAuditLogPath(organization, {
                  category: "envvars",
                  project: project.id,
                  environment: historyEnvironmentId,
                })}
                variant="secondary/small"
              >
                View history
              </LinkButton>
            ) : (
              <Button
                variant="secondary/small"
                disabled
                tooltip="You don't have permission to view the audit log"
              >
                View history
              </Button>
            )
          ) : null}
          <WhenAgentUnavailable>
            <DocsHeaderButton path="v3/deploy-environment-variables">
              Environment variables docs
            </DocsHeaderButton>
          </WhenAgentUnavailable>
        </PageAccessories>
      </NavBar>
      <PageBody scrollable={false}>
        <ResizablePanelGroup orientation="horizontal" className="max-h-full">
          <ResizablePanel id="environment-variables-main" min={"100px"}>
            <div className={cn("flex h-full min-h-0 flex-col")}>
              {(loaderData.canEnableVault || loaderData.vaultEnabled) && (
                <VaultBanner
                  enabled={!!loaderData.vaultEnabled}
                  disable={loaderData.vaultDisable}
                />
              )}
              {availabilityEnabled && availabilityOlderCli && (
                <OlderCliCallout
                  olderCli={availabilityOlderCli}
                  cliVersion={availabilityCliVersion}
                />
              )}
              {/* One row that wraps when the key panel leaves it too little room. The search,
                  filter and branch picker wrap one by one and stay next to each other; Reveal values
                  and Add new stay together at the right end of their line. */}
              <div className="flex flex-wrap items-center gap-1.5 px-2 py-2">
                <SearchInput
                  placeholder={searchPlaceholder}
                  resetParams={["page"]}
                  shortcut={{ key: "/" }}
                  autoFocus
                />
                <SegmentedControl
                  name="env"
                  variant="secondary/small"
                  value={selectedFilter}
                  options={filterOptions.map((option) => ({
                    value: option,
                    label: <EnvironmentFilterLabel filter={option} />,
                  }))}
                  onChange={(value) =>
                    navigateToView({ env: value, branch: undefined, page: undefined })
                  }
                />
                {selectedFilter === "preview" && previewBranches.length > 0 && (
                  <Select<string[], EnvironmentVariablesEnvironment>
                    variant="secondary/small"
                    value={selectedBranchIds}
                    setValue={selectBranches}
                    setOpen={(open) => {
                      if (open) {
                        branchPickPushedRef.current = false;
                      }
                    }}
                    placeholder="All branches"
                    items={previewBranches}
                    className="w-fit min-w-40"
                    filter={{
                      // Only names that contain what was typed: no acronym or fuzzy matches.
                      threshold: matchSorter.rankings.CONTAINS,
                      // The raw name so a typed "/" matches, and a spaced one so "audit log" does too.
                      keys: [
                        (item) => item.branchName ?? "",
                        (item) => item.branchName?.replace(/[/_-]/g, " ") ?? "",
                      ],
                    }}
                    empty={<div className="p-3 text-xs text-text-dimmed">No branches found.</div>}
                    text={(value) =>
                      value.length === 0
                        ? "All branches"
                        : value.length === 1
                          ? (previewBranches.find((env) => env.id === value[0])?.branchName ??
                            "1 branch")
                          : `${value.length} branches`
                    }
                    dropdownIcon
                  >
                    {(matches) => (
                      <>
                        <SelectItem
                          value={RESET_BRANCHES_VALUE}
                          hideOnClick
                          checkIcon={
                            <Ariakit.SelectItemCheck
                              checked={selectedBranchIds.length === 0}
                              className="size-8 flex-none text-text-bright"
                            />
                          }
                          className="border-b border-grid-dimmed"
                        >
                          All branches
                        </SelectItem>
                        {matches?.map((env) => (
                          <SelectItem key={env.id} value={env.id}>
                            {env.branchName}
                          </SelectItem>
                        ))}
                      </>
                    )}
                  </Select>
                )}
                {availabilityEnabled && (
                  <Select<string, string>
                    aria-label="Available in"
                    variant="secondary/small"
                    value={selectedAvailability ?? ANY_AVAILABILITY}
                    setValue={(value) =>
                      navigateToView({
                        availability: parseAvailabilityFilter(value),
                        page: undefined,
                      })
                    }
                    items={Object.keys(availabilityMenuLabels)}
                    text={(value) => `Available in: ${availabilityMenuLabels[value]}`}
                    className="w-fit"
                    dropdownIcon
                  >
                    {(matches) =>
                      matches.map((value) => (
                        <SelectItem key={value} value={value}>
                          {availabilityMenuLabels[value]}
                        </SelectItem>
                      ))
                    }
                  </Select>
                )}
                <div className="ml-auto flex items-center justify-end gap-1.5 pl-0.5">
                  <Switch
                    variant="secondary/small"
                    label="Reveal values"
                    checked={revealAll}
                    onCheckedChange={(e) => setRevealAll(e.valueOf())}
                  />
                  {compareSides && (
                    <LinkButton
                      to={comparePath}
                      variant="secondary/small"
                      LeadingIcon={ArrowsRightLeftIcon}
                    >
                      Compare
                    </LinkButton>
                  )}
                  {attentionCount !== undefined && (
                    <LinkButton
                      to={attentionPath}
                      variant="secondary/small"
                      LeadingIcon={ExclamationCircleIcon}
                      tooltip={
                        attentionCount > 0
                          ? `${attentionCount} ${attentionCount === 1 ? "key is" : "keys are"} missing, changed in the last 24 hours, or could be replaced with OIDC. Empty values are checked on the page.`
                          : undefined
                      }
                    >
                      Needs attention
                      {attentionCount > 0 && (
                        <span className="ml-1 tabular-nums text-text-dimmed">{attentionCount}</span>
                      )}
                    </LinkButton>
                  )}
                  <LinkButton
                    to={newVariablePath}
                    variant="primary/small"
                    LeadingIcon={PlusIcon}
                    shortcut={{ key: "n", ignoreWhileDialogOpen: true }}
                  >
                    Add new
                  </LinkButton>
                </div>
              </div>
              {/* The selection bar floats over the bottom of the table, above the pager. */}
              <div className="relative flex min-h-0 flex-1 flex-col">
                <div
                  ref={tableScrollRef}
                  className={cn(
                    "min-h-0 flex-1 overflow-auto scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control",
                    // Room to scroll the last row out from under the bar, also when it wraps to two lines.
                    selectedRows.length > 0 && "pb-28"
                  )}
                >
                  <Table
                    containerClassName={cn(
                      filteredItems.length === 0 && "border-t-0",
                      "overflow-visible"
                    )}
                  >
                    <TableHeader>
                      <TableRow>
                        <TableHeaderCell className="w-0 pl-3 pr-0">
                          {selectableRows.length > 0 && (
                            <Checkbox
                              aria-label="Select every value on this page"
                              value={SELECT_ALL_VALUE}
                              checked={isEverySelected}
                              ref={(element) => {
                                if (element) {
                                  element.indeterminate =
                                    selectedRows.length > 0 && !isEverySelected;
                                }
                              }}
                              onChange={() => {
                                lastToggledRef.current = null;
                                if (isSelectionFull) {
                                  deselectAll();
                                } else {
                                  select(selectableIds);
                                }
                              }}
                            />
                          )}
                        </TableHeaderCell>
                        <TableHeaderCell
                          className={vercelIntegration?.enabled ? "w-[22%]" : "w-[25%]"}
                        >
                          Key
                        </TableHeaderCell>
                        <TableHeaderCell
                          className={cn(
                            "pl-0",
                            vercelIntegration?.enabled
                              ? availabilityEnabled
                                ? "w-[21%]"
                                : "w-[32%]"
                              : availabilityEnabled
                                ? "w-[26%]"
                                : "w-[37%]"
                          )}
                        >
                          Value
                        </TableHeaderCell>
                        <TableHeaderCell
                          className={vercelIntegration?.enabled ? "w-[13%]" : "w-[15%]"}
                        >
                          <SimpleTooltip
                            delayDuration={0}
                            button={
                              <span className="flex items-center gap-1">
                                Environment
                                <InformationCircleIcon className="size-4 text-text-dimmed" />
                              </span>
                            }
                            content="Dev environment variables specified here will be overridden by ones in your .env file when running locally."
                            className="max-w-60"
                          />
                        </TableHeaderCell>
                        {availabilityEnabled && (
                          <TableHeaderCell className="w-[11%]">
                            <SimpleTooltip
                              delayDuration={0}
                              button={
                                <span className="flex items-center gap-1">
                                  Available in
                                  <InformationCircleIcon className="size-4 text-text-dimmed" />
                                </span>
                              }
                              tabbable
                              content={`Whether runs, builds or both get this value. Builds honor it from ${cliVersionLabel(availabilityCliVersion)}. A value in Secret Proxy is only for runs.`}
                              className="max-w-60"
                            />
                          </TableHeaderCell>
                        )}
                        {vercelIntegration?.enabled && (
                          <TableHeaderCell className="w-[8%]">
                            <SimpleTooltip
                              delayDuration={0}
                              button={
                                <span className="flex items-center gap-1">
                                  Sync
                                  <InformationCircleIcon className="size-4 text-text-dimmed" />
                                </span>
                              }
                              content="When enabled, this variable will be pulled from Vercel during builds. Requires 'Pull env vars before build' to be enabled in settings."
                            />
                          </TableHeaderCell>
                        )}
                        <TableHeaderCell
                          className={vercelIntegration?.enabled ? "w-[24%]" : "w-[22%]"}
                          sortDirection={
                            selectedSort === "updated"
                              ? "desc"
                              : selectedSort === "updated-asc"
                                ? "asc"
                                : null
                          }
                          onSort={
                            isSortableView
                              ? () =>
                                  navigateToView({
                                    sort: nextEnvironmentVariablesSort(selectedSort),
                                    page: undefined,
                                  })
                              : undefined
                          }
                          tooltip={
                            isSortableView
                              ? undefined
                              : "Pick one environment to sort by last updated."
                          }
                        >
                          Updated
                        </TableHeaderCell>
                        <TableHeaderCell hiddenLabel className="w-0">
                          Actions
                        </TableHeaderCell>
                      </TableRow>
                    </TableHeader>
                    {groupedEnvironmentVariables.length > 0 ? (
                      isVirtualized && shouldVirtualize ? (
                        <EnvironmentVariablesVirtualTableBody
                          groupedEnvironmentVariables={groupedEnvironmentVariables}
                          scrollRef={tableScrollRef}
                          revealAll={revealAll}
                          vercelIntegration={vercelIntegration}
                          availabilityEnabled={availabilityEnabled}
                          columnCount={tableColumnCount}
                          onToggleRow={toggleRow}
                        />
                      ) : (
                        <TableBody>
                          {staticRows.map((variable) => (
                            <EnvironmentVariableTableRow
                              key={`${variable.id}-${variable.environment.id}`}
                              variable={variable}
                              revealAll={revealAll}
                              vercelIntegration={vercelIntegration}
                              availabilityEnabled={availabilityEnabled}
                              onToggleRow={toggleRow}
                            />
                          ))}
                        </TableBody>
                      )
                    ) : (
                      <TableBody>
                        <TableRow>
                          <TableCell colSpan={tableColumnCount}>
                            {availabilityFilter && !projectHasNoVariables ? (
                              <div className="flex flex-col items-center justify-center gap-y-4 py-8">
                                <Paragraph>
                                  {availabilityUnreadable ? (
                                    <>
                                      You do not have permission to read the values
                                      {filter !== "all" && ` in ${environmentFilterLabels[filter]}`}
                                      .
                                    </>
                                  ) : (
                                    <>
                                      No values
                                      {filter !== "all" && ` in ${environmentFilterLabels[filter]}`}
                                      {hasSearch && " that match your search"} are available in:{" "}
                                      {availabilityFilterLabels[availabilityFilter]}.
                                    </>
                                  )}
                                </Paragraph>
                              </div>
                            ) : !hasSearch ? (
                              <div className="flex flex-col items-center justify-center gap-y-4 py-8">
                                <Header2>
                                  {projectHasNoVariables
                                    ? "You haven't set any environment variables yet."
                                    : `No variables in ${environmentFilterLabels[filter]} yet`}
                                </Header2>
                                <div className="flex items-center gap-2">
                                  <LinkButton
                                    to={newVariablePath}
                                    variant="primary/medium"
                                    LeadingIcon={PlusIcon}
                                    shortcut={{ key: "n", ignoreWhileDialogOpen: true }}
                                  >
                                    Add new
                                  </LinkButton>
                                  {!projectHasNoVariables && (
                                    <LinkButton to={allEnvironmentsPath} variant="secondary/medium">
                                      View all environments
                                    </LinkButton>
                                  )}
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-col items-center justify-center gap-y-4 py-8">
                                <Paragraph>
                                  {filter === "all"
                                    ? "No variables match your search."
                                    : `No variables in ${environmentFilterLabels[filter]} match your search.`}
                                </Paragraph>
                                {filter !== "all" && (
                                  <LinkButton to={allEnvironmentsPath} variant="secondary/small">
                                    Search all environments
                                  </LinkButton>
                                )}
                              </div>
                            )}
                          </TableCell>
                        </TableRow>
                      </TableBody>
                    )}
                  </Table>
                </div>
                <SelectionBar
                  count={selectedRows.length}
                  label={
                    <>
                      {selectedRows.length} selected
                      {selectedRows.length >= DELETE_ENVIRONMENT_VARIABLE_VALUES_LIMIT && (
                        <span className="font-normal text-text-dimmed"> (the most at once)</span>
                      )}
                    </>
                  }
                  onClear={deselectAll}
                  restoreFocus={focusListStart}
                  actions={[
                    {
                      label: "Compare",
                      icon: ArrowsRightLeftIcon,
                      variant: "secondary/small",
                      ...compareSelectedLink(compareSelectedPath(selectedRows)),
                    },
                    ...(availabilityEnabled
                      ? [
                          {
                            label: "Available in…",
                            icon: AdjustmentsHorizontalIcon,
                            variant: "secondary/small" as const,
                            onClick: () => setIsBatchAvailabilityOpen(true),
                          },
                        ]
                      : []),
                    {
                      label: "Delete",
                      icon: TrashIcon,
                      variant: "danger/small",
                      onClick: () => setIsBatchDeleteOpen(true),
                    },
                  ]}
                />
                {availabilityEnabled && (
                  <BatchAvailabilityDialog
                    selected={selectedRows}
                    isOpen={isBatchAvailabilityOpen}
                    setIsOpen={setIsBatchAvailabilityOpen}
                    restoreFocus={focusListStart}
                  />
                )}
                <BatchDeleteDialog
                  selected={selectedRows}
                  isOpen={isBatchDeleteOpen}
                  setIsOpen={setIsBatchDeleteOpen}
                  restoreFocus={focusListStart}
                />
              </div>
              {pagination.totalPages > 1 && (
                <div className="flex items-center justify-end border-t border-grid-dimmed px-2 py-2">
                  <PaginationControls
                    currentPage={pagination.currentPage}
                    totalPages={pagination.totalPages}
                  />
                </div>
              )}
            </div>
          </ResizablePanel>
          <ResizableHandle
            id="environment-variables-handle"
            className={collapsibleHandleClassName(isShowingKeyPanel)}
          />
          <ResizablePanel
            id="environment-variables-key"
            min="420px"
            // Narrow enough that, in a 1280px window, the search and the filter still share the
            // toolbar's first line next to the panel.
            default="480px"
            className="overflow-hidden"
            collapsible
            collapsed={!isShowingKeyPanel}
            onCollapseChange={() => {}}
            collapsedSize="0px"
            collapseAnimation={RESIZABLE_PANEL_ANIMATION}
          >
            <div className="h-full" style={{ minWidth: 420 }}>
              {isShowingKeyPanel && <Outlet context={outletContext} />}
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      </PageBody>
      {/* Without a key panel the only route under the list is the create dialog. */}
      {!isShowingKeyPanel && <Outlet context={outletContext} />}
    </PageContainer>
  );
}

// The header checkbox's value. Not a selection id (those are two ids around a colon).
const SELECT_ALL_VALUE = "all";

// The picker's "All branches" row. Not a branch environment id, so it never matches one.
const RESET_BRANCHES_VALUE = "__all_branches__";

const environmentFilterLabels: Record<EnvironmentVariablesFilter, string> = {
  dev: "Dev",
  stg: "Staging",
  prod: "Prod",
  preview: "Preview",
  all: "All",
};

function EnvironmentFilterLabel({ filter }: { filter: EnvironmentVariablesFilter }) {
  if (filter === "all") {
    return <span>{environmentFilterLabels.all}</span>;
  }

  const environment = { type: environmentTypeForFilter(filter) };

  return (
    <span className="flex items-center gap-1">
      <EnvironmentIcon environment={environment} className="size-3.5 shrink-0" />
      <span className={environmentTextClassName(environment)}>
        {environmentFilterLabels[filter]}
      </span>
    </span>
  );
}

const ANY_AVAILABILITY = "any";
const availabilityMenuLabels: Record<string, string> = {
  [ANY_AVAILABILITY]: "Any",
  ...availabilityFilterLabels,
};

function AvailabilityLabel({ availability }: { availability: AvailabilityReading }) {
  return (
    <span
      className={cn("text-sm", availability === "none" ? "text-text-dimmed" : "text-text-bright")}
    >
      {availabilityLabels[availability]}
    </span>
  );
}

function OlderCliCallout({
  olderCli,
  cliVersion,
}: {
  olderCli: NonNullable<ListPageLoaderData["availabilityOlderCli"]>;
  cliVersion: string;
}) {
  return (
    <Callout variant="warning" className="mx-2 mt-2 w-auto">
      <div className="text-sm">
        <strong>Builds still get every value</strong>
        <p className="text-text-dimmed">
          Recent deploys to {environmentFullTitle(olderCli.environment)} used{" "}
          {cliVersionLabel(olderCli.version)}. Builds honor "Available in" from{" "}
          {cliVersionLabel(cliVersion)}, please upgrade to the latest Trigger version.
        </p>
      </div>
    </Callout>
  );
}

function getBorderedCellClassName(variable: GroupedEnvironmentVariable) {
  if (variable.occurences <= 1) {
    return "";
  }

  if (variable.isLastTime) {
    return "";
  }

  return "relative after:absolute after:bottom-0 after:left-0 after:right-0 after:h-px after:bg-grid-bright group-hover/table-row:after:bg-grid-bright group-hover/table-row:before:bg-grid-bright";
}

function EnvironmentVariableTableRow({
  variable,
  revealAll,
  vercelIntegration,
  availabilityEnabled,
  onToggleRow,
}: {
  variable: GroupedEnvironmentVariable;
  revealAll: boolean;
  vercelIntegration: PageVercelIntegration | null;
  availabilityEnabled: boolean;
  onToggleRow: ToggleRow;
}) {
  const cellClassName = "py-2";
  const borderedCellClassName = getBorderedCellClassName(variable);
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const location = useLocation();
  // Any row of a key opens that key's panel, keeping the list's view.
  const path = `${v3EnvironmentVariableKeyPath(organization, project, environment, variable.key)}${listViewSearch(new URLSearchParams(location.search))}`;
  // Every row of the key open in the side panel is marked, as the selected row is on other lists.
  const { keyParam } = useParams();
  const isSelected = keyParam === variable.key;
  const { has, selectedItems } = useSelectedItems();
  const id = selectionId(variable);
  const isTicked = has(id);
  const isAnyTicked = selectedItems.size > 0;
  // A selection id starts with the variable's id, which every row of the key shares.
  const isKeyTicked =
    isAnyTicked && [...selectedItems].some((item) => item.startsWith(`${variable.id}:`));
  const tickClassName = tickCellClassName({ isTicked, isAnyTicked, isSelected });
  const tickActionClassName = isTicked ? "text-text-bright" : undefined;

  return (
    <TableRow
      className={variable.isLastTime ? "after:bg-surface-control" : "after:bg-transparent"}
      isSelected={isSelected}
    >
      {/* No link in this cell, so ticking a row never opens the key panel. */}
      <TableCell className={cn("w-0 pl-3 pr-0", isTicked && tickClassName)} isSelected={isSelected}>
        {variable.selectable && (
          <Checkbox
            aria-label={`Select ${variable.key} in ${environmentFullTitle(variable.environment)}`}
            value={id}
            checked={has(id)}
            // A Shift-click would otherwise select the page's text between the two clicks.
            onMouseDown={(event) => {
              if (event.shiftKey) {
                event.preventDefault();
              }
            }}
            onChange={(event) =>
              onToggleRow(id, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)
            }
          />
        )}
      </TableCell>
      <TableCell
        to={path}
        isTabbableCell
        isSelected={isSelected}
        // The key's name is on its first row: kept clear when another of its rows is ticked.
        className={isKeyTicked && !isTicked ? undefined : tickClassName}
        actionClassName={cn("font-mono", isKeyTicked && "text-text-bright")}
        trailingContent={variable.isFirstTime ? <CopyKeyButton value={variable.key} /> : undefined}
      >
        {variable.isFirstTime ? (
          <TruncatedText
            text={variable.key}
            className="relative max-w-md"
            tooltip={<span className="block max-w-md break-all font-mono">{variable.key}</span>}
          />
        ) : null}
        {variable.vaultHosts && <VaultDomains hosts={variable.vaultHosts} />}
      </TableCell>
      <TableCell
        className={cn(cellClassName, borderedCellClassName, "relative after:left-3", tickClassName)}
        isSelected={isSelected}
        hasAction
      >
        <RowLink to={path} />
        {/* Above the row's link, and only the value's own controls take clicks. */}
        <div className="pointer-events-none relative w-full [&_button]:pointer-events-auto [&_input]:pointer-events-auto">
          {variable.vaultHosts ? (
            <SealedInVault />
          ) : (
            <EnvironmentVariableValue variable={variable} revealAll={revealAll} />
          )}
        </div>
      </TableCell>

      <TableCell
        to={path}
        className={cn(borderedCellClassName, tickClassName)}
        actionClassName={tickActionClassName}
        isSelected={isSelected}
      >
        <EnvironmentCombo environment={variable.environment} className="text-sm" />
      </TableCell>
      {availabilityEnabled && (
        <TableCell
          to={path}
          className={cn(borderedCellClassName, tickClassName)}
          actionClassName={tickActionClassName}
          isSelected={isSelected}
        >
          {!variable.permissionDenied && <AvailabilityLabel availability={variable.availability} />}
        </TableCell>
      )}
      {vercelIntegration?.enabled && (
        <TableCell
          className={cn(cellClassName, borderedCellClassName, "relative", tickClassName)}
          isSelected={isSelected}
          hasAction
        >
          <RowLink to={path} />
          {variable.environment.type !== "DEVELOPMENT" && (
            <div className="relative w-fit">
              <VercelSyncCheckbox
                envVarKey={variable.key}
                environmentType={variable.environment.type as TriggerEnvironmentType}
                syncEnabled={shouldSyncEnvVar(
                  vercelIntegration.syncEnvVarsMapping,
                  variable.key,
                  variable.environment.type as TriggerEnvironmentType
                )}
                pullEnvVarsEnabledForEnv={isPullEnvVarsEnabledForEnvironment(
                  vercelIntegration.pullEnvVarsBeforeBuild,
                  variable.environment.type as TriggerEnvironmentType
                )}
              />
            </div>
          )}
        </TableCell>
      )}
      <TableCell
        to={path}
        className={cn(borderedCellClassName, tickClassName)}
        actionClassName={tickActionClassName}
        isSelected={isSelected}
      >
        <EnvironmentVariableUpdated variable={variable} />
      </TableCell>
      <TableCellMenu
        isSticky
        isSelected={isSelected}
        className={cn("[&:has([data-hidden-buttons])]:w-auto w-0", isTicked && tickClassName)}
        hiddenButtons={
          // No edit/delete for environments the role can't manage — the value
          // is withheld, and the action enforces write:envvars independently.
          variable.permissionDenied ? undefined : (
            <>
              {variable.vaultHosts ? (
                variable.selectable && <EditVaultValueButton variable={variable} />
              ) : (
                <>
                  {variable.selectable && variable.canSeal && (
                    <VaultValueDialog
                      variable={variable}
                      trigger={<Button variant="secondary/small">To Secret Proxy…</Button>}
                    />
                  )}
                  <EditEnvironmentVariablePanel variable={variable} revealAll={revealAll} />
                </>
              )}
              {/* Only where the role can write, the same rule as the row's checkbox. */}
              {variable.selectable && (
                <DeleteEnvironmentVariableButton
                  variable={variable}
                  previewBase={variable.previewBase}
                />
              )}
            </>
          )
        }
      />
    </TableRow>
  );
}

/**
 * The row's link under a cell that holds its own controls: it fills the cell, so a click
 * anywhere else in the cell opens the panel. Not a tab stop: the key cell's link is the row's.
 */
function RowLink({ to }: { to: string }) {
  return <Link to={to} tabIndex={-1} aria-hidden className="absolute inset-0" />;
}

function EnvironmentVariablesVirtualTableBody({
  groupedEnvironmentVariables,
  scrollRef,
  revealAll,
  vercelIntegration,
  availabilityEnabled,
  columnCount,
  onToggleRow,
}: {
  groupedEnvironmentVariables: GroupedEnvironmentVariable[];
  scrollRef: RefObject<HTMLDivElement | null>;
  revealAll: boolean;
  vercelIntegration: PageVercelIntegration | null;
  availabilityEnabled: boolean;
  columnCount: number;
  onToggleRow: ToggleRow;
}) {
  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual is not compatible with compiler memoization.
  const rowVirtualizer = useVirtualizer({
    count: groupedEnvironmentVariables.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_ESTIMATE_HEIGHT,
    overscan: VIRTUAL_OVERSCAN,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const topSpacerHeight = virtualItems[0]?.start ?? 0;
  const bottomSpacerHeight = rowVirtualizer.getTotalSize() - (virtualItems.at(-1)?.end ?? 0);

  return (
    <TableBody>
      {topSpacerHeight > 0 && (
        <tr aria-hidden style={{ height: topSpacerHeight }}>
          <td colSpan={columnCount} />
        </tr>
      )}
      {virtualItems.map((virtualRow) => {
        const variable = groupedEnvironmentVariables[virtualRow.index];
        if (!variable) {
          return null;
        }

        return (
          <EnvironmentVariableTableRow
            key={`${variable.id}-${variable.environment.id}`}
            variable={variable}
            revealAll={revealAll}
            vercelIntegration={vercelIntegration}
            availabilityEnabled={availabilityEnabled}
            onToggleRow={onToggleRow}
          />
        );
      })}
      {bottomSpacerHeight > 0 && (
        <tr aria-hidden style={{ height: bottomSpacerHeight }}>
          <td colSpan={columnCount} />
        </tr>
      )}
    </TableBody>
  );
}

/**
 * Toggle component for controlling whether an environment variable is pulled from Vercel.
 *
 * When enabled, the variable will be pulled from Vercel during builds.
 * By default, all variables are pulled unless explicitly disabled.
 *
 * Note: If the env slug is missing from syncEnvVarsMapping, all vars are pulled by default.
 * Only when syncEnvVarsMapping[envSlug][envVarName] = false, the env var is skipped during builds.
 */
function VercelSyncCheckbox({
  envVarKey,
  environmentType,
  syncEnabled,
  pullEnvVarsEnabledForEnv,
}: {
  envVarKey: string;
  environmentType: "PRODUCTION" | "STAGING" | "PREVIEW" | "DEVELOPMENT";
  syncEnabled: boolean;
  pullEnvVarsEnabledForEnv: boolean;
}) {
  const fetcher = useFetcher();
  const revalidator = useRevalidator();

  const isLoading = fetcher.state !== "idle";

  // Revalidate loader data after successful submission (without full page reload)
  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data) {
      const data = fetcher.data as { success?: boolean };
      if (data.success) {
        revalidator.revalidate();
      }
    }
  }, [fetcher.state, fetcher.data, revalidator]);

  const handleChange = (checked: boolean) => {
    fetcher.submit(
      {
        action: "update-vercel-sync",
        key: envVarKey,
        environmentType,
        syncEnabled: checked.toString(),
      },
      { method: "post" }
    );
  };

  // If pull env vars is disabled for this environment, show disabled state
  if (!pullEnvVarsEnabledForEnv) {
    return (
      <SimpleTooltip
        button={<Switch variant="small" checked={false} disabled onCheckedChange={() => {}} />}
        content="Enable 'Pull env vars before build' for this environment in Vercel settings."
      />
    );
  }

  return (
    <Switch
      variant="small"
      checked={syncEnabled}
      disabled={isLoading}
      onCheckedChange={handleChange}
    />
  );
}
