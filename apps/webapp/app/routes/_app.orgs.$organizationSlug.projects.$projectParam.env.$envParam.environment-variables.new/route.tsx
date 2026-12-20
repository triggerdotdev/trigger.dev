import { getFormProps, useForm, type FieldMetadata, type FormMetadata } from "@conform-to/react";
import {
  emptyEnvironmentVariableValuesEnabled,
  EMPTY_ENV_VALUES_DISABLED,
} from "~/v3/environmentVariables/emptyValuesFlag.server";
import { listViewSearch } from "~/v3/environmentVariables/environmentFilter";
import {
  NEW_VARIABLE_ENVIRONMENT_PARAM,
  NEW_VARIABLE_FILL_KEY_PARAM,
  NEW_VARIABLE_PICK_BRANCH_PARAM,
  NEW_VARIABLE_NOT_SECRET,
  NEW_VARIABLE_SECRET_PARAM,
  keyPanelViewSearch,
  KEY_PANEL_BRANCH_PAGE_PARAM,
  KEY_PANEL_BRANCH_SEARCH_PARAM,
} from "~/v3/environmentVariables/environmentVariableKey";
import {
  attentionPagePath,
  attentionReturnPath,
  attentionViewSearch,
} from "~/v3/environmentVariables/attention";
import { parseEnvironmentVariableForm } from "~/v3/environmentVariables/forms";
import { envVarAvailabilityUiEnabled } from "~/v3/environmentVariables/availabilityFlag.server";
import {
  availabilityFormFields,
  createAvailabilityOptions,
  chooseAvailability,
  shownAvailability,
  startingAvailability,
  type AvailabilityChoice,
} from "~/v3/environmentVariables/dashboardAvailability";
import { AvailabilityField } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/AvailabilityField";
import {
  LockClosedIcon,
  LockOpenIcon,
  NoSymbolIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/20/solid";
import {
  Form,
  useActionData,
  useLocation,
  useNavigate,
  useNavigation,
  useParams,
} from "@remix-run/react";
import { json } from "@remix-run/server-runtime";
import dotenv from "dotenv";
import { useReducer, useState } from "react";
import invariant from "tiny-invariant";
import { z } from "zod";
import { EnvironmentLabel, environmentFullTitle } from "~/components/environments/EnvironmentLabel";
import { Button, LinkButton } from "~/components/primitives/Buttons";
import { CheckboxWithLabel } from "~/components/primitives/Checkbox";
import { Dialog, DialogContent, DialogHeader } from "~/components/primitives/Dialog";
import { Fieldset } from "~/components/primitives/Fieldset";
import { FormButtons } from "~/components/primitives/FormButtons";
import { FormError } from "~/components/primitives/FormError";
import { Hint } from "~/components/primitives/Hint";
import { Input } from "~/components/primitives/Input";
import { TextArea } from "~/components/primitives/TextArea";
import { InputGroup } from "~/components/primitives/InputGroup";
import { Label } from "~/components/primitives/Label";
import { Paragraph } from "~/components/primitives/Paragraph";
import { ValueKindPicker } from "./ValueKindPicker";
import { selectValueKind, type ValueKind } from "~/v3/environmentVariables/valueKind";
import { Select, SelectItem } from "~/components/primitives/Select";
import { Switch } from "~/components/primitives/Switch";
import { TextLink } from "~/components/primitives/TextLink";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/primitives/Tooltip";
import { prisma } from "~/db.server";
import { redirectWithSuccessMessage } from "~/models/message.server";
import { useEnvironment } from "~/hooks/useEnvironment";
import { useList } from "~/hooks/useList";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { useTypedMatchesData } from "~/hooks/useTypedMatchData";
import { resolveProjectAuthScope } from "~/services/projectAuthScope.server";
import {
  environmentVariableAttentionKeyRouteId,
  environmentVariableKeyRouteId,
  readingAvailability,
  useEnvironmentVariablesPageData,
} from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/EnvironmentVariableControls";
import { type loader as environmentVariableKeyLoader } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables.key.$keyParam/route";
import { requireRecentMfa } from "~/services/mfa/mfaPolicy.server";
import { dashboardAction } from "~/services/routeBuilders/dashboardBuilder";
import { cn } from "~/utils/cn";
import {
  EnvironmentParamSchema,
  v3BillingPath,
  v3EnvironmentVariableKeyPath,
  v3EnvironmentVariablesPath,
} from "~/utils/pathBuilder";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  EnvironmentVariableKey,
  EnvironmentVariableValue,
} from "~/v3/environmentVariables/repository";
import { isBlacklistedVariable } from "~/v3/environmentVariableRules.server";
import { findTargetEnvironments } from "~/v3/environmentVariables/targetEnvironments.server";
import { viewAfterCreate } from "~/v3/environmentVariables/viewAfterCreate.server";
import { findUnauthorizedEnvironmentId } from "~/v3/writableEnvironments";
import { pageMeta } from "~/utils/pageTitle";
import {
  DomainInput,
  HeaderInput,
} from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.environment-variables/SecretProxy";
import { DEFAULT_PROXY_ALLOWED_HEADERS } from "~/services/secretProxy/proxyPolicy";
import { parseProxyPolicyForm, type ProxyPolicy } from "~/services/secretProxy/placeholder.server";
import { orgFlags } from "~/v3/featureFlags.server";

