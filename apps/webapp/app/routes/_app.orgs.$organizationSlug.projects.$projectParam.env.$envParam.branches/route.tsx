import { AutoArchiveSettings } from "~/routes/resources.branches.auto-archive";
import { ArrowUpCircleIcon, CheckIcon, PlusIcon } from "@heroicons/react/20/solid";
import { useSearchParams } from "@remix-run/react";
import { type ReactNode, useCallback } from "react";
import { DocsHeaderButton } from "~/components/DocsPanel";
import { SearchInput } from "~/components/primitives/SearchInput";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { BranchEnvironmentIconSmall } from "~/assets/icons/EnvironmentIcons";
import { BranchesNoBranchableEnvironment, BranchesNoBranches } from "~/components/BlankStatePanels";
import { Feedback } from "~/components/Feedback";
import { GitMetadata } from "~/components/GitMetadata";
import { AdminDebugTooltip } from "~/components/admin/debugTooltip";
import { MainCenteredContainer, PageBody, PageContainer } from "~/components/layout/AppLayout";
import { Badge } from "~/components/primitives/Badge";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { CopyableText } from "~/components/primitives/CopyableText";
import { DateTime } from "~/components/primitives/DateTime";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { Header3 } from "~/components/primitives/Headers";
import { NavBar, PageAccessories, PageTitle } from "~/components/primitives/PageHeader";
import { PaginationControls } from "~/components/primitives/Pagination";
import { Paragraph } from "~/components/primitives/Paragraph";
import { PopoverMenuItem } from "~/components/primitives/Popover";
import * as Property from "~/components/primitives/PropertyTable";
import { Switch } from "~/components/primitives/Switch";
import {
  Table,
  TableBlankRow,
  TableBody,
  TableCell,
  TableCellMenu,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "~/components/primitives/Table";
import { InfoIconTooltip, SimpleTooltip } from "~/components/primitives/Tooltip";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useShowSelfServe } from "~/hooks/useShowSelfServe";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";

import { BranchesPresenter } from "~/presenters/v3/BranchesPresenter.server";
import { logger } from "~/services/logger.server";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { cn } from "~/utils/cn";
import {
  branchesPath,
  ProjectParamSchema,
  v3BillingPath,
  v3BranchesAddOnPath,
} from "~/utils/pathBuilder";
import { PurchaseBranchesModal } from "~/components/branches/PurchaseBranchesModal";
import { useCurrentPlan } from "../_app.orgs.$organizationSlug/route";
import { ArchiveButton } from "../resources.branches.archive";
import { NewBranchPanel } from "~/components/branches/NewBranchPanel";
import { BranchesOptions } from "~/utils/branches";
import { IconArrowBearRight2 } from "@tabler/icons-react";
import { branchesAgentPageContext } from "~/components/dashboard-agent/suggested-prompts";
import { WhenAgentUnavailable } from "~/components/dashboard-agent/WhenAgentUnavailable";
import type { Handle } from "~/utils/handle";
import { pageMeta } from "~/utils/pageTitle";

export const meta = pageMeta("Preview branches");

export const loader = dashboardLoader(
  {
    params: ProjectParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
  },
  async ({ request, params, user, ability }) => {
    const userId = user.id;
    const { projectParam } = params;

    const searchParams = new URL(request.url).searchParams;
    const parsedSearchParams = BranchesOptions.safeParse(Object.fromEntries(searchParams));
    const options = parsedSearchParams.success ? parsedSearchParams.data : {};

    try {
      const presenter = new BranchesPresenter();
      const result = await presenter.call({
        userId,
        projectSlug: projectParam,
        env: "preview",
        ...options,
      });

      return typedjson({
        ...result,
        canManageBranches:
          ability.can("write", { type: "branches", envType: "PREVIEW" }) ||
          ability.can("write", { type: "deployments", envType: "PREVIEW" }),
        canManageBilling: ability.can("manage", { type: "billing" }),
      });
    } catch (error) {
      logger.error("Error loading preview branches page", {
        error,
        organizationSlug: params.organizationSlug,
      });
      throw new Response(undefined, {
        status: 400,
        statusText: "Something went wrong, if this problem persists please contact support.",
      });
    }
  }
);

export const handle: Handle = {
  agentPageContext: (data) => branchesAgentPageContext(data),
};

