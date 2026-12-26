import { ArrowUpCircleIcon, PlusIcon, TrashIcon } from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import { type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import { Form, useNavigation } from "@remix-run/react";
import { IconChartHistogram, IconEdit } from "@tabler/icons-react";
import { Type } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { defaultChartConfig } from "~/components/code/ChartConfigPanel";
import { Feedback } from "~/components/Feedback";
import { MainCenteredContainer, PageBody, PageContainer } from "~/components/layout/AppLayout";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTrigger,
} from "~/components/primitives/Dialog";
import { FormButtons } from "~/components/primitives/FormButtons";
import { Header3 } from "~/components/primitives/Headers";
import { InfoPanel } from "~/components/primitives/InfoPanel";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { NavBar, PageAccessories, PageTitle } from "~/components/primitives/PageHeader";
import { Paragraph } from "~/components/primitives/Paragraph";
import {
  Popover,
  PopoverContent,
  PopoverVerticalEllipseTrigger,
} from "~/components/primitives/Popover";
import { Sheet, SheetContent } from "~/components/primitives/SheetV3";
import { useToast } from "~/components/primitives/Toast";
import { SimpleTooltip } from "~/components/primitives/Tooltip";
import { QueryEditor, type QueryEditorSaveData } from "~/components/query/QueryEditor";
import { env } from "~/env.server";
import { useDashboardEditor } from "~/hooks/useDashboardEditor";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useOrganization, useWidgetLimitPerDashboard } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { redirectWithSuccessMessage } from "~/models/message.server";
import { findProjectBySlug } from "~/models/project.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import { getTaskIdentifiers } from "~/models/task.server";
import { MetricDashboardPresenter } from "~/presenters/v3/MetricDashboardPresenter.server";
import { QueryPresenter } from "~/presenters/v3/QueryPresenter.server";
import { removeFavoritesByUrlSubstring } from "~/services/dashboardPreferences.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { MetricDashboardService } from "~/v3/services/metricDashboard.server";
import { tryCatch } from "@trigger.dev/core/utils";
import { hasAdminDisplayAccess, requireUser } from "~/services/session.server";
import { hasOrgAdminAccess } from "~/services/staffAccessRoute.server";
import {
  EnvironmentParamSchema,
  queryPath,
  v3BillingPath,
  v3BuiltInDashboardPath,
} from "~/utils/pathBuilder";
import { MetricDashboard } from "../_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.dashboards.$dashboardKey/route";
import { useCurrentPlan } from "../_app.orgs.$organizationSlug/route";
import { dashboardsAgentPageContext } from "~/components/dashboard-agent/suggested-prompts";
import type { Handle } from "~/utils/handle";
import { pageMeta } from "~/utils/pageTitle";

export const meta = pageMeta<typeof loader>(({ data }) => [
  data?.title ?? "Dashboard",
  "Dashboards",
]);