export const meta = pageMeta("New environment variable");

const Variable = z.object({
  key: EnvironmentVariableKey,
  value: EnvironmentVariableValue,
});

type Variable = z.infer<typeof Variable>;

const schema = z.object({
  override: z.preprocess((i) => {
    if (i === "true") return true;
    if (i === "false") return false;
    return;
  }, z.boolean()),
  isSecret: z.preprocess((i) => {
    if (i === "true") return true;
    return false;
  }, z.boolean()),
  // Whether the user changed the secret switch from where the dialog started it.
  secretTouched: z.preprocess((i) => i === "true", z.boolean()),
  vault: z.preprocess((i) => i === "true", z.boolean()),
  domains: z.string().optional(),
  headers: z.string().optional(),
  ...availabilityFormFields,
  environmentIds: z.preprocess(
    (i) => {
      if (typeof i === "string") return [i];

      if (Array.isArray(i)) {
        const ids = i.filter((v) => typeof v === "string" && v !== "");
        if (ids.length === 0) {
          return;
        }
        return ids;
      }

      return;
    },
    z.array(z.string(), { error: "At least one environment is required" })
  ),
  variables: z.preprocess((i) => {
    if (!Array.isArray(i)) {
      return [];
    }

    return i;
  }, Variable.array().nonempty("At least one variable is required")),
});

// The dialog also opens under the key panel's route, where the URL names the open key.
const ParamsSchema = EnvironmentParamSchema.extend({
  keyParam: z.string().optional(),
});