export default function Page() {
  const {
    branchableEnvironment,
    branches,
    hasFilters: _hasFilters,
    limits,
    currentPage,
    totalPages,
    hasBranches,
    canPurchaseBranches,
    canManageBranches,
    canManageBilling,
    autoArchiveAvailable,
    extraBranches,
    branchPricing,
    maxBranchQuota,
    planBranchLimit,
  } = useTypedLoaderData<typeof loader>();
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();

  const plan = useCurrentPlan();
  const showSelfServe = useShowSelfServe();
  const requiresUpgrade =
    plan?.v3Subscription?.plan &&
    limits.used >= plan.v3Subscription.plan.limits.branches.number &&
    !plan.v3Subscription.plan.limits.branches.canExceed;
  const canUpgrade =
    plan?.v3Subscription?.plan && !plan.v3Subscription.plan.limits.branches.canExceed;
  const atBranchLimit = limits.used >= limits.limit;
  const usageRatio = limits.limit > 0 ? Math.min(limits.used / limits.limit, 1) : 0;

  if (!branchableEnvironment) {
    return (
      <PageContainer>
        <NavBar>
          <PageTitle title="Preview branches" />
        </NavBar>
        <PageBody>
          <MainCenteredContainer className="max-w-md">
            <BranchesNoBranchableEnvironment showSelfServe={showSelfServe} />
          </MainCenteredContainer>
        </PageBody>
      </PageContainer>
    );
  }

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title="Preview branches" />
        <PageAccessories>
          <AdminDebugTooltip>
            <Property.Table>
              {branches.map((branch) => (
                <Property.Item key={branch.id}>
                  <Property.Label>{branch.branchName}</Property.Label>
                  <Property.Value>
                    <CopyableText value={branch.id} asChild hideTooltip />
                  </Property.Value>
                </Property.Item>
              ))}
            </Property.Table>
          </AdminDebugTooltip>

          <WhenAgentUnavailable>
            <DocsHeaderButton path="deployment/preview-branches">Branches docs</DocsHeaderButton>
          </WhenAgentUnavailable>
          {!hasBranches && limits.isAtLimit && (
            <UpgradePanel
              limits={limits}
              canUpgrade={canUpgrade ?? false}
              canPurchaseBranches={canPurchaseBranches}
              branchPricing={branchPricing}
              extraBranches={extraBranches}
              maxBranchQuota={maxBranchQuota}
              planBranchLimit={planBranchLimit}
              canManageBilling={canManageBilling}
            />
          )}
        </PageAccessories>
      </NavBar>
      <PageBody scrollable={false}>
        <div
          className={cn(
            "grid max-h-full min-h-full",
            hasBranches ? "grid-rows-[auto_1fr_auto]" : "grid-rows-[1fr]"
          )}
        >
          {hasBranches && (
            <div className="flex items-center justify-between gap-x-1.5 p-2">
              <BranchFilters>
                {autoArchiveAvailable && (
                  <AutoArchiveSettings
                    environment={branchableEnvironment}
                    canManage={canManageBranches}
                  />
                )}
              </BranchFilters>
              <div className="flex shrink-0 items-center gap-1.5">
                {limits.isAtLimit ? (
                  <UpgradePanel
                    limits={limits}
                    canUpgrade={canUpgrade ?? false}
                    canPurchaseBranches={canPurchaseBranches}
                    branchPricing={branchPricing}
                    extraBranches={extraBranches}
                    maxBranchQuota={maxBranchQuota}
                    planBranchLimit={planBranchLimit}
                    canManageBilling={canManageBilling}
                  />
                ) : (
                  <NewBranchPanel
                    button={
                      <Button
                        variant="primary/small"
                        shortcut={{ key: "n" }}
                        LeadingIcon={PlusIcon}
                        leadingIconClassName="text-white"
                        fullWidth
                        textAlignLeft
                        disabled={!canManageBranches}
                        tooltip={
                          canManageBranches
                            ? undefined
                            : "You don't have permission to create branches."
                        }
                      >
                        New branch…
                      </Button>
                    }
                    env="preview"
                  />
                )}
                <PaginationControls
                  currentPage={currentPage}
                  totalPages={totalPages}
                  showPageNumbers={false}
                />
              </div>
            </div>
          )}
          {!hasBranches ? (
            <MainCenteredContainer className="max-w-md">
              <BranchesNoBranches
                env="preview"
                limits={limits}
                canUpgrade={canUpgrade ?? false}
                showSelfServe={showSelfServe}
                canCreateBranches={canManageBranches}
              />
            </MainCenteredContainer>
          ) : (
            <>
              <div className="grid max-h-full min-h-full grid-rows-[1fr] overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHeaderCell>Branch</TableHeaderCell>
                      <TableHeaderCell>Created</TableHeaderCell>
                      {autoArchiveAvailable && (
                        <>
                          <TableHeaderCell>Last deployment</TableHeaderCell>
                          <TableHeaderCell>Auto-archive</TableHeaderCell>
                        </>
                      )}
                      <TableHeaderCell>Git</TableHeaderCell>
                      <TableHeaderCell>Archived</TableHeaderCell>
                      <TableHeaderCell>
                        <span className="sr-only">Actions</span>
                      </TableHeaderCell>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {branches.length === 0 ? (
                      <TableBlankRow colSpan={autoArchiveAvailable ? 7 : 5}>
                        <Paragraph>There are no matches for your filters</Paragraph>
                      </TableBlankRow>
                    ) : (
                      branches.map((branch) => {
                        const path = branchesPath(organization, project, branch);
                        const cellClass = branch.archivedAt ? "opacity-50" : "";
                        const isSelected = branch.id === environment.id;

                        return (
                          <TableRow key={branch.id}>
                            <TableCell isTabbableCell className={cellClass}>
                              <div className="flex items-center gap-1">
                                <BranchEnvironmentIconSmall
                                  className={cn("size-4", isSelected && "text-preview")}
                                />
                                <CopyableText
                                  value={branch.branchName ?? ""}
                                  className={cn(isSelected && "text-preview")}
                                />
                                {isSelected && <Badge variant="extra-small">Current</Badge>}
                              </div>
                            </TableCell>
                            <TableCell className={cellClass}>
                              <DateTime date={branch.createdAt} />
                            </TableCell>
                            {autoArchiveAvailable && (
                              <>
                                <TableCell className={cellClass}>
                                  {branch.lastDeploymentAt ? (
                                    <DateTime date={branch.lastDeploymentAt} />
                                  ) : (
                                    "Never"
                                  )}
                                </TableCell>
                                <TableCell className={cellClass}>
                                  {branch.archivedAt ? (
                                    "–"
                                  ) : !branch.autoArchive ? (
                                    "Disabled"
                                  ) : branch.autoArchive.status === "protected" ? (
                                    "Never"
                                  ) : branch.autoArchive.status === "inProgress" ? (
                                    "Deployment in progress"
                                  ) : (
                                    <DateTime
                                      includeTime={false}
                                      date={branch.autoArchive.archiveAt}
                                    />
                                  )}
                                </TableCell>
                              </>
                            )}
                            <TableCell className={cellClass}>
                              <div className="-ml-1 flex items-center">
                                <GitMetadata git={branch.git} />
                              </div>
                            </TableCell>
                            <TableCell className={cellClass}>
                              {branch.archivedAt ? (
                                <CheckIcon className="size-4 text-text-dimmed" />
                              ) : (
                                "–"
                              )}
                            </TableCell>
                            <TableCellMenu
                              className="pl-32"
                              isSticky
                              hiddenButtons={
                                isSelected ? null : (
                                  <LinkButton
                                    to={path}
                                    variant="secondary/small"
                                    LeadingIcon={IconArrowBearRight2}
                                    leadingIconClassName="text-blue-500 -mr-2"
                                    className="pl-1.5"
                                  >
                                    Switch to branch
                                  </LinkButton>
                                )
                              }
                              popoverContent={
                                !isSelected || !branch.archivedAt ? (
                                  <>
                                    {isSelected ? null : (
                                      <PopoverMenuItem
                                        to={path}
                                        icon={IconArrowBearRight2}
                                        leadingIconClassName="text-blue-500 -mr-0.5 -ml-1"
                                        title="Switch to branch"
                                      />
                                    )}
                                    {!branch.archivedAt ? (
                                      <ArchiveButton
                                        environment={branch}
                                        canArchive={canManageBranches}
                                      />
                                    ) : null}
                                  </>
                                ) : null
                              }
                            />
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </div>

              <div className="flex w-full items-start justify-between">
                <div className="flex h-fit w-full items-center gap-4 border-t border-grid-bright bg-background-bright p-[0.86rem] pl-4">
                  <SimpleTooltip
                    button={
                      <div className="size-6">
                        <svg className="h-full w-full -rotate-90 overflow-visible">
                          <circle
                            className="fill-none stroke-grid-bright"
                            strokeWidth="4"
                            r="10"
                            cx="12"
                            cy="12"
                          />
                          <circle
                            className={`fill-none ${
                              atBranchLimit ? "stroke-error" : "stroke-success"
                            }`}
                            strokeWidth="4"
                            r="10"
                            cx="12"
                            cy="12"
                            strokeDasharray={`${usageRatio * 62.8} 62.8`}
                            strokeDashoffset="0"
                            strokeLinecap="round"
                          />
                        </svg>
                      </div>
                    }
                    content={`${Math.round(usageRatio * 100)}%`}
                  />
                  <div className="flex w-full items-center justify-between gap-6">
                    {requiresUpgrade ? (
                      <Header3 className="text-error">
                        You've used all {limits.limit} of your branches. Archive one or upgrade your
                        plan to enable more.
                      </Header3>
                    ) : (
                      <div className="flex items-center gap-1">
                        <Header3 className={atBranchLimit ? "text-error" : undefined}>
                          You've used {limits.used}/{limits.limit} of your branches
                        </Header3>
                        <InfoIconTooltip content="Archived branches don't count towards your limit." />
                      </div>
                    )}

                    {canPurchaseBranches && branchPricing ? (
                      <PurchaseBranchesModal
                        actionPath={v3BranchesAddOnPath(organization)}
                        canManageBilling={canManageBilling}
                        branchPricing={branchPricing}
                        extraBranches={extraBranches}
                        activeBranches={limits.used}
                        maxQuota={maxBranchQuota}
                        planBranchLimit={planBranchLimit}
                      />
                    ) : canUpgrade ? (
                      showSelfServe ? (
                        <div className="flex items-center gap-3">
                          <Paragraph variant="small" className="whitespace-nowrap text-text-dimmed">
                            Upgrade plan for more Preview Branches
                          </Paragraph>
                          <LinkButton
                            to={v3BillingPath(organization)}
                            variant="secondary/small"
                            LeadingIcon={ArrowUpCircleIcon}
                            leadingIconClassName="text-indigo-500"
                          >
                            Upgrade
                          </LinkButton>
                        </div>
                      ) : (
                        <Feedback
                          defaultValue="enterprise"
                          button={<Button variant="secondary/small">Request more</Button>}
                        />
                      )
                    ) : null}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </PageBody>
    </PageContainer>
  );
}

export function BranchFilters({ children }: { children?: ReactNode }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { showArchived } = BranchesOptions.parse(Object.fromEntries(searchParams.entries()));

  const handleArchivedChange = useCallback(
    (checked: boolean) => {
      setSearchParams((s) => {
        if (checked) {
          s.set("showArchived", "true");
        } else {
          s.delete("showArchived");
        }
        s.delete("page");
        return s;
      });
    },
    [setSearchParams]
  );

  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <SearchInput placeholder="Search branch name…" resetParams={["page"]} />
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        <Switch
          checked={showArchived ?? false}
          onCheckedChange={handleArchivedChange}
          label="Show archived"
          variant="secondary/small"
        />
        {children}
      </div>
    </div>
  );
}

function UpgradePanel({
  limits,
  canUpgrade,
  canPurchaseBranches,
  branchPricing,
  extraBranches,
  maxBranchQuota,
  planBranchLimit,
  canManageBilling,
}: {
  limits: {
    used: number;
    limit: number;
  };
  canUpgrade: boolean;
  canPurchaseBranches: boolean;
  branchPricing: { stepSize: number; centsPerStep: number } | null;
  extraBranches: number;
  maxBranchQuota: number;
  planBranchLimit: number;
  canManageBilling: boolean;
}) {
  const organization = useOrganization();
  const showSelfServe = useShowSelfServe();

  if (canPurchaseBranches && branchPricing) {
    return (
      <PurchaseBranchesModal
        actionPath={v3BranchesAddOnPath(organization)}
        canManageBilling={canManageBilling}
        branchPricing={branchPricing}
        extraBranches={extraBranches}
        activeBranches={limits.used}
        maxQuota={maxBranchQuota}
        planBranchLimit={planBranchLimit}
        triggerButton={
          <Button
            LeadingIcon={PlusIcon}
            leadingIconClassName="text-white"
            variant="primary/small"
            shortcut={{ key: "n" }}
          >
            Purchase more…
          </Button>
        }
      />
    );
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          LeadingIcon={PlusIcon}
          leadingIconClassName="text-white"
          variant="primary/small"
          shortcut={{ key: "n" }}
        >
          New branch
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>You've exceeded your limit</DialogHeader>
        <div className="mt-2">
          <Paragraph spacing>
            You've used {limits.used}/{limits.limit} of your branches.
          </Paragraph>
          <Paragraph>You can archive one or upgrade your plan for more.</Paragraph>
        </div>
        <DialogFooter>
          {canUpgrade ? (
            showSelfServe ? (
              <LinkButton variant="primary/small" to={v3BillingPath(organization)}>
                Upgrade
              </LinkButton>
            ) : (
              <Feedback
                defaultValue="enterprise"
                button={<Button variant="secondary/small">Request more</Button>}
              />
            )
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