const ParamSchema = EnvironmentParamSchema.extend({
  dashboardId: z.string(),
});

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  const { projectParam, organizationSlug, envParam, dashboardId } = ParamSchema.parse(params);

  const project = await findProjectBySlug(organizationSlug, projectParam, user.id);
  if (!project) {
    throw new Response(undefined, {
      status: 404,
      statusText: "Project not found",
    });
  }

  const environment = await findEnvironmentBySlug(project.id, envParam, user.id);
  if (!environment) {
    throw new Response(undefined, {
      status: 404,
      statusText: "Environment not found",
    });
  }

  const dashboardPresenter = new MetricDashboardPresenter();
  const queryPresenter = new QueryPresenter();

  const [dashboard, { defaultQuery, history }, possibleTasks] = await Promise.all([
    dashboardPresenter.customDashboard({
      friendlyId: dashboardId,
      organizationId: project.organizationId,
    }),
    queryPresenter.call({
      organizationId: project.organizationId,
    }),
    getTaskIdentifiers(environment.id),
  ]);

  // Admins, impersonating users and ORG_ADMIN_UI grant holders can use EXPLAIN
  const isAdmin = hasAdminDisplayAccess(
    user,
    await hasOrgAdminAccess(request, user, project.organizationId)
  );

  // Compute widget count from dashboard layout
  const widgetCount = Object.keys(dashboard.layout.widgets).length;

  return typedjson({
    ...dashboard,
    // Query editor data
    queryDefaultQuery: defaultQuery,
    queryHistory: history,
    isAdmin,
    maxRows: env.QUERY_CLICKHOUSE_MAX_RETURNED_ROWS,
    possibleTasks,
    widgetCount,
  });
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const user = await requireUser(request);
  const { projectParam, organizationSlug, envParam, dashboardId } = ParamSchema.parse(params);

  const project = await findProjectBySlug(organizationSlug, projectParam, user.id);
  if (!project) {
    throw new Response("Project not found", { status: 404 });
  }

  const service = new MetricDashboardService();
  const ref = { organizationId: project.organizationId, friendlyId: dashboardId };

  const [lookupError, dashboard] = await tryCatch(service.get(ref));
  if (lookupError) {
    if (lookupError instanceof ServiceValidationError) {
      throw new Response(lookupError.message, { status: lookupError.status ?? 400 });
    }
    throw lookupError;
  }

  const formData = await request.formData();
  const action = formData.get("action");

  switch (action) {
    case "delete": {
      await service.delete(ref);

      // Drop any favorites pointing at this dashboard so the side menu doesn't keep a dead link
      await removeFavoritesByUrlSubstring({
        user,
        substring: `/dashboards/custom/${dashboard.friendlyId}`,
      });

      return redirectWithSuccessMessage(
        v3BuiltInDashboardPath(
          { slug: organizationSlug },
          { slug: projectParam },
          { slug: envParam },
          "overview"
        ),
        request,
        `Deleted "${dashboard.title}" dashboard`
      );
    }
    case "rename": {
      const newTitle = formData.get("title");
      if (typeof newTitle !== "string" || newTitle.trim().length === 0) {
        throw new Response("Title is required", { status: 400 });
      }

      await service.update({ ...ref, title: newTitle.trim() });

      return typedjson({ success: true });
    }
    default: {
      throw new Response("Invalid action", { status: 400 });
    }
  }
};

export const handle: Handle = {
  agentPageContext: (data) => dashboardsAgentPageContext(data),
};