export const action = dashboardAction(
  {
    params: ParamsSchema,
    context: (params) => resolveProjectAuthScope(params.organizationSlug, params.projectParam),
    // Per-environment write:envvars is enforced in the handler — the target
    // environments come from the submission, not the route params.
  },
  async ({ request, params, user, ability, context }) => {
    const userId = user.id;
    const { organizationSlug, projectParam, envParam, keyParam } = params;

    const { projectId } = context;
    if (!projectId) {
      throw new Response("Not Found", { status: 404 });
    }
    await requireRecentMfa(request, {
      userId: user.id,
      action: "environmentVariables",
      organizationId: context.organizationId,
    });

    if (request.method.toUpperCase() !== "POST") {
      throw new Response("Method Not Allowed", { status: 405 });
    }

    const formData = await request.formData();
    const submission = parseEnvironmentVariableForm(formData, schema);

    if (submission.status !== "success") {
      return json(submission.reply());
    }

    // Enforce env-tier write:envvars for every targeted environment, so a role
    // that can't write a deployed tier can't create vars there via a direct
    // POST (the disabled checkboxes are not the boundary).
    const targetEnvironments = await findTargetEnvironments(
      prisma,
      projectId,
      submission.value.environmentIds
    );
    const hasDeniedEnvironment = targetEnvironments.some(
      (env) => !ability.can("write", { type: "envvars", envType: env.type })
    );
    if (hasDeniedEnvironment) {
      return json(
        submission.reply({
          fieldErrors: {
            environmentIds: [
              "You don't have permission to manage environment variables in one of the selected environments.",
            ],
          },
        })
      );
    }

    const project = await prisma.project.findFirst({
      where: { id: projectId, organization: { members: { some: { userId } } } },
      select: {
        id: true,
        secretProxyEnabled: true,
        organization: { select: { id: true, featureFlags: true } },
      },
    });
    if (!project) {
      return json(submission.reply({ formErrors: ["Project not found"] }));
    }

    const {
      vault,
      domains,
      headers,
      secretTouched,
      isSecret,
      availableInRuns,
      availableInBuilds,
      availabilityTouched,
      ...rest
    } = submission.value;
    const availabilityOptions = createAvailabilityOptions(
      { availableInRuns, availableInBuilds, availabilityTouched },
      {
        enabled: envVarAvailabilityUiEnabled(),
        vault,
        environmentTypes: targetEnvironments.map((env) => env.type),
      }
    );
    if ("error" in availabilityOptions) {
      return json(
        submission.reply({ fieldErrors: { availableInRuns: [availabilityOptions.error] } })
      );
    }
    // An untouched switch only sets new values: replaced values keep their kind.
    const createOptions = {
      ...(secretTouched || vault ? { ...rest, isSecret } : { ...rest, newValueIsSecret: isSecret }),
      ...availabilityOptions,
    };
    let vaultPolicy: ProxyPolicy | undefined;
    if (vault) {
      if (!project.secretProxyEnabled) {
        return json(
          submission.reply({ formErrors: ["Secret Proxy isn't enabled for this project."] })
        );
      }
      if (targetEnvironments.some((env) => env.type === "DEVELOPMENT")) {
        return json(
          submission.reply({
            fieldErrors: { environmentIds: ["Secret Proxy isn't available in Development."] },
          })
        );
      }
      if (createOptions.variables.length !== 1) {
        return json(
          submission.reply({ formErrors: ["Add one variable at a time to Secret Proxy."] })
        );
      }
      const parsed = parseProxyPolicyForm(domains ?? "", headers ?? "");
      if (!parsed.policy) {
        return json(submission.reply({ fieldErrors: { [parsed.error]: [parsed.message] } }));
      }
      vaultPolicy = parsed.policy;
    }

    // The submitted `environmentIds` are user-supplied. Shared env types are
    // writable by any member; a DEV env only by its owner. See
    // findUnauthorizedEnvironmentId. Archived environments were left out of
    // targetEnvironments, so an archived id is refused here too.
    const unauthorizedEnvironmentId = findUnauthorizedEnvironmentId(
      targetEnvironments,
      submission.value.environmentIds,
      userId
    );
    if (unauthorizedEnvironmentId) {
      return json(
        submission.reply({
          fieldErrors: {
            environmentIds: ["One or more of the selected environments is not writable by you."],
          },
        })
      );
    }

    if (
      submission.value.variables.some((v) => v.value.trim() === "") &&
      !(await emptyEnvironmentVariableValuesEnabled(orgFlags(project.organization)))
    ) {
      return json(submission.reply({ formErrors: [EMPTY_ENV_VALUES_DISABLED] }));
    }

    const repository = new EnvironmentVariablesRepository(prisma);
    const result = await repository.create(project.id, {
      ...createOptions,
      ...(vaultPolicy && { isSecret: true, vaultPolicy }),
      lastUpdatedBy: {
        type: "user",
        userId,
      },
    });

    if (!result.success) {
      const fieldErrors: Record<string, string[]> = {};
      if (result.variableErrors) {
        for (const { key, error } of result.variableErrors) {
          const index = submission.value.variables.findIndex((v) => v.key === key);

          if (index !== -1) {
            fieldErrors[`variables[${index}].key`] = [error];
          }
        }
      } else {
        fieldErrors.variables = [result.error];
      }

      return json(submission.reply({ fieldErrors }));
    }

    // Back to the view the dialog was opened from (the list, or the key panel on it), switched
    // to show the saved environments when it showed none of them, on the new key's page.
    // `create` skips reserved keys and succeeds with the rest: land on and name the saved ones.
    const variables = submission.value.variables.filter(
      (variable) => !isBlacklistedVariable(variable.key)
    );
    const { environmentIds } = submission.value;
    const landing = await viewAfterCreate(prisma, {
      url: request.url,
      userId,
      projectId: project.id,
      currentEnvironmentSlug: envParam,
      savedEnvironmentIds: environmentIds,
      key: variables[0].key,
    });
    const slugs = [{ slug: organizationSlug }, { slug: projectParam }, { slug: envParam }] as const;
    return redirectWithSuccessMessage(
      attentionReturnPath(request.url, params, keyParam) ??
        (keyParam !== undefined
          ? `${v3EnvironmentVariableKeyPath(...slugs, keyParam)}${keyPanelViewSearch(landing.url)}`
          : `${v3EnvironmentVariablesPath(...slugs)}${listViewSearch(landing.url)}`),
      request,
      `Added ${variables.length === 1 ? variables[0].key : `${variables.length} variables`} to ${new Intl.ListFormat(
        "en"
      ).format(landing.savedEnvironments.map((environment) => environmentFullTitle(environment)))}`
    );
  }
);

