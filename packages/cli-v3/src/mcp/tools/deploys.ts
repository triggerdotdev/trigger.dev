import { resolveSync as esmResolve } from "mlly";
import { fileURLToPath } from "node:url";
import stripAnsi from "strip-ansi";
import { x } from "tinyexec";
import { getPackageJson, tryResolveTriggerPackageVersion } from "../../commands/update.js";
import { VERSION } from "../../version.js";
import { toolsMetadata } from "../config.js";
import { explicitProjectRef, type McpContext } from "../context.js";
import { DeployInput, ListDeploysInput } from "../schemas.js";
import { fenceUntrusted, untrusted } from "../untrusted.js";
import { respondWithError, toolHandler } from "../utils.js";

const LOG_CHARS = 16_000;
const COMMIT_MESSAGE_CHARS = 256;

export function fencedLog(lines: string[], source: string): string {
  const text = stripAnsi(lines.join("\n"));
  if (!text) return "";
  if (text.length <= LOG_CHARS) return fenceUntrusted(text, source);
  const start = text.length - LOG_CHARS;
  const tail = text.slice(/[\udc00-\udfff]/.test(text[start]!) ? start + 1 : start);
  return `Showing the last ${tail.length} of ${text.length} characters.\n${fenceUntrusted(tail, source)}`;
}

export function projectRefArgs(
  flagRef: string | undefined,
  input: { projectRef?: string; configPath?: string }
) {
  const ref = explicitProjectRef(flagRef, { projectRef: input.projectRef, cwd: input.configPath });
  return ref ? ["--project-ref", ref] : [];
}

// `configFile` comes from getProjectDir; the spawn runs in its directory, so the name selects it.
export function configFileArgs(configFile: string | undefined) {
  return configFile ? ["--config", configFile] : [];
}

export function deployArgs(
  input: DeployInput,
  options: { apiUrl: string; profile?: string; flagRef?: string; configFile?: string }
) {
  return [
    "deploy",
    "--env",
    input.environment,
    "--api-url",
    options.apiUrl,
    ...(input.environment === "preview" && input.branch ? ["--branch", input.branch] : []),
    ...(options.profile ? ["--profile", options.profile] : []),
    ...projectRefArgs(options.flagRef, input),
    ...configFileArgs(options.configFile),
    ...(input.skipPromotion ? ["--skip-promotion"] : []),
    ...(input.skipSyncEnvVars ? ["--skip-sync-env-vars"] : []),
    ...(input.skipUpdateCheck ? ["--skip-update-check"] : []),
  ];
}

export function deployAnnouncement(target: {
  environment: string;
  branch?: string;
  projectRef?: string;
  configPath?: string;
  flagRef?: string;
  dir: string;
}) {
  const { environment, branch, projectRef, configPath, flagRef, dir } = target;
  const forwardedRef = explicitProjectRef(flagRef, { projectRef, cwd: configPath });
  const progress = `Starting deploy to ${environment}${branch ? ` on branch ${branch}` : ""}${
    forwardedRef ? ` of project ${forwardedRef}` : ""
  }`;

  const note =
    projectRef || !flagRef
      ? undefined
      : forwardedRef
        ? `The project comes from the server's --project-ref, not from the config in ${dir}. Pass projectRef or configPath to choose explicitly.`
        : `The server was started with --project-ref ${flagRef}, but this call gives configPath, so the project is chosen in ${dir}: TRIGGER_PROJECT_REF if it is set there or in the environment, otherwise its config. Pass projectRef to deploy to a specific project.`;
  return { progress, note };
}

export const deployTool = {
  name: toolsMetadata.deploy.name,
  title: toolsMetadata.deploy.title,
  description: toolsMetadata.deploy.description,
  inputSchema: DeployInput.shape,
  handler: toolHandler(DeployInput.shape, async (input, { ctx, createProgressTracker, _meta }) => {
    ctx.logger?.log("calling deploy", { input });

    if (ctx.options.devOnly) {
      return respondWithError(
        `This MCP server is only available for the dev environment. The deploy command is not allowed with the --dev-only flag.`
      );
    }

    const cwd = await ctx.getProjectDir({ cwd: input.configPath });

    if (!cwd.ok) {
      return respondWithError(cwd.error);
    }

    const auth = await ctx.getAuth();

    const args = deployArgs(input, {
      apiUrl: auth.auth.apiUrl,
      profile: ctx.options.profile,
      flagRef: ctx.options.projectRef,
      configFile: cwd.configFile,
    });

    const { progress, note } = deployAnnouncement({
      environment: input.environment,
      branch: input.branch,
      projectRef: input.projectRef,
      configPath: input.configPath,
      flagRef: ctx.options.projectRef,
      dir: cwd.cwd ?? "",
    });

    const [nodePath, cliPath] = await resolveCLIExec(ctx, cwd.cwd);

    ctx.logger?.log("deploy process args", {
      nodePath,
      cliPath,
      args,
      meta: _meta,
    });

    const progressTracker = createProgressTracker(100);
    await progressTracker.updateProgress(5, progress);

    const deployProcess = x(nodePath, [cliPath, ...args], {
      nodeOptions: {
        cwd: cwd.cwd,
        env: {
          TRIGGER_MCP_SERVER: "1",
        },
      },
    });

    const logs = [];

    for await (const line of deployProcess) {
      const lineWithoutAnsi = stripAnsi(line);

      const buildingVersion = lineWithoutAnsi.match(/Building version (\d+\.\d+)/);

      if (buildingVersion) {
        await progressTracker.incrementProgress(1, `Building version ${buildingVersion[1]}`);
      } else {
        await progressTracker.incrementProgress(1);
      }

      logs.push(stripAnsi(line));
    }

    await progressTracker.complete("Deploy complete");

    ctx.logger?.log("deploy deployProcess", {
      logs,
    });

    const output = [...(note ? [note, ""] : []), fencedLog(logs, "deploy-log")].join("\n");

    if (deployProcess.exitCode !== 0) {
      return { isError: true, content: [{ type: "text", text: output }] };
    }

    return {
      content: [{ type: "text", text: output }],
    };
  }),
};