export default function Page() {
  const {
    friendlyId,
    title,
    layout: dashboardLayout,
    defaultPeriod,
    queryDefaultQuery,
    queryHistory,
    isAdmin,
    maxRows,
    possibleTasks,
    widgetCount: _initialWidgetCount,
  } = useTypedLoaderData<typeof loader>();

  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const plan = useCurrentPlan();
  const maxPeriodDays = plan?.v3Subscription?.plan?.limits?.queryPeriodDays?.number;

  // Widget limits
  const widgetLimitPerDashboard = useWidgetLimitPerDashboard();
  const planLimits = (plan?.v3Subscription?.plan?.limits as any)?.metricWidgetsPerDashboard;
  const canExceedWidgets = typeof planLimits === "object" && planLimits.canExceed === true;

  // Build the action URLs - both use the resource route to avoid full page renders on POST
  const widgetActionUrl = `/resources/orgs/${organization.slug}/projects/${project.slug}/env/${environment.slug}/dashboards/${friendlyId}/widgets`;
  const layoutActionUrl = widgetActionUrl;

  const toast = useToast();

  const handleSyncError = useCallback(
    (error: Error, action: string) => {
      const actionMessages: Record<string, string> = {
        add: "Failed to add widget",
        update: "Failed to update widget",
        delete: "Failed to delete widget",
        duplicate: "Failed to duplicate widget",
        layout: "Failed to save layout",
      };

      const message = actionMessages[action] || "Failed to save changes";

      toast.error(`${message}. Your changes may not be saved.`, { title: "Sync Error" });
    },
    [toast]
  );

  // Add title dialog state
  const [showAddTitleDialog, setShowAddTitleDialog] = useState(false);
  const [newTitleValue, setNewTitleValue] = useState("");

  // Widget limit dialog state (triggered when hook blocks add/duplicate)
  const [showWidgetLimitDialog, setShowWidgetLimitDialog] = useState(false);

  const handleWidgetLimitReached = useCallback(() => {
    setShowWidgetLimitDialog(true);
  }, []);

  // Use the dashboard editor hook for all state management
  const { state, actions } = useDashboardEditor({
    initialData: dashboardLayout,
    widgetActionUrl,
    layoutActionUrl,
    widgetLimit: canExceedWidgets ? undefined : widgetLimitPerDashboard,
    onSyncError: handleSyncError,
    onWidgetLimitReached: handleWidgetLimitReached,
  });

  // Reactive widget count from editor state (title widgets don't count against limits)
  const currentWidgetCount = Object.values(state.widgets).filter(
    (w) => w.display.type !== "title"
  ).length;
  const totalWidgetCount = Object.keys(state.widgets).length;
  const widgetLimits = { used: currentWidgetCount, limit: widgetLimitPerDashboard };
  const widgetIsAtLimit = currentWidgetCount >= widgetLimitPerDashboard;
  const widgetLimitRatio =
    widgetLimits.limit > 0 ? widgetLimits.used / widgetLimits.limit : widgetLimits.used > 0 ? 1 : 0;
  const widgetLimitPercent = Math.min(100, Math.max(0, Math.round(widgetLimitRatio * 100)));
  const widgetCanUpgrade = plan?.v3Subscription?.plan && !canExceedWidgets;

  // Build the query action URL for the editor
  const queryActionUrl = queryPath(
    { slug: organization.slug },
    { slug: project.slug },
    { slug: environment.slug }
  );

  // Handle save from the QueryEditor
  const handleSave = useCallback(
    (data: QueryEditorSaveData) => {
      if (state.editorMode?.type === "add") {
        actions.addWidget(data.title, data.query, data.config);
      } else if (state.editorMode?.type === "edit") {
        actions.updateWidget(state.editorMode.widgetId, data.title, data.query, data.config);
      }
    },
    [state.editorMode, actions]
  );

  // Render save button for the QueryEditor
  const renderSaveForm = useCallback(
    (data: QueryEditorSaveData) => {
      const isAdd = state.editorMode?.type === "add";

      return (
        <Button
          type="button"
          variant="primary/small"
          disabled={!data.query}
          onClick={() => handleSave(data)}
        >
          {isAdd ? "Add to dashboard" : "Save changes"}
        </Button>
      );
    },
    [state.editorMode, handleSave]
  );

  // Prepare editor props when in editor mode
  const editorProps = state.editorMode
    ? (() => {
        const mode =
          state.editorMode.type === "add"
            ? { type: "dashboard-add" as const, dashboardId: friendlyId, dashboardName: title }
            : {
                type: "dashboard-edit" as const,
                dashboardId: friendlyId,
                dashboardName: title,
                widgetId: state.editorMode.widgetId,
                widgetName: state.editorMode.widget.title,
              };

        // For edit mode, use the widget's existing values as defaults
        const editorDefaultQuery =
          state.editorMode.type === "edit" ? state.editorMode.widget.query : queryDefaultQuery;
        const editorDefaultChartConfig =
          state.editorMode.type === "edit" && state.editorMode.widget.display.type === "chart"
            ? {
                chartType: state.editorMode.widget.display.chartType,
                xAxisColumn: state.editorMode.widget.display.xAxisColumn,
                yAxisColumns: state.editorMode.widget.display.yAxisColumns,
                groupByColumn: state.editorMode.widget.display.groupByColumn,
                stacked: state.editorMode.widget.display.stacked,
                sortByColumn: state.editorMode.widget.display.sortByColumn,
                sortDirection: state.editorMode.widget.display.sortDirection,
                aggregation: state.editorMode.widget.display.aggregation,
                showTotal: state.editorMode.widget.display.showTotal,
                seriesColors: state.editorMode.widget.display.seriesColors,
              }
            : defaultChartConfig;
        const editorDefaultBigNumberConfig =
          state.editorMode.type === "edit" && state.editorMode.widget.display.type === "bignumber"
            ? {
                column: state.editorMode.widget.display.column,
                aggregation: state.editorMode.widget.display.aggregation,
                sortDirection: state.editorMode.widget.display.sortDirection,
                abbreviate: state.editorMode.widget.display.abbreviate,
                prefix: state.editorMode.widget.display.prefix,
                suffix: state.editorMode.widget.display.suffix,
              }
            : undefined;
        const editorDefaultResultsView =
          state.editorMode.type === "edit" ? state.editorMode.widget.display.type : "table";
        // Pass the existing result data when editing
        const editorDefaultData =
          state.editorMode.type === "edit" ? state.editorMode.widget.resultData : undefined;

        return {
          mode,
          editorDefaultQuery,
          editorDefaultChartConfig,
          editorDefaultBigNumberConfig,
          editorDefaultResultsView,
          editorDefaultData,
        };
      })()
    : null;

  const dashboardMenu = (
    <Popover>
      <PopoverVerticalEllipseTrigger variant="secondary" />
      <PopoverContent className="w-fit min-w-40 p-1" align="end">
        <div className="flex flex-col gap-1">
          <RenameDashboardDialog title={title} />
          <DeleteDashboardDialog title={title} />
        </div>
      </PopoverContent>
    </Popover>
  );

  const filterAccessories = (
    <div className="flex items-center gap-x-1.5">
      {widgetIsAtLimit ? (
        <>
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="primary/small" LeadingIcon={PlusIcon} shortcut={{ key: "c" }}>
                Add chart
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>You've exceeded your widget limit</DialogHeader>
              <DialogDescription>
                You've used {widgetLimits.used}/{widgetLimits.limit} widgets on this dashboard.
              </DialogDescription>
              <DialogFooter>
                {widgetCanUpgrade ? (
                  <LinkButton variant="primary/small" to={v3BillingPath(organization)}>
                    Upgrade
                  </LinkButton>
                ) : (
                  <Feedback
                    button={<Button variant="primary/small">Request more</Button>}
                    defaultValue="help"
                  />
                )}
              </DialogFooter>
            </DialogContent>
          </Dialog>
          <Button
            variant="secondary/small"
            LeadingIcon={Type}
            className="pl-1.5"
            iconSpacing="gap-x-1"
            tooltip="Add section title"
            shortcut={{ key: "h" }}
            onClick={() => {
              setNewTitleValue("");
              setShowAddTitleDialog(true);
            }}
          >
            Add title
          </Button>
        </>
      ) : (
        <>
          <Button
            variant="primary/small"
            LeadingIcon={IconChartHistogram}
            className="pl-1.5"
            iconSpacing="gap-x-1.5"
            shortcut={{ key: "c" }}
            onClick={actions.openAddEditor}
          >
            Add chart
          </Button>
          <Button
            variant="secondary/small"
            LeadingIcon={Type}
            className="pl-1.5"
            iconSpacing="gap-x-1"
            tooltip="Add section title"
            shortcut={{ key: "h" }}
            onClick={() => {
              setNewTitleValue("");
              setShowAddTitleDialog(true);
            }}
          >
            Add title
          </Button>
        </>
      )}
      {dashboardMenu}
    </div>
  );

  return (
    <PageContainer>
      <NavBar>
        <PageTitle title={title} />
        <PageAccessories>{totalWidgetCount === 0 && dashboardMenu}</PageAccessories>
      </NavBar>
      <PageBody scrollable={false}>
        <div className="flex h-full flex-col">
          <div className="min-h-0 flex-1">
            {totalWidgetCount === 0 ? (
              <MainCenteredContainer className="max-w-md">
                <InfoPanel
                  icon={IconChartHistogram}
                  iconClassName="text-metrics"
                  panelClassName="max-full"
                  title="Add your first chart"
                  accessory={
                    <Button
                      variant="primary/small"
                      LeadingIcon={PlusIcon}
                      onClick={actions.openAddEditor}
                    >
                      Add chart
                    </Button>
                  }
                >
                  <Paragraph variant="small">
                    Charts let you visualize your task metrics. Write a query to pull data from your
                    runs, then choose how to display it on this dashboard.
                  </Paragraph>
                </InfoPanel>
              </MainCenteredContainer>
            ) : (
              <MetricDashboard
                key={friendlyId}
                layout={state.layout}
                widgets={state.widgets}
                defaultPeriod={defaultPeriod}
                editable={true}
                possibleTasks={possibleTasks}
                onLayoutChange={actions.updateLayout}
                onEditWidget={actions.openEditEditor}
                onRenameWidget={actions.renameWidget}
                onDeleteWidget={actions.deleteWidget}
                onDuplicateWidget={actions.duplicateWidget}
                filterAccessories={filterAccessories}
              />
            )}
          </div>
          {Number.isFinite(widgetLimits.limit) && (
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
                            widgetIsAtLimit ? "stroke-error" : "stroke-success"
                          }`}
                          strokeWidth="4"
                          r="10"
                          cx="12"
                          cy="12"
                          strokeDasharray={`${widgetLimitRatio * 62.8} 62.8`}
                          strokeDashoffset="0"
                          strokeLinecap="round"
                        />
                      </svg>
                    </div>
                  }
                  content={`${widgetLimitPercent}%`}
                />
                <div className="flex w-full items-center justify-between gap-6">
                  {widgetIsAtLimit ? (
                    <Header3 className="text-error">
                      You've used all {widgetLimits.limit} of your available widgets. Upgrade your
                      plan to enable more.
                    </Header3>
                  ) : (
                    <Header3>
                      You've used {widgetLimits.used}/{widgetLimits.limit} of your charts
                    </Header3>
                  )}
                  {widgetCanUpgrade ? (
                    <LinkButton
                      to={v3BillingPath(organization)}
                      variant="secondary/small"
                      LeadingIcon={ArrowUpCircleIcon}
                      leadingIconClassName="text-indigo-500"
                    >
                      Upgrade
                    </LinkButton>
                  ) : (
                    <Feedback
                      button={<Button variant="secondary/small">Request more…</Button>}
                      defaultValue="help"
                    />
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </PageBody>

      {/* Query Editor Sheet - opens on top of the dashboard */}
      <Sheet open={!!state.editorMode} onOpenChange={(open) => !open && actions.closeEditor()}>
        <SheetContent
          side="right"
          className="w-[90vw] max-w-none rounded-l-lg border-l border-grid-dimmed p-0 sm:max-w-none"
        >
          {editorProps && (
            <QueryEditor
              defaultQuery={editorProps.editorDefaultQuery}
              defaultScope="environment"
              defaultPeriod={defaultPeriod}
              defaultResultsView={
                editorProps.editorDefaultResultsView === "chart"
                  ? "graph"
                  : editorProps.editorDefaultResultsView === "bignumber"
                    ? "bignumber"
                    : "table"
              }
              defaultChartConfig={editorProps.editorDefaultChartConfig}
              defaultBigNumberConfig={editorProps.editorDefaultBigNumberConfig}
              defaultData={editorProps.editorDefaultData}
              history={queryHistory}
              isAdmin={isAdmin}
              maxRows={maxRows}
              queryActionUrl={queryActionUrl}
              mode={editorProps.mode}
              maxPeriodDays={maxPeriodDays}
              save={renderSaveForm}
              onClose={actions.closeEditor}
            />
          )}
        </SheetContent>
      </Sheet>

      {/* Add title dialog */}
      <Dialog open={showAddTitleDialog} onOpenChange={setShowAddTitleDialog}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>Add title</DialogHeader>
          <form
            className="space-y-4 pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (newTitleValue.trim()) {
                actions.addTitleWidget(newTitleValue.trim());
                setShowAddTitleDialog(false);
              }
            }}
          >
            <InputGroup>
              <Label>Title</Label>
              <Input
                value={newTitleValue}
                onChange={(e) => setNewTitleValue(e.target.value)}
                placeholder="Section title"
                autoFocus
              />
            </InputGroup>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="tertiary/medium">Cancel</Button>
              </DialogClose>
              <Button type="submit" variant="primary/medium" disabled={!newTitleValue.trim()}>
                Add
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Widget limit dialog - triggered by hook when add/duplicate is blocked */}
      <Dialog open={showWidgetLimitDialog} onOpenChange={setShowWidgetLimitDialog}>
        <DialogContent>
          <DialogHeader>You've exceeded your widget limit</DialogHeader>
          <DialogDescription>
            You've used {widgetLimits.used}/{widgetLimits.limit} widgets on this dashboard.
          </DialogDescription>
          <DialogFooter>
            {widgetCanUpgrade ? (
              <LinkButton variant="primary/small" to={v3BillingPath(organization)}>
                Upgrade
              </LinkButton>
            ) : (
              <Feedback
                button={<Button variant="primary/small">Request more</Button>}
                defaultValue="help"
              />
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}

function RenameDashboardDialog({ title }: { title: string }) {
  const navigation = useNavigation();
  const [isOpen, setIsOpen] = useState(false);
  const [newTitle, setNewTitle] = useState(title);

  const isRenaming =
    navigation.state !== "idle" &&
    navigation.formMethod === "post" &&
    navigation.formData?.get("action") === "rename";

  // Close dialog when navigation completes
  useEffect(() => {
    if (navigation.state === "idle") {
      // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
      setIsOpen(false);
    }
  }, [navigation.state]);

  // Sync newTitle state when title changes (after successful rename)
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect, react/no-deriving-state-in-effects -- A completed rename intentionally resets this editable title draft.
    setNewTitle(title);
  }, [title]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        <Button
          variant="small-menu-item"
          LeadingIcon={IconEdit}
          fullWidth
          textAlignLeft
          className="pl-0.5 pr-3"
          leadingIconClassName="gap-x-0"
        >
          Rename dashboard
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>Rename dashboard</DialogHeader>
        <Form method="post" className="space-y-4">
          <input type="hidden" name="action" value="rename" />
          <InputGroup>
            <Label>Title</Label>
            <Input
              name="title"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Dashboard title"
              required
              autoFocus
            />
          </InputGroup>
          <FormButtons
            confirmButton={
              <Button
                type="submit"
                variant="primary/medium"
                disabled={isRenaming || !newTitle.trim()}
              >
                {isRenaming ? "Saving…" : "Save"}
              </Button>
            }
            cancelButton={
              <DialogClose asChild>
                <Button variant="tertiary/medium">Cancel</Button>
              </DialogClose>
            }
          />
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDashboardDialog({ title }: { title: string }) {
  const navigation = useNavigation();
  const [isOpen, setIsOpen] = useState(false);

  const isDeleting =
    navigation.state !== "idle" &&
    navigation.formMethod === "post" &&
    navigation.formData?.get("action") === "delete";

  // Close dialog when navigation completes
  useEffect(() => {
    if (navigation.state === "idle") {
      // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
      setIsOpen(false);
    }
  }, [navigation.state]);

  return (
    <Dialog open={isOpen} onOpenChange={setIsOpen}>
      <DialogTrigger asChild>
        <Button
          variant="small-menu-item"
          LeadingIcon={TrashIcon}
          leadingIconClassName="text-rose-500"
          fullWidth
          textAlignLeft
        >
          Delete dashboard
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>Delete dashboard</DialogHeader>
        <div className="mb-2 mt-4 flex flex-col gap-2">
          <Paragraph>
            Are you sure you want to delete <strong>"{title}"</strong>? This action cannot be undone
            and all widgets on this dashboard will be permanently removed.
          </Paragraph>
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="secondary/medium">Cancel</Button>
          </DialogClose>
          <Form method="post">
            <Button
              type="submit"
              name="action"
              value="delete"
              variant="danger/medium"
              LeadingIcon={TrashIcon}
              disabled={isDeleting}
            >
              {isDeleting ? "Deleting…" : "Delete"}
            </Button>
          </Form>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