export default function Page() {
  const [isOpen, _setIsOpen] = useState(true);
  const parentData = useEnvironmentVariablesPageData();
  // The key panel this dialog sits on, when it was opened from one (on the list, or on the needs
  // attention page).
  const listKeyPanelData = useTypedMatchesData<typeof environmentVariableKeyLoader>({
    id: environmentVariableKeyRouteId,
  });
  const attentionKeyPanelData = useTypedMatchesData<typeof environmentVariableKeyLoader>({
    id: environmentVariableAttentionKeyRouteId,
  });
  const keyPanelData = listKeyPanelData ?? attentionKeyPanelData;
  invariant(
    parentData,
    "Environment variables page loader data must be defined when rendering the create dialog"
  );
  const {
    environments,
    filter,
    filterEnvironmentIds,
    filterBranchEnvironmentIds,
    hasStaging,
    writableEnvironmentIds,
    allowEmptyEnvironmentVariableValues,
    vaultEnabled,
    availabilityEnabled,
  } = parentData;
  const [chosenAvailability, setChosenAvailability] = useState<AvailabilityChoice>({});
  const [domains, setDomains] = useState<string[]>([]);
  const [headers, setHeaders] = useState<string[]>(DEFAULT_PROXY_ALLOWED_HEADERS);
  // Creating a variable is a write, so gate the targets on write access.
  const writableEnvironmentIdSet = new Set(writableEnvironmentIds);
  const lastSubmission = useActionData();
  const navigation = useNavigation();
  const navigate = useNavigate();
  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const location = useLocation();
  const { keyParam } = useParams();
  const searchParams = new URLSearchParams(location.search);
  // Secret by default; the key panel passes "0" to match a non-secret key.
  const [{ visibility, vault, secretTouched }, setValueKind] = useReducer(selectValueKind, {
    visibility:
      searchParams.get(NEW_VARIABLE_SECRET_PARAM) === NEW_VARIABLE_NOT_SECRET
        ? "readable"
        : "secret",
    vault: false,
    secretTouched: false,
  });
  const valueKind = vault ? "proxy" : visibility;
  // The view this dialog sits on: the list with its filter, search and page, or the key panel
  // open on it.
  const attentionPath = attentionPagePath(location.pathname);
  const listPath =
    attentionPath && keyParam !== undefined
      ? `${attentionPath}/key/${encodeURIComponent(keyParam)}${attentionViewSearch(searchParams, [
          KEY_PANEL_BRANCH_SEARCH_PARAM,
          KEY_PANEL_BRANCH_PAGE_PARAM,
        ])}`
      : keyParam !== undefined
        ? `${v3EnvironmentVariableKeyPath(organization, project, environment, keyParam)}${keyPanelViewSearch(searchParams)}`
        : `${v3EnvironmentVariablesPath(organization, project, environment)}${location.search}`;
  // "Set" in the key panel asks for one environment, and the dialog starts on the panel's key
  // there. "Add new" on the panel of a key that doesn't exist yet asks for the key alone.
  const requestedEnvironment = environments.find(
    (env) =>
      env.id === searchParams.get(NEW_VARIABLE_ENVIRONMENT_PARAM) &&
      writableEnvironmentIdSet.has(env.id)
  );
  const startsOnKey =
    requestedEnvironment !== undefined || searchParams.has(NEW_VARIABLE_FILL_KEY_PARAM);
  const initialKey = startsOnKey && keyParam !== undefined ? keyParam : "";
  // "Add override" in the key panel: Preview with a branch still to pick, from the branches
  // without their own value for the key.
  const overrideBranches =
    requestedEnvironment?.type === "PREVIEW" &&
    requestedEnvironment.parentEnvironmentId === null &&
    searchParams.has(NEW_VARIABLE_PICK_BRANCH_PARAM) &&
    keyPanelData
      ? keyPanelData.unsetBranches.filter((branch) => writableEnvironmentIdSet.has(branch.id))
      : undefined;
  // Opened once the dialog is: the dialog's own first focus would close it.
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  // Start with the requested environment (its parent when it is a branch), or the environment
  // the list is filtered to (never a branch).
  const [selectedEnvironmentIds, setSelectedEnvironmentIds] = useState<Set<string>>(
    () =>
      new Set(
        requestedEnvironment
          ? [requestedEnvironment.parentEnvironmentId ?? requestedEnvironment.id]
          : filter === "all"
            ? []
            : environments
                .filter(
                  (env) =>
                    env.parentEnvironmentId === null &&
                    filterEnvironmentIds.includes(env.id) &&
                    writableEnvironmentIdSet.has(env.id)
                )
                .map((env) => env.id)
      )
  );
  // And with the requested branch, or the preview branch the list is narrowed to when it is
  // narrowed to exactly one.
  const [selectedBranchId, setSelectedBranchId] = useState<string | undefined>(() => {
    if (requestedEnvironment) {
      return requestedEnvironment.parentEnvironmentId !== null
        ? requestedEnvironment.id
        : undefined;
    }
    const [onlyBranchId, ...others] = filterBranchEnvironmentIds;
    return onlyBranchId && others.length === 0 && writableEnvironmentIdSet.has(onlyBranchId)
      ? onlyBranchId
      : undefined;
  });

  // TODO: we only support branch-specific env vars for Preview environments.
  // This keeps setting consistent env vars across Dev/Staging/Prod easier.
  const branchEnvironments = environments.filter(
    (env) => env.type === "PREVIEW" && env.parentEnvironmentId !== null
  );
  const nonBranchEnvironments = environments.filter((env) => env.parentEnvironmentId === null);
  const selectedEnvironments = environments.filter((env) => selectedEnvironmentIds.has(env.id));
  const previewIsSelected = selectedEnvironments.some((env) => env.type === "PREVIEW");

  const isLoading = navigation.state !== "idle" && navigation.formMethod === "post";
  // An override is for a branch: without one picked it would save to the Preview base.
  const needsBranch = overrideBranches !== undefined && previewIsSelected && !selectedBranchId;

  const [form, fields] = useForm<z.infer<typeof schema>>({
    id: "create-environment-variables",
    // TODO: type this
    lastResult: lastSubmission as any,
    onValidate({ formData }) {
      return parseEnvironmentVariableForm(formData, schema, allowEmptyEnvironmentVariableValues);
    },
    shouldRevalidate: "onSubmit",
    defaultValue: {
      variables: [{ key: initialKey, value: "" }],
    },
  });
  const {
    environmentIds,
    variables,
    domains: domainsField,
    headers: headersField,
    availableInRuns: availabilityErrors,
  } = fields;
  const variableList = useList<Variable>([{ key: initialKey, value: "" }]);
  const selectedTypes = new Set(selectedEnvironments.map((env) => env.type));
  const development = selectedTypes.has("DEVELOPMENT")
    ? selectedTypes.size === 1
      ? ("only" as const)
      : ("included" as const)
    : undefined;
  const keys = variableList.items.map((item) => item.key).filter((key) => key !== "");
  // The panel key's Preview value, when the dialog adds a branch override of it.
  const previewValue =
    previewIsSelected && selectedBranchId !== undefined && keys.every((key) => key === keyParam)
      ? keyPanelData?.environments.find(
          (row) => row.environment.type === "PREVIEW" && !isMasked(row.variable)
        )?.variable
      : undefined;
  // A branch value under a Preview value in Vault is in Vault itself.
  const inheritsVault = previewValue?.vaultHosts !== undefined;
  const starting = previewValue
    ? readingAvailability(previewValue.availability)
    : startingAvailability(keys);
  const availability = shownAvailability(chosenAvailability, starting);
  // Every row counts, blank ones too: the server takes one variable at a time into Vault.
  const hasSeveralRows = variables.getFieldList().length > 1;

  const handleEnvironmentChange = (
    environmentId: string,
    isChecked: boolean,
    environmentType?: string
  ) => {
    // A branch only applies while Preview is ticked.
    if (!isChecked && environmentType === "PREVIEW") {
      setSelectedBranchId(undefined);
    }
    setSelectedEnvironmentIds((prev) => {
      const newSet = new Set(prev);

      if (isChecked) {
        if (environmentType === "PREVIEW") {
          // If PREVIEW is checked, clear all other selections including branches
          newSet.clear();

          newSet.add(environmentId);
        } else {
          // If a non-PREVIEW environment is checked, remove PREVIEW if it's selected
          const previewEnv = environments.find((env) => env.type === "PREVIEW");
          if (previewEnv) {
            newSet.delete(previewEnv.id);
          }
          newSet.add(environmentId);
          setSelectedBranchId(undefined);
        }
      } else {
        newSet.delete(environmentId);
      }

      return newSet;
    });
  };

  const handleBranchChange = (branchId: string) => {
    if (branchId === "all") {
      setSelectedBranchId(undefined);
    } else {
      setSelectedBranchId(branchId);
    }
  };

  const [revealAll, setRevealAll] = useState(true);

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(o) => {
        if (!o) {
          navigate(listPath);
        }
      }}
    >
      <DialogContent
        className="p-0 pt-2.5 md:max-w-2xl lg:max-w-3xl"
        onOpenAutoFocus={
          overrideBranches
            ? (event) => {
                event.preventDefault();
                setBranchPickerOpen(true);
              }
            : undefined
        }
      >
        <DialogHeader className="px-4">New environment variables</DialogHeader>
        <Form method="post" {...getFormProps(form)}>
          <Fieldset className="max-h-[70vh] overflow-y-auto p-4 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-surface-control">
            <InputGroup fullWidth>
              <Label>Environments</Label>
              {previewIsSelected && selectedBranchId ? (
                <input type="hidden" name="environmentIds" value={selectedBranchId} />
              ) : (
                Array.from(selectedEnvironmentIds).map((id) => (
                  <input key={id} type="hidden" name="environmentIds" value={id} />
                ))
              )}
              <div className="flex items-center gap-2">
                {nonBranchEnvironments.map((environment) =>
                  writableEnvironmentIdSet.has(environment.id) ? (
                    <CheckboxWithLabel
                      key={environment.id}
                      id={environment.id}
                      value={environment.id}
                      defaultChecked={selectedEnvironmentIds.has(environment.id)}
                      onChange={(isChecked) =>
                        handleEnvironmentChange(environment.id, isChecked, environment.type)
                      }
                      label={<EnvironmentLabel environment={environment} className="text-sm" />}
                      variant="button"
                    />
                  ) : (
                    <TooltipProvider key={environment.id}>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <div>
                            <CheckboxWithLabel
                              id={environment.id}
                              value={environment.id}
                              disabled
                              defaultChecked={false}
                              label={
                                <EnvironmentLabel environment={environment} className="text-sm" />
                              }
                              variant="button"
                            />
                          </div>
                        </TooltipTrigger>
                        <TooltipContent className="flex items-center gap-2">
                          <NoSymbolIcon className="size-4 text-text-dimmed" />
                          With your current role, you can't manage{" "}
                          {environmentFullTitle(environment)} environment variables.
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )
                )}
                {!hasStaging && (
                  <>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger>
                          <TextLink
                            to={v3BillingPath(organization)}
                            className="flex w-fit cursor-pointer items-center gap-2 rounded border border-dashed border-border-bright py-2.5 pl-3 pr-4 transition hover:border-border-brightest hover:bg-background-dimmed"
                          >
                            <LockClosedIcon className="size-4 text-text-faint" />
                            <EnvironmentLabel
                              environment={{ type: "STAGING" }}
                              className="text-sm"
                            />
                          </TextLink>
                        </TooltipTrigger>
                        <TooltipContent className="flex items-center gap-2">
                          <LockOpenIcon className="size-4 text-indigo-500" />
                          Upgrade your plan to add a Staging environment.
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger>
                          <TextLink
                            to={v3BillingPath(organization)}
                            className="flex w-fit cursor-pointer items-center gap-2 rounded border border-dashed border-border-bright py-2.5 pl-3 pr-4 transition hover:border-border-brightest hover:bg-background-dimmed"
                          >
                            <LockClosedIcon className="size-4 text-text-faint" />
                            <EnvironmentLabel
                              environment={{ type: "PREVIEW" }}
                              className="text-sm"
                            />
                          </TextLink>
                        </TooltipTrigger>
                        <TooltipContent className="flex items-center gap-2">
                          <LockOpenIcon className="size-4 text-indigo-500" />
                          Upgrade your plan to add Preview branches.
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </>
                )}
              </div>
              <FormError id={environmentIds.errorId}>{environmentIds.errors}</FormError>
              <Hint>
                Dev environment variables specified here will be overridden by ones in your .env
                file when running locally.
              </Hint>
            </InputGroup>

            {previewIsSelected && (
              <InputGroup fullWidth>
                <Label>Select branch</Label>
                <div className="flex items-center gap-1">
                  <Select
                    variant="tertiary/medium"
                    value={selectedBranchId ?? "all"}
                    setValue={handleBranchChange}
                    items={
                      overrideBranches ?? [
                        { id: "all", branchName: "All branches" },
                        ...branchEnvironments,
                      ]
                    }
                    open={overrideBranches ? branchPickerOpen : undefined}
                    setOpen={overrideBranches ? setBranchPickerOpen : undefined}
                    placeholder={overrideBranches ? "Select a branch" : "All branches"}
                    className="w-fit min-w-52"
                    filter={{
                      keys: [
                        (item) => item.branchName?.replace(/\//g, " ").replace(/_/g, " ") ?? "",
                      ],
                    }}
                    text={(val) =>
                      val ? branchEnvironments.find((b) => b.id === val)?.branchName : null
                    }
                    dropdownIcon
                  >
                    {(matches) =>
                      matches?.map((env) => (
                        <SelectItem key={env.id} value={env.id}>
                          {env.branchName}
                        </SelectItem>
                      ))
                    }
                  </Select>
                  {!overrideBranches && selectedBranchId !== undefined && (
                    <Button
                      variant="minimal/medium"
                      type="button"
                      onClick={() => setSelectedBranchId(undefined)}
                      LeadingIcon={XMarkIcon}
                    />
                  )}
                </div>
                <Hint>Select a branch to override variables in the Preview environment.</Hint>
              </InputGroup>
            )}

            {availabilityEnabled && (
              <AvailabilityField
                availability={availability}
                onChange={(click) =>
                  setChosenAvailability(chooseAvailability(chosenAvailability, click, starting))
                }
                touched={Object.keys(chosenAvailability).length > 0}
                vault={vault || inheritsVault}
                development={development}
                errorId={availabilityErrors.errorId}
                errors={availabilityErrors.errors}
              />
            )}
            <InputGroup fullWidth>
              <Label id="value-kind-label">Values</Label>
              {vault && <input type="hidden" name="vault" value="true" />}
              {valueKind !== "readable" && <input type="hidden" name="isSecret" value="true" />}
              {secretTouched && <input type="hidden" name="secretTouched" value="true" />}
              <ValueKindPicker
                value={valueKind}
                onChange={setValueKind}
                proxyEnabled={vaultEnabled ?? false}
                hasSeveralRows={hasSeveralRows}
              />
              <Hint>
                <span id="value-kind-hint">{VALUE_KIND_HINTS[valueKind]}</span>
              </Hint>
              {vaultEnabled && !vault && hasSeveralRows && (
                <Hint>
                  <span id="proxy-unavailable">Remove the other rows to use Proxy.</span>
                </Hint>
              )}
            </InputGroup>
            <InputGroup fullWidth>
              <FieldLayout>
                <Label>Key</Label>
                <div className="flex justify-between gap-1">
                  <Label>Value</Label>
                  <Switch
                    variant="small"
                    label="Reveal"
                    checked={revealAll}
                    onCheckedChange={(e) => setRevealAll(e.valueOf())}
                  />
                </div>
              </FieldLayout>
              <VariableFields
                list={variableList}
                initialKey={initialKey}
                focusFirst={overrideBranches === undefined}
                revealValues={revealAll}
                formId={form.id}
                form={form}
                variablesFields={variables}
                vault={vault}
                vaultFields={
                  <InputGroup fullWidth className="pt-3.5">
                    <DomainInput domains={domains} onChange={setDomains} />
                    <FormError id={domainsField.errorId}>{domainsField.errors}</FormError>
                    <HeaderInput headers={headers} onChange={setHeaders} />
                    <FormError id={headersField.errorId}>{headersField.errors}</FormError>
                  </InputGroup>
                }
              />
              <FormError id={variables.errorId}>{variables.errors}</FormError>
            </InputGroup>

            <FormError>{form.errors}</FormError>
          </Fieldset>
          <FormButtons
            className="px-4 pb-4"
            confirmButton={
              <div className="flex flex-row-reverse items-center gap-2">
                <Button
                  type="submit"
                  variant="primary/medium"
                  disabled={isLoading || needsBranch}
                  name="override"
                  value="false"
                >
                  {isLoading ? "Saving" : "Save"}
                </Button>
                <Button
                  variant="secondary/medium"
                  disabled={isLoading || needsBranch}
                  name="override"
                  value="true"
                >
                  {isLoading ? "Overriding" : "Override"}
                </Button>
              </div>
            }
            cancelButton={
              <LinkButton to={listPath} variant="tertiary/medium">
                Cancel
              </LinkButton>
            }
          />
        </Form>
      </DialogContent>
    </Dialog>
  );
}