export const listDeploysTool = {
  name: toolsMetadata.list_deploys.name,
  title: toolsMetadata.list_deploys.title,
  description: toolsMetadata.list_deploys.description,
  inputSchema: ListDeploysInput.shape,
  handler: toolHandler(ListDeploysInput.shape, async (input, { ctx }) => {
    ctx.logger?.log("calling list_deploys", { input });

    if (ctx.options.devOnly) {
      return respondWithError(
        `This MCP server is only available for the dev environment. You tried to access the ${input.environment} environment. Remove the --dev-only flag to access other environments.`
      );
    }

    const projectRef = await ctx.getProjectRef({
      projectRef: input.projectRef,
      cwd: input.configPath,
    });

    const apiClient = await ctx.getApiClient({
      projectRef,
      environment: input.environment,
      scopes: ["read:deployments"],
      branch: input.branch,
    });

    const result = await apiClient.listDeployments(input);

    const lines: string[] = [];
    const deploys = result.data;

    lines.push(`Found ${deploys.length} deployment${deploys.length === 1 ? "" : "s"}`);
    lines.push("");

    for (const deploy of deploys) {
      const deployedAt = deploy.deployedAt
        ? new Date(deploy.deployedAt)
            .toISOString()
            .replace("T", " ")
            .replace(/\.\d+Z$/, " UTC")
        : "not deployed";
      const message =
        deploy.git && typeof deploy.git === "object" && "commitMessage" in deploy.git
          ? deploy.git.commitMessage
          : undefined;
      const git =
        typeof message === "string" && message.trim()
          ? ` | ${untrusted(message, "deploy-commit-message", COMMIT_MESSAGE_CHARS)}`
          : "";
      lines.push(
        `- ${deploy.shortCode} | v${deploy.version} | ${deploy.status} | ${deployedAt}${git}`
      );
    }

    if (result.pagination?.next) {
      lines.push("");
      lines.push("Next page available →");
    }

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }),
};

export async function resolveCLIExec(context: McpContext, cwd?: string): Promise<[string, string]> {
  // Lets first try to get the version of the CLI package
  const installedCLI = await tryResolveTriggerCLIPath(context, cwd);

  if (installedCLI) {
    context.logger?.log("resolve_cli_exec installedCLI", { installedCLI });

    return [process.argv[0] ?? "node", installedCLI.path];
  }

  const sdkVersion = await tryResolveTriggerPackageVersion("@trigger.dev/sdk", cwd);

  if (!sdkVersion) {
    context.logger?.log("resolve_cli_exec no sdk version found", { cwd });

    return [process.argv[0] ?? "npx", process.argv[1] ?? "trigger.dev@latest"];
  }

  if (sdkVersion === VERSION) {
    context.logger?.log("resolve_cli_exec sdk version is the same as the current version", {
      sdkVersion,
    });

    if (typeof process.argv[0] === "string" && typeof process.argv[1] === "string") {
      return [process.argv[0], process.argv[1]];
    }

    return ["npx", "trigger.dev@latest"];
  }

  return ["npx", `trigger.dev@${sdkVersion}`];
}

async function tryResolveTriggerCLIPath(
  context: McpContext,
  basedir?: string
): Promise<
  | {
      path: string;
      version: string;
    }
  | undefined
> {
  try {
    const resolvedPathFileURI = esmResolve("trigger.dev", {
      url: basedir,
    });

    const resolvedPath = fileURLToPath(resolvedPathFileURI);

    context.logger?.log("resolve_cli_exec resolvedPathFileURI", { resolvedPathFileURI });

    const { packageJson } = await getPackageJson(resolvedPath, {
      test: (filePath) => {
        // We need to skip any type-marker files
        if (filePath.includes("dist/commonjs")) {
          return false;
        }

        if (filePath.includes("dist/esm")) {
          return false;
        }

        return true;
      },
    });

    if (packageJson.version) {
      context.logger?.log("resolve_cli_exec packageJson", { packageJson });

      return { path: resolvedPath, version: packageJson.version };
    }

    return;
  } catch (error) {
    context.logger?.log("resolve_cli_exec error", { error });
    return undefined;
  }
}
