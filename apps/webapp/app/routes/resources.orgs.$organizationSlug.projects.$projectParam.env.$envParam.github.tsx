import { deploymentOnboardingEnabled } from "~/v3/services/deploymentOnboardingEnabled.server";
import {
  createGitSettingsAutosave,
  gitSettingsKey,
  saveGitSettings,
  type AutosaveState,
} from "~/components/deployments/gitSettingsAutosave";
import { GitHubBranchTracking } from "~/components/deployments/GitHubBranchTracking";
import { IgnoredPatternsEditor } from "~/components/deployments/IgnoredPatternsEditor";
import { GitHubOnboardingConnection } from "~/components/deployments/GitHubOnboardingConnection";
import { getFormProps, getInputProps, useForm } from "@conform-to/react";
import { parseWithZod } from "~/utils/conform";
import {
  ArrowUpCircleIcon,
  ArrowUpRightIcon,
  CheckCircleIcon,
  LockClosedIcon,
  PlusIcon,
} from "@heroicons/react/20/solid";
import { DialogClose } from "@radix-ui/react-dialog";
import {
  Form,
  useActionData,
  useLocation,
  useNavigate,
  useNavigation,
  useSearchParams,
  useRevalidator,
} from "@remix-run/react";
import { type LoaderFunctionArgs, json } from "@remix-run/server-runtime";
import { GitBranchIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { typedjson, useTypedFetcher } from "remix-typedjson";
import { z } from "zod";
import { OctoKitty } from "~/components/GitHubLoginButton";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { DateTime } from "~/components/primitives/DateTime";
import { Dialog, DialogContent, DialogHeader, DialogTrigger } from "~/components/primitives/Dialog";
import { Fieldset } from "~/components/primitives/Fieldset";
import { FormButtons } from "~/components/primitives/FormButtons";
import { FormError } from "~/components/primitives/FormError";
import { Hint } from "~/components/primitives/Hint";
import { Input } from "~/components/primitives/Input";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { Paragraph } from "~/components/primitives/Paragraph";
import { PermissionLink } from "~/components/primitives/PermissionLink";
import { Select, SelectItem } from "~/components/primitives/Select";
import {
  SettingsRow,
  SettingsActions,
  SettingsBlock,
  SettingsRowDescription,
  SettingsRowTitle,
  SETTINGS_ROW_TITLE_GAP,
} from "~/components/primitives/SettingsLayout";
import {
  EnvironmentIcon,
  environmentFullTitle,
  environmentTextClassName,
} from "~/components/environments/EnvironmentLabel";
import { Spinner, SpinnerWhite } from "~/components/primitives/Spinner";
import { Switch } from "~/components/primitives/Switch";
import { TextLink } from "~/components/primitives/TextLink";
import {
  redirectBackWithErrorMessage,
  redirectBackWithSuccessMessage,
  redirectWithErrorMessage,
  redirectWithSuccessMessage,
} from "~/models/message.server";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import { findProjectBySlug } from "~/models/project.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import { env } from "~/env.server";
import { GitHubSettingsPresenter } from "~/presenters/v3/GitHubSettingsPresenter.server";
import { canConnectIntegration, resolveIntegrationAccess } from "~/v3/deploymentAccess.server";
import { ignorePatternLimits } from "~/v3/github/ignorePatternLimits.server";
import { logger } from "~/services/logger.server";
import { triggerInitialDeployment } from "~/services/platform.v3.server";
import { marketplaceInitialDeploymentOptions } from "~/v3/services/marketplaceInitialDeploymentOptions.server";
import { ProjectSettingsService } from "~/services/projectSettings.server";
import { rbac } from "~/services/rbac.server";
import { dashboardAction } from "~/services/routeBuilders/dashboardBuilder";
import { requireUserId } from "~/services/session.server";
import { VercelIntegrationService } from "~/services/vercelIntegration.server";
import { cn } from "~/utils/cn";
import {
  EnvironmentParamSchema,
  githubAppInstallPath,
  v3ProjectSettingsIntegrationsPath,
} from "~/utils/pathBuilder";
import {
  type BranchTrackingConfig,
  type BuildFilters,
  type IgnorePatternLimits,
  ignorePatternsSchema,
} from "~/v3/github";
import { sanitizeGitHubSettingsRedirect } from "~/v3/github/githubSettingsRedirect.server";
import { type RepositorySearchStatus } from "~/v3/github/repositorySearch";
import { useRepositorySearch } from "~/v3/github/useRepositorySearch";

// ============================================================================
// Types
// ============================================================================

export type GitHubRepository = {
  id: string;
  name: string;
  fullName: string;
  private: boolean;
  htmlUrl: string;
};

export type GitHubAppInstallation = {
  id: string;
  appInstallationId: bigint;
  targetType: string;
  accountHandle: string;
  repositories: GitHubRepository[];
};

export type ConnectedGitHubRepo = {
  branchTracking: BranchTrackingConfig | undefined;
  previewDeploymentsEnabled: boolean;
  supersedeProductionBuilds: boolean;
  supersedeStagingBuilds: boolean;
  supersedePreviewBuilds: boolean;
  buildFilters: BuildFilters | undefined;
  createdAt: Date;
  repository: GitHubRepository;
};

// ============================================================================
// Schemas
// ============================================================================

export const ConnectGitHubRepoFormSchema = z.object({
  action: z.literal("connect-repo"),
  installationId: z.string(),
  repositoryId: z.string(),
  redirectUrl: z.string().optional(),
});

export const DisconnectGitHubRepoFormSchema = z.object({
  action: z.literal("disconnect-repo"),
  redirectUrl: z.string().optional(),
});

export const UpdateGitSettingsFormSchema = z.object({
  action: z.literal("update-git-settings"),
  productionBranch: z.string().trim().optional(),
  stagingBranch: z.string().trim().optional(),
  previewDeploymentsEnabled: z
    .string()
    .optional()
    .transform((val) => val === "on"),
  redirectUrl: z.string().optional(),
});

const optionalOnOff = z
  .enum(["on", "off"])
  .optional()
  .transform((val) => (val === undefined ? undefined : val === "on"));

function gitSettingsWithBuildFiltersSchema(limits: IgnorePatternLimits) {
  return UpdateGitSettingsFormSchema.extend({
    ignoreBranches: ignorePatternsSchema("branches", limits),
    ignorePaths: ignorePatternsSchema("paths", limits),
    supersedeProductionBuilds: optionalOnOff,
    supersedeStagingBuilds: optionalOnOff,
    supersedePreviewBuilds: optionalOnOff,
  });
}

function gitHubActionSchema(limits: IgnorePatternLimits) {
  return z.discriminatedUnion("action", [
    ConnectGitHubRepoFormSchema,
    DisconnectGitHubRepoFormSchema,
    gitSettingsWithBuildFiltersSchema(limits),
  ]);
}

// ============================================================================
// Loader
// ============================================================================

export async function loader({ request, params }: LoaderFunctionArgs) {
  const userId = await requireUserId(request);
  const { organizationSlug, projectParam, envParam } = EnvironmentParamSchema.parse(params);

  const project = await findProjectBySlug(organizationSlug, projectParam, userId);
  if (!project) {
    throw new Response("Not Found", { status: 404 });
  }

  const environment = await findEnvironmentBySlug(project.id, envParam, userId);
  if (!environment) {
    throw new Response("Not Found", { status: 404 });
  }

  if (
    new URL(request.url).searchParams.get("onboarding") === "1" &&
    !(await deploymentOnboardingEnabled(project.organizationId))
  ) {
    throw new Response("Not available", { status: 403 });
  }

  const presenter = new GitHubSettingsPresenter();
  const resultOrFail = await presenter.call({
    projectId: project.id,
    organizationId: project.organizationId,
    githubAvailable: (await resolveIntegrationAccess(project.organizationId, project.id)).github,
  });

  if (resultOrFail.isErr()) {
    if (new URL(request.url).searchParams.get("onboarding") === "1") {
      return typedjson({ loadError: true as const, enabled: false as const });
    }
    throw new Response("Failed to load GitHub settings", { status: 500 });
  }

  // Display flag for the connect/disconnect/configure controls — the action
  // enforces write:github independently. Permissive in OSS.
  const sessionAuth = await rbac.authenticateSession(request, {
    userId,
    organizationId: project.organizationId,
  });
  const canManageGithub = sessionAuth.ok
    ? sessionAuth.ability.can("write", { type: "github" })
    : true;

  return typedjson({ ...resultOrFail.value, canManageGithub });
}

// ============================================================================
// Action
// ============================================================================

function redirectWithMessage(
  request: Request,
  redirectUrl: string | undefined,
  message: string,
  type: "success" | "error"
) {
  if (type === "success") {
    return redirectUrl
      ? redirectWithSuccessMessage(redirectUrl, request, message)
      : redirectBackWithSuccessMessage(request, message);
  }
  return redirectUrl
    ? redirectWithErrorMessage(redirectUrl, request, message)
    : redirectBackWithErrorMessage(request, message);
}

export const action = dashboardAction(
  {
    params: EnvironmentParamSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
    authorization: { action: "write", resource: { type: "github" } },
  },
  async ({ request, params, user }) => {
    const userId = user.id;
    const { organizationSlug, projectParam, envParam } = params;

    const project = await findProjectBySlug(organizationSlug, projectParam, userId);
    if (!project) {
      throw new Response("Not Found", { status: 404 });
    }

    const environment = await findEnvironmentBySlug(project.id, envParam, userId);
    if (!environment) {
      throw new Response("Not Found", { status: 404 });
    }

    const formData = await request.formData();
    const submission = parseWithZod(formData, {
      schema: gitHubActionSchema(ignorePatternLimits()),
    });

    const autosave =
      new URL(request.url).searchParams.get("autosave") === "1" &&
      formData.get("action") === "update-git-settings";
    if (autosave && !(await deploymentOnboardingEnabled(project.organizationId))) {
      return json(
        { ok: false, error: "GitHub onboarding is not available for this organization." },
        { status: 403 }
      );
    }
    if (submission.status !== "success") {
      if (autosave)
        return json(
          { ok: false, error: "Check your branch settings and try again." },
          { status: 400 }
        );
      return json(submission.reply());
    }

    const projectSettingsService = new ProjectSettingsService();
    const membershipResultOrFail = await projectSettingsService.verifyProjectMembership(
      organizationSlug,
      projectParam,
      userId
    );

    if (membershipResultOrFail.isErr()) {
      return json({ errors: { body: membershipResultOrFail.error.type } }, { status: 404 });
    }

    const { projectId, organizationId } = membershipResultOrFail.value;
    const { action: actionType } = submission.value;
    const redirectUrl =
      sanitizeGitHubSettingsRedirect(submission.value.redirectUrl, env.APP_ORIGIN) ??
      v3ProjectSettingsIntegrationsPath({ slug: organizationSlug }, project, environment);

    // Handle connect-repo action
    if (actionType === "connect-repo") {
      const { repositoryId, installationId } = submission.value;

      if (!(await canConnectIntegration(organizationId, "github"))) {
        return redirectWithMessage(
          request,
          redirectUrl,
          "Failed to connect GitHub repository",
          "error"
        );
      }

      const resultOrFail = await projectSettingsService.connectGitHubRepo(
        projectId,
        organizationId,
        repositoryId,
        installationId
      );

      if (resultOrFail.isOk()) {
        // Trigger initial deployment for marketplace flows now that GitHub is connected.
        // We check the persisted onboardingOrigin on the Vercel integration rather than
        // the redirectUrl, because the redirect URL loses the marketplace context when
        // the user installs the GitHub App for the first time (full-page redirect cycle).
        try {
          const vercelService = new VercelIntegrationService();
          const vercelIntegration = await vercelService.getVercelProjectIntegration(projectId);
          if (
            vercelIntegration?.parsedIntegrationData.onboardingCompleted &&
            vercelIntegration.parsedIntegrationData.onboardingOrigin === "marketplace"
          ) {
            logger.info("Marketplace flow detected, triggering initial deployment", { projectId });

            const options = await marketplaceInitialDeploymentOptions(projectId, organizationId);
            await triggerInitialDeployment(projectId, options);
          }
        } catch (error) {
          logger.error("Failed to check Vercel integration or trigger initial deployment", {
            projectId,
            error,
          });
        }

        return redirectWithMessage(
          request,
          redirectUrl,
          "GitHub repository connected successfully",
          "success"
        );
      }

      const errorType = resultOrFail.error.type;

      if (errorType === "gh_repository_not_found") {
        return redirectWithMessage(request, redirectUrl, "GitHub repository not found", "error");
      }

      if (errorType === "project_already_has_connected_repository") {
        return redirectWithMessage(
          request,
          redirectUrl,
          "Project already has a connected repository",
          "error"
        );
      }

      logger.error("Failed to connect GitHub repository", { error: resultOrFail.error });
      return redirectWithMessage(
        request,
        redirectUrl,
        "Failed to connect GitHub repository",
        "error"
      );
    }

    // Handle disconnect-repo action
    if (actionType === "disconnect-repo") {
      const resultOrFail = await projectSettingsService.disconnectGitHubRepo(projectId);

      if (resultOrFail.isOk()) {
        return redirectWithMessage(
          request,
          redirectUrl,
          "GitHub repository disconnected successfully",
          "success"
        );
      }

      logger.error("Failed to disconnect GitHub repository", { error: resultOrFail.error });
      return redirectWithMessage(
        request,
        redirectUrl,
        "Failed to disconnect GitHub repository",
        "error"
      );
    }

    // Handle update-git-settings action
    if (actionType === "update-git-settings") {
      const {
        productionBranch,
        stagingBranch,
        previewDeploymentsEnabled,
        ignoreBranches,
        ignorePaths,
        supersedeProductionBuilds,
        supersedeStagingBuilds,
        supersedePreviewBuilds,
      } = submission.value;
      // Empty and omitted both parse to []; only forms that send a field may clear it.
      const buildFilters = {
        ...(formData.has("ignoreBranches") && { ignoreBranches }),
        ...(formData.has("ignorePaths") && { ignorePaths }),
      };

      const resultOrFail = await projectSettingsService.updateGitSettings(
        projectId,
        productionBranch,
        stagingBranch,
        previewDeploymentsEnabled,
        {
          buildFilters: Object.keys(buildFilters).length > 0 ? buildFilters : undefined,
          supersedeProductionBuilds,
          supersedeStagingBuilds,
          supersedePreviewBuilds,
        }
      );

      if (resultOrFail.isOk()) {
        if (autosave) return json({ ok: true });
        return redirectWithMessage(
          request,
          redirectUrl,
          "Git settings updated successfully",
          "success"
        );
      }

      const errorType = resultOrFail.error.type;

      const errorMessages: Record<string, string> = {
        github_app_not_enabled: "GitHub app is not enabled",
        connected_gh_repository_not_found: "Connected GitHub repository not found",
        production_tracking_branch_not_found: "Production tracking branch not found",
        staging_tracking_branch_not_found: "Staging tracking branch not found",
      };

      const message = errorMessages[errorType];
      if (autosave)
        return json(
          { ok: false, error: message ?? "Failed to update Git settings" },
          { status: 400 }
        );
      if (message) {
        return redirectWithMessage(request, redirectUrl, message, "error");
      }

      logger.error("Failed to update Git settings", { error: resultOrFail.error });
      return redirectWithMessage(request, redirectUrl, "Failed to update Git settings", "error");
    }

    // Exhaustive check - this should never be reached
    submission.value satisfies never;
    return redirectBackWithErrorMessage(request, "Failed to process request");
  }
);

// ============================================================================
// Helper: Build resource URL for fetching GitHub data
// ============================================================================

export function gitHubResourcePath(
  organizationSlug: string,
  projectSlug: string,
  environmentSlug: string
) {
  return `/resources/orgs/${organizationSlug}/projects/${projectSlug}/env/${environmentSlug}/github`;
}

function gitHubRepositorySearchPath(
  organizationSlug: string,
  projectSlug: string,
  environmentSlug: string
) {
  return `${gitHubResourcePath(organizationSlug, projectSlug, environmentSlug)}-repositories`;
}

const REPOSITORY_SEARCH_EMPTY_TEXT: Record<RepositorySearchStatus, string> = {
  idle: "No matching repositories",
  searching: "Searching…",
  failed: "Couldn't search repositories",
};

// ============================================================================
// Components
// ============================================================================

export function ConnectGitHubRepoModal({
  gitHubAppInstallations,
  organizationSlug,
  projectSlug,
  environmentSlug,
  redirectUrl,
  preventDismiss,
  canManageGithub = true,
  buttonVariant = "secondary/medium",
}: {
  gitHubAppInstallations: GitHubAppInstallation[];
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  redirectUrl?: string;
  /** When true, prevents closing the modal via Escape key or clicking outside */
  preventDismiss?: boolean;
  canManageGithub?: boolean;
  buttonVariant?: "secondary/small" | "secondary/medium";
}) {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const lastSubmission = useActionData() as any;
  const navigate = useNavigate();

  const [selectedInstallation, setSelectedInstallation] = useState<
    GitHubAppInstallation | undefined
  >(gitHubAppInstallations.at(0));

  const [selectedRepository, setSelectedRepository] = useState<GitHubRepository | undefined>(
    undefined
  );
  const [repositorySearch, setRepositorySearch] = useState("");
  const { repositories, status: repositorySearchStatus } = useRepositorySearch({
    installation: selectedInstallation,
    search: repositorySearch,
    searchPath: gitHubRepositorySearchPath(organizationSlug, projectSlug, environmentSlug),
  });

  const navigation = useNavigation();
  const isConnectRepositoryLoading =
    navigation.formData?.get("action") === "connect-repo" &&
    (navigation.state === "submitting" || navigation.state === "loading");

  const [form, { installationId, repositoryId }] = useForm({
    id: "connect-repo",
    lastResult: lastSubmission,
    shouldRevalidate: "onSubmit",
    onValidate({ formData }) {
      return parseWithZod(formData, {
        schema: ConnectGitHubRepoFormSchema,
      });
    },
  });

  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    const params = new URLSearchParams(searchParams);

    if (params.get("openGithubRepoModal") === "1") {
      // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
      setIsModalOpen(true);
      params.delete("openGithubRepoModal");
      setSearchParams(params);
    }
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    if (lastSubmission && "success" in lastSubmission && lastSubmission.success === true) {
      // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
      setIsModalOpen(false);
    }
  }, [lastSubmission]);

  const actionUrl = gitHubResourcePath(organizationSlug, projectSlug, environmentSlug);

  return (
    <Dialog
      open={isModalOpen}
      onOpenChange={(open) => {
        // When preventDismiss is true, only allow opening, not closing
        if (preventDismiss && !open) {
          return;
        }
        setIsModalOpen(open);
      }}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          variant={buttonVariant}
          LeadingIcon={OctoKitty}
          disabled={!canManageGithub}
          tooltip={
            canManageGithub
              ? undefined
              : "You don't have permission to manage the GitHub integration"
          }
        >
          Connect GitHub repo
        </Button>
      </DialogTrigger>
      <DialogContent
        showCloseButton={!preventDismiss}
        onInteractOutside={(e) => {
          if (preventDismiss) {
            e.preventDefault();
          }
        }}
        onEscapeKeyDown={(e) => {
          if (preventDismiss) {
            e.preventDefault();
          }
        }}
      >
        <DialogHeader>Connect GitHub repository</DialogHeader>
        <div className="mt-2 flex flex-col gap-4">
          <Form method="post" action={actionUrl} {...getFormProps(form)} className="w-full">
            {redirectUrl && <input type="hidden" name="redirectUrl" value={redirectUrl} />}
            <Paragraph className="mb-3">
              Choose a GitHub repository to connect to your project.
            </Paragraph>
            <Fieldset className="max-w-full gap-y-3">
              <InputGroup className="max-w-full">
                <Label htmlFor={installationId.id}>Account</Label>
                <Select
                  name={installationId.name}
                  id={installationId.id}
                  value={selectedInstallation?.id}
                  defaultValue={gitHubAppInstallations.at(0)?.id}
                  setValue={(value) => {
                    if (Array.isArray(value)) return;
                    const installation = gitHubAppInstallations.find((i) => i.id === value);
                    setSelectedInstallation(installation);
                    setSelectedRepository(undefined);
                  }}
                  items={gitHubAppInstallations}
                  variant="secondary/medium"
                  placeholder="Select account"
                  dropdownIcon
                  text={selectedInstallation ? selectedInstallation.accountHandle : undefined}
                >
                  {[
                    ...gitHubAppInstallations.map((installation) => (
                      <SelectItem
                        key={installation.id}
                        value={installation.id}
                        icon={<OctoKitty className="size-3 text-text-dimmed" />}
                      >
                        {installation.accountHandle}
                      </SelectItem>
                    )),
                    <SelectItem
                      onClick={(e) => {
                        e.preventDefault();
                        navigate(
                          githubAppInstallPath(
                            organizationSlug,
                            `${v3ProjectSettingsIntegrationsPath(
                              { slug: organizationSlug },
                              { slug: projectSlug },
                              { slug: environmentSlug }
                            )}?openGithubRepoModal=1`
                          )
                        );
                      }}
                      key="new-account"
                      icon={<PlusIcon className="size-3 text-text-dimmed" />}
                    >
                      Add account
                    </SelectItem>,
                  ]}
                </Select>
                <FormError id={installationId.errorId}>{installationId.errors}</FormError>
              </InputGroup>
              <InputGroup className="max-w-full">
                <Label htmlFor={repositoryId.id}>Repository</Label>
                <Select
                  name={repositoryId.name}
                  id={repositoryId.id}
                  value={selectedRepository ? selectedRepository.id : undefined}
                  setValue={(value) => {
                    if (Array.isArray(value)) return;
                    const repository = repositories.find((r) => r.id === value);
                    setSelectedRepository(repository);
                  }}
                  variant="secondary/medium"
                  placeholder="Select repository"
                  heading="Filter repositories"
                  dropdownIcon
                  items={repositories}
                  // Narrows the first page at once while the server searches the rest.
                  filter={{ keys: ["name"] }}
                  onSearchChange={setRepositorySearch}
                  empty={
                    <SelectItem disabled>
                      {REPOSITORY_SEARCH_EMPTY_TEXT[repositorySearchStatus]}
                    </SelectItem>
                  }
                  disabled={!selectedInstallation || selectedInstallation.repositories.length === 0}
                  text={selectedRepository ? selectedRepository.name : null}
                >
                  {(matches) => (
                    <>
                      {matches.map((repo) => (
                        <SelectItem key={repo.id} value={repo.id}>
                          <div className="flex items-center gap-1">
                            {repo.name}
                            {repo.private && <LockClosedIcon className="size-3 text-text-dimmed" />}
                          </div>
                        </SelectItem>
                      ))}
                      {/* The matches above come from the first page only, so say the list may be partial. */}
                      {repositorySearchStatus === "failed" && (
                        <SelectItem disabled>{REPOSITORY_SEARCH_EMPTY_TEXT.failed}</SelectItem>
                      )}
                    </>
                  )}
                </Select>
                <Hint className={cn("invisible", selectedInstallation && "visible")}>
                  Configure repository access in{" "}
                  <TextLink
                    target="_blank"
                    rel="noreferrer noopener"
                    to={`https://github.com/settings/installations/${selectedInstallation?.appInstallationId}`}
                  >
                    GitHub
                  </TextLink>
                  .
                </Hint>
                <FormError id={repositoryId.errorId}>{repositoryId.errors}</FormError>
              </InputGroup>
              <FormError>{form.errors}</FormError>
              <FormButtons
                confirmButton={
                  <Button
                    type="submit"
                    name="action"
                    value="connect-repo"
                    variant="primary/medium"
                    LeadingIcon={isConnectRepositoryLoading ? SpinnerWhite : undefined}
                    disabled={isConnectRepositoryLoading}
                  >
                    Connect repository
                  </Button>
                }
                cancelButton={
                  preventDismiss ? undefined : (
                    <DialogClose asChild>
                      <Button variant="secondary/medium">Cancel</Button>
                    </DialogClose>
                  )
                }
              />
            </Fieldset>
          </Form>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function GitHubConnectionPrompt({
  gitHubAppInstallations,
  organizationSlug,
  projectSlug,
  environmentSlug,
  redirectUrl,
  canManageGithub = true,
}: {
  gitHubAppInstallations: GitHubAppInstallation[];
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  redirectUrl?: string;
  canManageGithub?: boolean;
}) {
  const githubInstallationRedirect =
    redirectUrl ||
    v3ProjectSettingsIntegrationsPath(
      { slug: organizationSlug },
      { slug: projectSlug },
      { slug: environmentSlug }
    );
  return (
    <Fieldset>
      <InputGroup fullWidth>
        {gitHubAppInstallations.length === 0 && (
          <PermissionLink
            hasPermission={canManageGithub}
            noPermissionTooltip="You don't have permission to manage the GitHub integration"
            to={githubAppInstallPath(
              organizationSlug,
              `${githubInstallationRedirect}?openGithubRepoModal=1`
            )}
            variant={"secondary/medium"}
            LeadingIcon={OctoKitty}
          >
            Install GitHub app
          </PermissionLink>
        )}
        {gitHubAppInstallations.length !== 0 && (
          <div className="flex items-center gap-3">
            <ConnectGitHubRepoModal
              gitHubAppInstallations={gitHubAppInstallations}
              organizationSlug={organizationSlug}
              projectSlug={projectSlug}
              environmentSlug={environmentSlug}
              redirectUrl={redirectUrl}
              canManageGithub={canManageGithub}
            />
            <span className="flex items-center gap-1 text-xs text-text-dimmed">
              <CheckCircleIcon className="size-4 text-success" /> GitHub app is installed
            </span>
          </div>
        )}
      </InputGroup>
    </Fieldset>
  );
}

function GitHubAppInstalledRow() {
  return (
    <SettingsRow
      title="GitHub app"
      action={
        <span className="flex items-center gap-1.5 text-sm text-text-dimmed">
          Installed
          <CheckCircleIcon className="size-4 text-success" />
        </span>
      }
    />
  );
}

function GitHubSettingsRows({
  gitHubAppInstallations,
  organizationSlug,
  projectSlug,
  environmentSlug,
  redirectUrl,
  canManageGithub = true,
}: {
  gitHubAppInstallations: GitHubAppInstallation[];
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  redirectUrl?: string;
  canManageGithub?: boolean;
}) {
  const appInstalled = gitHubAppInstallations.length > 0;
  const githubInstallationRedirect =
    redirectUrl ||
    v3ProjectSettingsIntegrationsPath(
      { slug: organizationSlug },
      { slug: projectSlug },
      { slug: environmentSlug }
    );

  return (
    <>
      {appInstalled ? (
        <GitHubAppInstalledRow />
      ) : (
        <SettingsRow
          title="GitHub app"
          description="Give Trigger.dev access to the repo you want to deploy from."
          action={
            <PermissionLink
              hasPermission={canManageGithub}
              noPermissionTooltip="You don't have permission to manage the GitHub integration"
              to={githubAppInstallPath(
                organizationSlug,
                `${githubInstallationRedirect}?openGithubRepoModal=1`
              )}
              variant="secondary/small"
              LeadingIcon={OctoKitty}
            >
              Install GitHub app
            </PermissionLink>
          }
        />
      )}

      {appInstalled && (
        <SettingsRow
          title="GitHub repo"
          description="Connect a GitHub repo to automatically deploy changes."
          action={
            <ConnectGitHubRepoModal
              gitHubAppInstallations={gitHubAppInstallations}
              organizationSlug={organizationSlug}
              projectSlug={projectSlug}
              environmentSlug={environmentSlug}
              redirectUrl={redirectUrl}
              canManageGithub={canManageGithub}
              buttonVariant="secondary/small"
            />
          }
        />
      )}
    </>
  );
}

export function ConnectedGitHubRepoForm({
  connectedGitHubRepo,
  previewEnvironmentEnabled,
  stagingEnvironmentEnabled,
  organizationSlug,
  projectSlug,
  environmentSlug,
  billingPath,
  redirectUrl,
  canManageGithub = true,
  vercelIntegrationConnected = false,
  ignorePatternLimits,
}: {
  connectedGitHubRepo: ConnectedGitHubRepo;
  previewEnvironmentEnabled?: boolean;
  stagingEnvironmentEnabled?: boolean;
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  billingPath: string;
  redirectUrl?: string;
  canManageGithub?: boolean;
  vercelIntegrationConnected?: boolean;
  ignorePatternLimits: IgnorePatternLimits;
}) {
  const lastSubmission = useActionData() as any;
  const navigation = useNavigation();

  const savedIgnoreBranches = connectedGitHubRepo.buildFilters?.ignoreBranches.join("\n") ?? "";
  const savedIgnorePaths = connectedGitHubRepo.buildFilters?.ignorePaths.join("\n") ?? "";
  const [hasGitSettingsChanges, setHasGitSettingsChanges] = useState(false);
  const [gitSettingsValues, setGitSettingsValues] = useState({
    productionBranch: connectedGitHubRepo.branchTracking?.prod?.branch || "",
    stagingBranch: connectedGitHubRepo.branchTracking?.staging?.branch || "",
    previewDeploymentsEnabled: connectedGitHubRepo.previewDeploymentsEnabled,
    supersedeProductionBuilds: connectedGitHubRepo.supersedeProductionBuilds,
    supersedeStagingBuilds: connectedGitHubRepo.supersedeStagingBuilds,
    supersedePreviewBuilds: connectedGitHubRepo.supersedePreviewBuilds,
    ignoreBranches: savedIgnoreBranches,
    ignorePaths: savedIgnorePaths,
  });
  const [ignoreBranchesValid, setIgnoreBranchesValid] = useState(
    () =>
      ignorePatternsSchema("branches", ignorePatternLimits).safeParse(savedIgnoreBranches).success
  );
  const [ignorePathsValid, setIgnorePathsValid] = useState(
    () => ignorePatternsSchema("paths", ignorePatternLimits).safeParse(savedIgnorePaths).success
  );
  const onIgnoreBranchesChange = useCallback((patterns: string[], valid: boolean) => {
    setGitSettingsValues((prev) => ({ ...prev, ignoreBranches: patterns.join("\n") }));
    setIgnoreBranchesValid(valid);
  }, []);
  const onIgnorePathsChange = useCallback((patterns: string[], valid: boolean) => {
    setGitSettingsValues((prev) => ({ ...prev, ignorePaths: patterns.join("\n") }));
    setIgnorePathsValid(valid);
  }, []);

  useEffect(() => {
    const hasChanges =
      gitSettingsValues.productionBranch !==
        (connectedGitHubRepo.branchTracking?.prod?.branch || "") ||
      gitSettingsValues.stagingBranch !==
        (connectedGitHubRepo.branchTracking?.staging?.branch || "") ||
      gitSettingsValues.previewDeploymentsEnabled !==
        connectedGitHubRepo.previewDeploymentsEnabled ||
      gitSettingsValues.supersedeProductionBuilds !==
        connectedGitHubRepo.supersedeProductionBuilds ||
      gitSettingsValues.supersedeStagingBuilds !== connectedGitHubRepo.supersedeStagingBuilds ||
      gitSettingsValues.supersedePreviewBuilds !== connectedGitHubRepo.supersedePreviewBuilds ||
      gitSettingsValues.ignoreBranches !== savedIgnoreBranches ||
      gitSettingsValues.ignorePaths !== savedIgnorePaths;
    // oxlint-disable-next-line react/set-state-in-effect -- This effect intentionally synchronizes route state after an external or lifecycle change.
    setHasGitSettingsChanges(hasChanges);
  }, [gitSettingsValues, connectedGitHubRepo, savedIgnoreBranches, savedIgnorePaths]);

  const [gitSettingsForm, fields] = useForm({
    id: "update-git-settings",
    lastResult: lastSubmission,
    shouldRevalidate: "onSubmit",
    onValidate({ formData }) {
      return parseWithZod(formData, {
        schema: gitSettingsWithBuildFiltersSchema(ignorePatternLimits),
      });
    },
  });

  const isGitSettingsLoading =
    navigation.formData?.get("action") === "update-git-settings" &&
    (navigation.state === "submitting" || navigation.state === "loading");

  const actionUrl = gitHubResourcePath(organizationSlug, projectSlug, environmentSlug);

  return (
    <>
      <SettingsRow
        title="GitHub repo"
        action={
          <span className="flex items-center gap-1.5 text-sm text-text-dimmed">
            Connected
            <CheckCircleIcon className="size-4 text-success" />
          </span>
        }
      />

      <SettingsRow
        description={
          <>
            <span className="mr-2 inline-block size-1.5 rounded-full bg-success align-[0.15em]" />
            {connectedGitHubRepo.repository.private ? "Private" : "Public"} repo
            <OctoKitty className="ml-2 mr-1.5 inline size-3.5 align-text-bottom text-text-bright" />
            <TextLink
              href={connectedGitHubRepo.repository.htmlUrl}
              target="_blank"
              rel="noreferrer noopener"
              tooltip={
                <span className="flex items-center gap-1 text-text-bright">
                  View repo
                  <ArrowUpRightIcon className="size-3.5" />
                </span>
              }
            >
              {connectedGitHubRepo.repository.fullName}
            </TextLink>{" "}
            connected on{" "}
            <DateTime
              date={connectedGitHubRepo.createdAt}
              includeTime={false}
              includeSeconds={false}
              showTimezone={false}
              showTooltip={false}
            />
            .
          </>
        }
        action={
          <Dialog>
            <DialogTrigger asChild>
              <Button
                variant="secondary/small"
                disabled={!canManageGithub}
                tooltip={
                  canManageGithub
                    ? undefined
                    : "You don't have permission to manage the GitHub integration"
                }
              >
                Disconnect
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-md">
              <DialogHeader>Disconnect GitHub repository</DialogHeader>
              <div className="flex flex-col gap-3 pt-3">
                <Paragraph className="mb-1">
                  Are you sure you want to disconnect{" "}
                  <span className="font-semibold">{connectedGitHubRepo.repository.fullName}</span>?
                  This will stop automatic deployments from GitHub.
                </Paragraph>
                <FormButtons
                  confirmButton={
                    <Form method="post" action={actionUrl}>
                      <input type="hidden" name="action" value="disconnect-repo" />
                      {redirectUrl && (
                        <input type="hidden" name="redirectUrl" value={redirectUrl} />
                      )}
                      <Button type="submit" variant="danger/medium">
                        Disconnect repository
                      </Button>
                    </Form>
                  }
                  cancelButton={
                    <DialogClose asChild>
                      <Button variant="tertiary/medium">Cancel</Button>
                    </DialogClose>
                  }
                />
              </div>
            </DialogContent>
          </Dialog>
        }
      />

      <Form method="post" action={actionUrl} {...getFormProps(gitSettingsForm)}>
        {redirectUrl && <input type="hidden" name="redirectUrl" value={redirectUrl} />}

        <SettingsBlock size="sm" bordered={false}>
          <Hint>
            Pushes to a tracking branch deploy to its environment. With Skip superseded on, older
            queued builds are dropped when a newer commit arrives.
          </Hint>
        </SettingsBlock>

        <div className="flex gap-6 border-b border-grid-dimmed pb-2">
          <Paragraph variant="extra-extra-small/caps" className="flex-1">
            Environment
          </Paragraph>
          <Paragraph variant="extra-extra-small/caps" className="w-64 shrink-0">
            Tracking branch
          </Paragraph>
          <Paragraph variant="extra-extra-small/caps" className="w-28 shrink-0 text-right">
            Skip superseded
          </Paragraph>
        </div>

        <SettingsRow
          action={
            <div className="flex items-center gap-6">
              <div className="w-64 shrink-0">
                <Input
                  {...getInputProps(fields.productionBranch, { type: "text" })}
                  defaultValue={connectedGitHubRepo.branchTracking?.prod?.branch}
                  placeholder="none"
                  variant="medium"
                  className="font-mono"
                  icon={GitBranchIcon}
                  onChange={(e) => {
                    setGitSettingsValues((prev) => ({
                      ...prev,
                      productionBranch: e.target.value,
                    }));
                  }}
                />
              </div>
              <SupersedeSwitch
                name="supersedeProductionBuilds"
                label="Skip superseded production builds"
                checked={gitSettingsValues.supersedeProductionBuilds}
                disabled={!canManageGithub}
                onCheckedChange={(checked) => {
                  setGitSettingsValues((prev) => ({ ...prev, supersedeProductionBuilds: checked }));
                }}
              />
            </div>
          }
        >
          <EnvironmentRowLabel type="PRODUCTION" />
        </SettingsRow>

        <SettingsRow
          action={
            <div className="flex items-center gap-6">
              <div className="w-64 shrink-0">
                {stagingEnvironmentEnabled ? (
                  <Input
                    {...getInputProps(fields.stagingBranch, { type: "text" })}
                    defaultValue={connectedGitHubRepo.branchTracking?.staging?.branch}
                    placeholder="none"
                    variant="medium"
                    className="font-mono"
                    icon={GitBranchIcon}
                    onChange={(e) => {
                      setGitSettingsValues((prev) => ({
                        ...prev,
                        stagingBranch: e.target.value,
                      }));
                    }}
                  />
                ) : (
                  <LinkButton
                    to={billingPath}
                    variant="secondary/small"
                    LeadingIcon={ArrowUpCircleIcon}
                    leadingIconClassName="text-indigo-500"
                  >
                    Upgrade
                  </LinkButton>
                )}
              </div>
              <SupersedeSwitch
                name="supersedeStagingBuilds"
                label="Skip superseded staging builds"
                checked={gitSettingsValues.supersedeStagingBuilds}
                disabled={!canManageGithub || !stagingEnvironmentEnabled}
                onCheckedChange={(checked) => {
                  setGitSettingsValues((prev) => ({ ...prev, supersedeStagingBuilds: checked }));
                }}
              />
            </div>
          }
        >
          <EnvironmentRowLabel
            type="STAGING"
            description={
              stagingEnvironmentEnabled
                ? undefined
                : "Upgrade your plan to enable a Staging environment"
            }
          />
        </SettingsRow>

        <SettingsRow
          action={
            <div className="flex items-center gap-6">
              <div className="w-64 shrink-0">
                {previewEnvironmentEnabled ? (
                  <Switch
                    name="previewDeploymentsEnabled"
                    defaultChecked={connectedGitHubRepo.previewDeploymentsEnabled}
                    variant="medium"
                    label="Deploy pull requests"
                    labelPosition="right"
                    onCheckedChange={(checked) => {
                      setGitSettingsValues((prev) => ({
                        ...prev,
                        previewDeploymentsEnabled: checked,
                      }));
                    }}
                  />
                ) : (
                  <>
                    {connectedGitHubRepo.previewDeploymentsEnabled && (
                      <input type="hidden" name="previewDeploymentsEnabled" value="on" />
                    )}
                    <LinkButton
                      to={billingPath}
                      variant="secondary/small"
                      LeadingIcon={ArrowUpCircleIcon}
                      leadingIconClassName="text-indigo-500"
                    >
                      Upgrade
                    </LinkButton>
                  </>
                )}
              </div>
              <SupersedeSwitch
                name="supersedePreviewBuilds"
                label="Skip superseded preview builds"
                checked={gitSettingsValues.supersedePreviewBuilds}
                disabled={
                  !canManageGithub ||
                  !previewEnvironmentEnabled ||
                  !gitSettingsValues.previewDeploymentsEnabled
                }
                onCheckedChange={(checked) => {
                  setGitSettingsValues((prev) => ({ ...prev, supersedePreviewBuilds: checked }));
                }}
              />
            </div>
          }
        >
          <EnvironmentRowLabel
            type="PREVIEW"
            description={
              previewEnvironmentEnabled ? undefined : "Upgrade your plan to enable preview branches"
            }
          />
        </SettingsRow>

        <SettingsBlock className="flex flex-col gap-3">
          <div className={SETTINGS_ROW_TITLE_GAP}>
            <SettingsRowTitle>Ignored branches</SettingsRowTitle>
            <SettingsRowDescription>
              One glob per line. Pull requests from matching branches don't get preview deployments.
            </SettingsRowDescription>
            {vercelIntegrationConnected && (
              <SettingsRowDescription className="text-warning">
                Ignore the same branches in Vercel. A Vercel preview of a branch ignored here has no
                task deployment to run against.
              </SettingsRowDescription>
            )}
          </div>
          <IgnoredPatternsEditor
            kind="branches"
            name={fields.ignoreBranches.name}
            defaultPatterns={connectedGitHubRepo.buildFilters?.ignoreBranches ?? []}
            limits={ignorePatternLimits}
            onChange={onIgnoreBranchesChange}
          />
        </SettingsBlock>

        <SettingsBlock className="flex flex-col gap-3">
          <div className={SETTINGS_ROW_TITLE_GAP}>
            <SettingsRowTitle>Ignored paths</SettingsRowTitle>
            <SettingsRowDescription>
              One glob per line, relative to the repo root. A push that only changes matching files
              doesn't deploy.
            </SettingsRowDescription>
            {vercelIntegrationConnected && (
              <SettingsRowDescription className="text-warning">
                Ignored paths don't apply while the Vercel integration is connected, because Vercel
                deployments wait on each build.
              </SettingsRowDescription>
            )}
          </div>
          <IgnoredPatternsEditor
            kind="paths"
            name={fields.ignorePaths.name}
            defaultPatterns={connectedGitHubRepo.buildFilters?.ignorePaths ?? []}
            limits={ignorePatternLimits}
            onChange={onIgnorePathsChange}
          />
        </SettingsBlock>

        <FormError>{fields.productionBranch?.errors}</FormError>
        <FormError>{fields.stagingBranch?.errors}</FormError>
        <FormError>{fields.previewDeploymentsEnabled?.errors}</FormError>
        <FormError>{fields.ignoreBranches?.errors}</FormError>
        <FormError>{fields.ignorePaths?.errors}</FormError>
        <FormError>{gitSettingsForm.errors}</FormError>

        <SettingsActions>
          <Button
            type="submit"
            name="action"
            value="update-git-settings"
            variant="secondary/small"
            disabled={
              isGitSettingsLoading ||
              !hasGitSettingsChanges ||
              !ignoreBranchesValid ||
              !ignorePathsValid ||
              !canManageGithub
            }
            tooltip={
              canManageGithub
                ? undefined
                : "You don't have permission to manage the GitHub integration"
            }
            LeadingIcon={isGitSettingsLoading ? Spinner : undefined}
          >
            Save
          </Button>
        </SettingsActions>
      </Form>
    </>
  );
}

function EnvironmentRowLabel({
  type,
  description,
}: {
  type: "PRODUCTION" | "STAGING" | "PREVIEW";
  description?: React.ReactNode;
}) {
  return (
    <div className="flex-1 space-y-1">
      <div className="flex items-center gap-1.5">
        <EnvironmentIcon environment={{ type }} className="size-4" />
        <span className={cn("text-sm", environmentTextClassName({ type }))}>
          {environmentFullTitle({ type })}
        </span>
      </div>
      {description ? <SettingsRowDescription>{description}</SettingsRowDescription> : null}
    </div>
  );
}

function SupersedeSwitch({
  name,
  label,
  checked,
  disabled,
  onCheckedChange,
}: {
  name: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex w-28 shrink-0 justify-end">
      {!disabled && <input type="hidden" name={name} value={checked ? "on" : "off"} />}
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        variant="medium"
        onCheckedChange={onCheckedChange}
      />
    </div>
  );
}

// ============================================================================
// Main GitHub Settings Panel Component
// ============================================================================

export function OnboardingConnectedGitHubRepoForm({
  connectedGitHubRepo,
  previewEnvironmentEnabled,
  stagingEnvironmentEnabled,
  organizationSlug,
  projectSlug,
  environmentSlug,
  billingPath,
  redirectUrl,
  canManageGithub = true,
  showRepositoryDetails = true,
  onSettingsDirty,
  onSettingsSaving,
  autosave = false,
}: {
  connectedGitHubRepo: ConnectedGitHubRepo;
  previewEnvironmentEnabled?: boolean;
  stagingEnvironmentEnabled?: boolean;
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  billingPath: string;
  redirectUrl?: string;
  canManageGithub?: boolean;
  showRepositoryDetails?: boolean;
  onSettingsDirty?: (dirty: boolean) => void;
  onSettingsSaving?: (saving: boolean) => void;
  autosave?: boolean;
}) {
  const revalidator = useRevalidator();
  const [saveState, setSaveState] = useState<AutosaveState>({ pending: false, saving: false });
  const autosaver = useRef<ReturnType<typeof createGitSettingsAutosave>>();
  const lastSubmission = useActionData() as any;
  const navigation = useNavigation();

  const [gitSettingsValues, setGitSettingsValues] = useState({
    productionBranch: connectedGitHubRepo.branchTracking?.prod?.branch || "",
    stagingBranch: connectedGitHubRepo.branchTracking?.staging?.branch || "",
    previewDeploymentsEnabled: connectedGitHubRepo.previewDeploymentsEnabled,
  });

  const hasGitSettingsChanges =
    gitSettingsKey(gitSettingsValues) !==
    gitSettingsKey({
      productionBranch: connectedGitHubRepo.branchTracking?.prod?.branch || "",
      stagingBranch: connectedGitHubRepo.branchTracking?.staging?.branch || "",
      previewDeploymentsEnabled: connectedGitHubRepo.previewDeploymentsEnabled,
    });

  const [gitSettingsForm, fields] = useForm({
    id: "update-git-settings",
    lastResult: lastSubmission,
    shouldRevalidate: "onSubmit",
    onValidate({ formData }) {
      return parseWithZod(formData, {
        schema: UpdateGitSettingsFormSchema,
      });
    },
  });

  const isGitSettingsLoading =
    navigation.formData?.get("action") === "update-git-settings" &&
    (navigation.state === "submitting" || navigation.state === "loading");

  useEffect(() => {
    onSettingsDirty?.(hasGitSettingsChanges || isGitSettingsLoading || saveState.pending);
  }, [onSettingsDirty, hasGitSettingsChanges, isGitSettingsLoading, saveState.pending]);
  useEffect(() => () => onSettingsDirty?.(false), [onSettingsDirty]);
  const showSaving = autosave && !saveState.error && (saveState.pending || hasGitSettingsChanges);
  useEffect(() => {
    onSettingsSaving?.(showSaving);
  }, [onSettingsSaving, showSaving]);
  useEffect(() => () => onSettingsSaving?.(false), [onSettingsSaving]);

  useEffect(() => {
    if (!autosave || !canManageGithub || !(saveState.pending || hasGitSettingsChanges)) return;
    // Full-page navigation can end JS before a queued write starts. Let the browser
    // warn about unacknowledged changes; SPA unmounts drain the controller below.
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [autosave, canManageGithub, saveState.pending, hasGitSettingsChanges]);

  const actionUrl = gitHubResourcePath(organizationSlug, projectSlug, environmentSlug);
  const latestValues = useRef(gitSettingsValues);
  const revalidate = useRef(revalidator.revalidate);
  useEffect(() => {
    latestValues.current = gitSettingsValues;
    revalidate.current = revalidator.revalidate;
  }, [gitSettingsValues, revalidator.revalidate]);
  useEffect(() => {
    if (!autosave || !canManageGithub) return;
    let mounted = true;
    const controller = createGitSettingsAutosave({
      initial: latestValues.current,
      changed: setSaveState,
      save: async (values) => {
        await saveGitSettings(actionUrl, values);
        if (mounted) revalidate.current();
      },
    });
    autosaver.current = controller;
    return () => {
      mounted = false;
      controller.dispose();
      autosaver.current = undefined;
    };
  }, [autosave, canManageGithub, actionUrl]);

  return (
    <>
      {showRepositoryDetails && (
        <>
          <SettingsRow
            title="GitHub repo"
            action={
              <span className="flex items-center gap-1.5 text-sm text-text-dimmed">
                Connected
                <CheckCircleIcon className="size-4 text-success" />
              </span>
            }
          />

          <SettingsRow
            description={
              <>
                <span className="mr-2 inline-block size-1.5 rounded-full bg-success align-[0.15em]" />
                {connectedGitHubRepo.repository.private ? "Private" : "Public"} repo
                <OctoKitty className="ml-2 mr-1.5 inline size-3.5 align-text-bottom text-text-bright" />
                <TextLink
                  href={connectedGitHubRepo.repository.htmlUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                  tooltip={
                    <span className="flex items-center gap-1 text-text-bright">
                      View repo
                      <ArrowUpRightIcon className="size-3.5" />
                    </span>
                  }
                >
                  {connectedGitHubRepo.repository.fullName}
                </TextLink>{" "}
                connected on{" "}
                <DateTime
                  date={connectedGitHubRepo.createdAt}
                  includeTime={false}
                  includeSeconds={false}
                  showTimezone={false}
                  showTooltip={false}
                />
                .
              </>
            }
            action={
              <Dialog>
                <DialogTrigger asChild>
                  <Button
                    variant="secondary/small"
                    disabled={!canManageGithub}
                    tooltip={
                      canManageGithub
                        ? undefined
                        : "You don't have permission to manage the GitHub integration"
                    }
                  >
                    Disconnect
                  </Button>
                </DialogTrigger>
                <DialogContent className="max-w-md">
                  <DialogHeader>Disconnect GitHub repository</DialogHeader>
                  <div className="flex flex-col gap-3 pt-3">
                    <Paragraph className="mb-1">
                      Are you sure you want to disconnect{" "}
                      <span className="font-semibold">
                        {connectedGitHubRepo.repository.fullName}
                      </span>
                      ? This will stop automatic deployments from GitHub.
                    </Paragraph>
                    <FormButtons
                      confirmButton={
                        <Form method="post" action={actionUrl}>
                          <input type="hidden" name="action" value="disconnect-repo" />
                          {redirectUrl && (
                            <input type="hidden" name="redirectUrl" value={redirectUrl} />
                          )}
                          <Button type="submit" variant="danger/medium">
                            Disconnect repository
                          </Button>
                        </Form>
                      }
                      cancelButton={
                        <DialogClose asChild>
                          <Button variant="tertiary/medium">Cancel</Button>
                        </DialogClose>
                      }
                    />
                  </div>
                </DialogContent>
              </Dialog>
            }
          />
        </>
      )}
      <Form
        method="post"
        action={actionUrl}
        {...getFormProps(gitSettingsForm)}
        onSubmit={
          autosave
            ? (event) => {
                event.preventDefault();
                autosaver.current?.retry();
              }
            : gitSettingsForm.onSubmit
        }
      >
        {autosave && <input type="hidden" name="action" value="update-git-settings" />}
        {redirectUrl && <input type="hidden" name="redirectUrl" value={redirectUrl} />}

        <GitHubBranchTracking
          canManageGithub={canManageGithub}
          productionInput={
            <Input
              disabled={!canManageGithub}
              aria-label="Production tracking branch"
              {...getInputProps(fields.productionBranch, { type: "text" })}
              defaultValue={connectedGitHubRepo.branchTracking?.prod?.branch}
              placeholder="none"
              variant="medium"
              className="truncate font-mono"
              containerClassName="w-64"
              icon={GitBranchIcon}
              onChange={(e) => {
                const next = { ...gitSettingsValues, productionBranch: e.target.value };
                setGitSettingsValues(next);
                if (autosave) {
                  autosaver.current?.update(next);
                }
              }}
            />
          }
          stagingInput={
            <Input
              disabled={!canManageGithub}
              aria-label="Staging tracking branch"
              {...getInputProps(fields.stagingBranch, { type: "text" })}
              defaultValue={connectedGitHubRepo.branchTracking?.staging?.branch}
              placeholder="none"
              variant="medium"
              className="truncate font-mono"
              containerClassName="w-64"
              icon={GitBranchIcon}
              onChange={(e) => {
                const next = { ...gitSettingsValues, stagingBranch: e.target.value };
                setGitSettingsValues(next);
                if (autosave) {
                  autosaver.current?.update(next);
                }
              }}
            />
          }
          previewInput={
            <Switch
              disabled={!canManageGithub}
              aria-label="Enable preview deployments"
              name="previewDeploymentsEnabled"
              defaultChecked={connectedGitHubRepo.previewDeploymentsEnabled}
              variant="medium"
              onCheckedChange={(checked) => {
                const next = { ...gitSettingsValues, previewDeploymentsEnabled: checked };
                setGitSettingsValues(next);
                if (autosave) {
                  autosaver.current?.update(next);
                }
              }}
            />
          }
          stagingEnvironmentEnabled={stagingEnvironmentEnabled}
          previewEnvironmentEnabled={previewEnvironmentEnabled}
          previewDeploymentsEnabled={connectedGitHubRepo.previewDeploymentsEnabled}
          billingPath={billingPath}
          errors={
            <>
              <FormError>{fields.productionBranch?.errors}</FormError>
              <FormError>{fields.stagingBranch?.errors}</FormError>
              <FormError>{fields.previewDeploymentsEnabled?.errors}</FormError>
              <FormError>{gitSettingsForm.errors}</FormError>
            </>
          }
          saveAction={
            autosave ? undefined : (
              <Button
                type="submit"
                name="action"
                value="update-git-settings"
                variant="secondary/small"
                disabled={isGitSettingsLoading || !hasGitSettingsChanges || !canManageGithub}
                tooltip={
                  canManageGithub
                    ? undefined
                    : "You don't have permission to manage the GitHub integration"
                }
                LeadingIcon={isGitSettingsLoading ? Spinner : undefined}
              >
                Save
              </Button>
            )
          }
        />
        {autosave && saveState.error && (
          <div
            className="flex items-center justify-between gap-6 border-b border-grid-dimmed py-3 text-xs"
            role="status"
            aria-live="polite"
          >
            <span className="text-error">{saveState.error}</span>
            {saveState.error && (
              <Button
                type="button"
                variant="secondary/small"
                onClick={() => autosaver.current?.retry()}
              >
                Retry
              </Button>
            )}
          </div>
        )}
      </Form>
    </>
  );
}

// ============================================================================
// Main GitHub Settings Panel Component
// ============================================================================

export function GitHubSettingsPanel({
  organizationSlug,
  projectSlug,
  environmentSlug,
  billingPath,
  layout = "compact",
  onSettingsDirty,
  onSettingsSaving,
}: {
  organizationSlug: string;
  projectSlug: string;
  environmentSlug: string;
  billingPath: string;
  layout?: "settings" | "compact" | "onboarding";
  onSettingsDirty?: (dirty: boolean) => void;
  onSettingsSaving?: (saving: boolean) => void;
}) {
  const fetcher = useTypedFetcher<typeof loader>();
  const { load } = fetcher;
  const location = useLocation();

  // Preserve current search params (e.g. origin=marketplace, next=...) but strip
  // openGithubRepoModal so the modal doesn't re-open in a loop after the action redirect.
  const effectiveRedirectUrl = (() => {
    const params = new URLSearchParams(location.search);
    params.delete("openGithubRepoModal");
    const search = params.toString();
    return search ? `${location.pathname}?${search}` : location.pathname;
  })();
  useEffect(() => {
    load(
      gitHubResourcePath(organizationSlug, projectSlug, environmentSlug) +
        (layout === "onboarding" ? "?onboarding=1" : "")
    );
  }, [organizationSlug, projectSlug, environmentSlug, layout, load]);

  const data = fetcher.data;
  const [connectionSlow, setConnectionSlow] = useState(false);
  useEffect(() => {
    if (layout !== "onboarding" || data || connectionSlow) return;
    const timer = setTimeout(() => setConnectionSlow(true), 15_000);
    return () => clearTimeout(timer);
  }, [layout, data, connectionSlow]);

  if (data && "loadError" in data) {
    return (
      <GitHubOnboardingConnection
        state="error"
        action={
          <Button
            variant="secondary/small"
            disabled={fetcher.state !== "idle"}
            onClick={() =>
              load(
                gitHubResourcePath(organizationSlug, projectSlug, environmentSlug) + "?onboarding=1"
              )
            }
          >
            Try again
          </Button>
        }
      />
    );
  }
  const canManageGithub = data?.canManageGithub ?? true;

  // Loading state
  if (!data) {
    if (layout === "onboarding")
      return (
        <GitHubOnboardingConnection
          state={connectionSlow ? "slow" : "loading"}
          action={
            connectionSlow && (
              <Button
                variant="secondary/small"
                onClick={() => {
                  setConnectionSlow(false);
                  load(
                    gitHubResourcePath(organizationSlug, projectSlug, environmentSlug) +
                      "?onboarding=1"
                  );
                }}
              >
                Try again
              </Button>
            )
          }
        />
      );
    if (fetcher.state !== "loading") return null;
    return (
      <div className="flex items-center gap-2 text-text-dimmed">
        <Spinner color="blue" className="size-4" />
        <span className="text-sm">Loading GitHub settings...</span>
      </div>
    );
  }

  // GitHub app not enabled
  if (!data || !data.enabled) {
    return layout === "onboarding" ? <GitHubOnboardingConnection state="unavailable" /> : null;
  }

  if (layout === "onboarding") {
    const appInstalled = (data.installations?.length ?? 0) > 0;
    const installParams = new URL(effectiveRedirectUrl, "https://unused.invalid");
    installParams.searchParams.set("openGithubRepoModal", "1");
    const installRedirect = `${installParams.pathname}${installParams.search}`;
    return (
      <>
        <GitHubOnboardingConnection
          state={data.connectedRepository ? "connected" : appInstalled ? "connect" : "install"}
          repository={data.connectedRepository?.repository}
          action={
            data.connectedRepository ? (
              <PermissionLink
                hasPermission={canManageGithub}
                noPermissionTooltip="You don't have permission to manage the GitHub integration"
                variant="secondary/small"
                to={v3ProjectSettingsIntegrationsPath(
                  { slug: organizationSlug },
                  { slug: projectSlug },
                  { slug: environmentSlug }
                )}
              >
                Manage
              </PermissionLink>
            ) : appInstalled ? (
              <ConnectGitHubRepoModal
                gitHubAppInstallations={data.installations ?? []}
                organizationSlug={organizationSlug}
                projectSlug={projectSlug}
                environmentSlug={environmentSlug}
                redirectUrl={effectiveRedirectUrl}
                canManageGithub={canManageGithub}
                buttonVariant="secondary/small"
              />
            ) : (
              <PermissionLink
                hasPermission={canManageGithub}
                noPermissionTooltip="You don't have permission to manage the GitHub integration"
                to={githubAppInstallPath(organizationSlug, installRedirect)}
                variant="secondary/small"
                LeadingIcon={OctoKitty}
              >
                Install GitHub app
              </PermissionLink>
            )
          }
        />
        {data.connectedRepository && (
          <OnboardingConnectedGitHubRepoForm
            connectedGitHubRepo={data.connectedRepository}
            previewEnvironmentEnabled={data.isPreviewEnvironmentEnabled}
            stagingEnvironmentEnabled={data.isStagingEnvironmentEnabled}
            organizationSlug={organizationSlug}
            projectSlug={projectSlug}
            environmentSlug={environmentSlug}
            billingPath={billingPath}
            redirectUrl={effectiveRedirectUrl}
            canManageGithub={canManageGithub}
            showRepositoryDetails={false}
            autosave
            onSettingsDirty={onSettingsDirty}
            onSettingsSaving={onSettingsSaving}
          />
        )}
      </>
    );
  }

  // Connected repository exists - show form
  if (data?.connectedRepository) {
    return (
      <>
        {layout === "settings" && <GitHubAppInstalledRow />}
        <ConnectedGitHubRepoForm
          // A new project or newly saved patterns start the form from the loaded values.
          key={JSON.stringify([projectSlug, data.connectedRepository.buildFilters])}
          connectedGitHubRepo={data.connectedRepository}
          previewEnvironmentEnabled={data.isPreviewEnvironmentEnabled}
          stagingEnvironmentEnabled={data.isStagingEnvironmentEnabled}
          organizationSlug={organizationSlug}
          projectSlug={projectSlug}
          environmentSlug={environmentSlug}
          billingPath={billingPath}
          redirectUrl={effectiveRedirectUrl}
          canManageGithub={data.canManageGithub}
          vercelIntegrationConnected={data.isVercelIntegrationConnected}
          ignorePatternLimits={data.ignorePatternLimits}
        />
      </>
    );
  }

  // No connected repository - show connection prompt
  if (layout === "settings") {
    return (
      <GitHubSettingsRows
        gitHubAppInstallations={data?.installations ?? []}
        organizationSlug={organizationSlug}
        projectSlug={projectSlug}
        environmentSlug={environmentSlug}
        redirectUrl={effectiveRedirectUrl}
        canManageGithub={canManageGithub}
      />
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <GitHubConnectionPrompt
        gitHubAppInstallations={data?.installations ?? []}
        organizationSlug={organizationSlug}
        projectSlug={projectSlug}
        environmentSlug={environmentSlug}
        redirectUrl={effectiveRedirectUrl}
        canManageGithub={canManageGithub}
      />
      <Hint>Connect a GitHub repo to automatically deploy changes.</Hint>
    </div>
  );
}