const VALUE_KIND_HINTS: Record<ValueKind, string> = {
  readable: "Your team can view these values after saving.",
  secret: "Your team can’t view these values after saving.",
  proxy: "No one can view them, not even your tasks. Inserted into valid requests only",
};

function isMasked(variable: object | null) {
  return variable !== null && "permissionDenied" in variable && variable.permissionDenied === true;
}

function FieldLayout({ children }: { children: React.ReactNode }) {
  return <div className="grid w-full grid-cols-[1fr_1fr] gap-1.5">{children}</div>;
}

function VariableFields({
  list,
  initialKey,
  focusFirst,
  revealValues,
  formId,
  variablesFields,
  form,
  vault,
  vaultFields,
}: {
  list: ReturnType<typeof useList<Variable>>;
  /** The first row's key, when the dialog was opened for one. */
  initialKey: string;
  /** Focus the first row when the dialog opens. Off when another field takes focus. */
  focusFirst: boolean;
  revealValues: boolean;
  formId?: string;
  variablesFields: FieldMetadata<Variable[]>;
  form: FormMetadata<any>;
  /** Secret Proxy values are added one at a time. */
  vault: boolean;
  /** Shown in place of the paste tip and Add another while Secret Proxy is on. */
  vaultFields: React.ReactNode;
}) {
  const { items, append, update, delete: remove, insertAfter } = list;

  const handlePaste = (index: number, e: React.ClipboardEvent<HTMLInputElement>) => {
    const clipboardData = e.clipboardData;
    if (!clipboardData || vault) return;

    let text = clipboardData.getData("text");
    if (!text) return;

    const variables = dotenv.parse(text);
    const keyValuePairs = Object.entries(variables).map(([key, value]) => ({ key, value }));

    //do the default paste
    if (keyValuePairs.length === 0) return;

    //prevent default pasting
    e.preventDefault();

    const [firstPair, ...rest] = keyValuePairs;
    update(index, firstPair);

    for (const _pair of rest) {
      form.insert({ name: variablesFields.name });
    }
    insertAfter(index, rest);
  };

  const fields = variablesFields.getFieldList();

  return (
    <>
      {fields.map((field, index) => {
        const item = items[index];

        return (
          <VariableField
            formId={formId}
            key={index}
            index={index}
            value={item}
            onChange={(value) => update(index, value)}
            onPaste={(e) => handlePaste(index, e)}
            onDelete={() => {
              form.remove({ name: variablesFields.name, index });
              remove(index);
            }}
            showDeleteButton={items.length > 1}
            showValue={revealValues}
            focus={index !== 0 || !focusFirst ? undefined : initialKey ? "value" : "key"}
            config={field}
          />
        );
      })}
      {/* Both stay laid out in one cell, so toggling Secret Proxy doesn't resize the dialog. */}
      <div className="grid">
        <div
          className={cn(
            "col-start-1 row-start-1 flex items-start justify-between gap-4",
            vault && "invisible"
          )}
        >
          <Paragraph variant="extra-small" className="pt-2">
            Tip: Paste all your .env values at once into this form to populate it.
          </Paragraph>
          <Button
            variant="tertiary/medium"
            className="w-fit"
            type="button"
            onClick={() => {
              form.insert({ name: variablesFields.name });
              append([{ key: "", value: "" }]);
            }}
            LeadingIcon={PlusIcon}
          >
            Add another
          </Button>
        </div>
        <div className={cn("col-start-1 row-start-1", !vault && "invisible")}>{vaultFields}</div>
      </div>
    </>
  );
}

function VariableField({
  formId,
  index,
  value,
  onChange,
  onPaste,
  onDelete,
  showDeleteButton,
  showValue,
  focus,
  config,
}: {
  formId?: string;
  index: number;
  value: Variable;
  onChange: (value: Variable) => void;
  onPaste: (e: React.ClipboardEvent<HTMLInputElement>) => void;
  onDelete: () => void;
  showDeleteButton: boolean;
  showValue: boolean;
  /** The input to focus when the dialog opens. */
  focus?: "key" | "value";
  config: FieldMetadata<Variable>;
}) {
  const fields = config.getFieldset();
  const baseFieldName = `variables[${index}]`;

  return (
    <fieldset>
      <FieldLayout>
        <div className="space-y-2">
          <Input
            id={`${formId}-${baseFieldName}.key`}
            name={`${baseFieldName}.key`}
            placeholder="e.g. CLIENT_KEY"
            value={value.key}
            onChange={(e) => onChange({ ...value, key: e.currentTarget.value })}
            autoFocus={focus === "key"}
            onPaste={onPaste}
            autoComplete="off"
          />
          <FormError id={fields.key.errorId}>{fields.key.errors}</FormError>
        </div>
        <div className={cn("flex items-start gap-1")}>
          <div className="grow space-y-2">
            {/* A textarea: a single-line input drops the line breaks of
                multi-line values such as PEM keys before submit. Multiline
                values are always shown, since a textarea cannot be masked. */}
            {showValue || value.value.includes("\n") ? (
              <TextArea
                id={`${formId}-${baseFieldName}.value`}
                name={`${baseFieldName}.value`}
                rows={Math.min(12, Math.max(1, value.value.split("\n").length))}
                placeholder="Not set"
                value={value.value}
                onChange={(e) => onChange({ ...value, value: e.currentTarget.value })}
                autoFocus={focus === "value"}
                autoComplete="off"
              />
            ) : (
              <Input
                id={`${formId}-${baseFieldName}.value`}
                name={`${baseFieldName}.value`}
                type="password"
                placeholder="Not set"
                value={value.value}
                onChange={(e) => onChange({ ...value, value: e.currentTarget.value })}
                onPaste={(e) => {
                  // Lone CRs (old Mac line endings) become LF, so the value switches
                  // to the textarea and keeps its line breaks.
                  const text = e.clipboardData.getData("text").replace(/\r\n?/g, "\n");
                  if (!text.includes("\n")) return;
                  // Insert at the selection, then the field switches to the textarea.
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart ?? value.value.length;
                  const end = el.selectionEnd ?? value.value.length;
                  onChange({ ...value, value: value.value.slice(0, start) + text + value.value.slice(end) });
                }}
                autoFocus={focus === "value"}
                autoComplete="off"
              />
            )}
            <FormError id={fields.value.errorId}>{fields.value.errors}</FormError>
          </div>
          {showDeleteButton && (
            <Button
              variant="minimal/medium"
              type="button"
              onClick={() => onDelete()}
              LeadingIcon={XMarkIcon}
            />
          )}
        </div>
      </FieldLayout>
    </fieldset>
  );
}
