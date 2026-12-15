import {
  type BuildLogger,
  BuildContext,
  BuildExtension,
  BuildLayer,
  RegisteredPlugin,
  ResolvedConfig,
} from "@trigger.dev/core/v3/build";
import { BuildManifest, BuildTarget } from "@trigger.dev/core/v3/schemas";
import * as esbuild from "esbuild";
import { logger } from "../utilities/logger.js";
import { resolveModule } from "./resolveModule.js";
import { log } from "@clack/prompts";
import { spinner } from "../utilities/windows.js";
import { type BuildEnvVarReport, createBuildEnvVarReport } from "./envVarReport.js";

export interface InternalBuildContext extends BuildContext {
  getLayers(): BuildLayer[];
  clearLayers(): void;
  readonly allowEmptyEnvironmentVariableValues: boolean;
  readonly envVarReport: BuildEnvVarReport;
  getPlugins(): RegisteredPlugin[];
  appendExtension(extension: BuildExtension): void;
  prependExtension(extension: BuildExtension): void;
  getExtensions(): BuildExtension[];
}

export async function notifyExtensionOnBuildStart(context: InternalBuildContext) {
  for (const extension of context.getExtensions()) {
    if (extension.onBuildStart) {
      await extension.onBuildStart(context);
    }
  }
}

/** `failOnError` throws an extension's error, naming it, instead of logging it and carrying on. */
export async function notifyExtensionOnBuildComplete(
  context: InternalBuildContext,
  manifest: BuildManifest,
  options?: { failOnError?: boolean }
): Promise<BuildManifest> {
  let $manifest = manifest;

  for (const extension of context.getExtensions()) {
    if (extension.onBuildComplete) {
      try {
        await extension.onBuildComplete(context, $manifest);
        logger.debug(`Applying extension ${extension.name} to manifest`, {
          context,
          manifest,
        });
        $manifest = applyContextLayersToManifest(context, $manifest);
      } catch (error) {
        if (options?.failOnError) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`The build extension ${extension.name} failed: ${reason}`, {
            cause: error,
          });
        }
        logger.error(`Failed to apply extension ${extension.name} onBuildComplete`, error);
      }
    }
  }

  return $manifest;
}

export function createBuildContext(
  target: BuildTarget,
  config: ResolvedConfig,
  options?: {
    logger?: BuildLogger;
    allowEmptyEnvironmentVariableValues?: boolean;
    envVarReport?: BuildEnvVarReport;
  }
): InternalBuildContext {
  const layers: BuildLayer[] = [];
  const registeredPlugins: RegisteredPlugin[] = [];
  const extensions: BuildExtension[] = config.build.extensions ?? [];

  const buildLogger = options?.logger ?? {
    debug: (...args) => logger.debug(...args),
    log: (...args) => logger.log(...args),
    warn: (...args) => logger.warn(...args),
    progress: (message) => log.message(message),
    spinner: (message) => {
      const $spinner = spinner();
      $spinner.start(message);
      return $spinner;
    },
  };

  return {
    target,
    allowEmptyEnvironmentVariableValues: options?.allowEmptyEnvironmentVariableValues === true,
    envVarReport: options?.envVarReport ?? createBuildEnvVarReport(),
    config: config,
    workingDir: config.workingDir,
    addLayer(layer) {
      layers.push(layer);
    },
    getLayers() {
      return layers;
    },
    clearLayers() {
      layers.splice(0);
    },
    registerPlugin(plugin, options) {
      if (options?.target && options.target !== target) {
        return;
      }

      registeredPlugins.push({ plugin, ...options });
    },
    getPlugins() {
      return registeredPlugins;
    },
    resolvePath: async (path) => {
      try {
        return await resolveModule(path, config.workingDir);
      } catch (error) {
        return undefined;
      }
    },
    getExtensions() {
      return extensions;
    },
    appendExtension(extension) {
      extensions.push(extension);
    },
    prependExtension(extension) {
      extensions.unshift(extension);
    },
    logger: buildLogger,
  };
}

function applyContextLayersToManifest(
  context: InternalBuildContext,
  manifest: BuildManifest
): BuildManifest {
  for (const layer of context.getLayers()) {
    recordSyncedNames(layer, manifest, context);
    manifest = applyLayerToManifest(layer, manifest, context.allowEmptyEnvironmentVariableValues);
  }

  context.clearLayers();

  return manifest;
}

function recordSyncedNames(
  layer: BuildLayer,
  manifest: BuildManifest,
  context: InternalBuildContext
) {
  const report = context.envVarReport;
  const buckets = [
    [layer.deploy?.env, report.synced],
    [layer.deploy?.secretEnv, report.synced],
    [layer.deploy?.parentEnv, report.syncedParent],
    [layer.deploy?.secretParentEnv, report.syncedParent],
  ] as const;

  for (const [values, names] of buckets) {
    for (const [key, value] of Object.entries(values ?? {})) {
      if (
        layerWritesVariable(
          layer,
          manifest,
          key,
          value,
          context.allowEmptyEnvironmentVariableValues
        )
      ) {
        names.add(key);
      }
    }
  }
}

function layerWritesVariable(
  layer: BuildLayer,
  manifest: BuildManifest,
  key: string,
  value: string | null | undefined,
  allowEmptyValues: boolean
): value is string {
  return (
    shouldSyncEnvironmentVariableValue(value, allowEmptyValues) &&
    (layer.deploy?.override === true || manifest.deploy.env?.[key] === undefined)
  );
}

function shouldSyncEnvironmentVariableValue(
  value: string | null | undefined,
  allowEmptyValues: boolean
): value is string {
  return value !== undefined && value !== null && (value !== "" || allowEmptyValues);
}

function applyLayerToManifest(
  layer: BuildLayer,
  manifest: BuildManifest,
  allowEmptyValues: boolean
): BuildManifest {
  let $manifest = { ...manifest };

  if (layer.commands) {
    $manifest.build.commands ??= [];
    $manifest.build.commands = $manifest.build.commands.concat(layer.commands);
  }

  if (layer.build?.env) {
    $manifest.build.env ??= {};
    Object.assign($manifest.build.env, layer.build.env);
  }

  if (layer.deploy?.env) {
    $manifest.deploy.env ??= {};
    $manifest.deploy.sync ??= {};
    $manifest.deploy.sync.env ??= {};
    $manifest.deploy.sync.parentEnv ??= {};

    for (const [key, value] of Object.entries(layer.deploy.env)) {
      if (layerWritesVariable(layer, $manifest, key, value, allowEmptyValues)) {
        const existingValue = $manifest.deploy.env[key];

        if (existingValue !== value) {
          $manifest.deploy.sync.env[key] = value;
        }
      }
    }
  }

  if (layer.deploy?.parentEnv) {
    $manifest.deploy.env ??= {};
    $manifest.deploy.sync ??= {};
    $manifest.deploy.sync.parentEnv ??= {};

    for (const [key, value] of Object.entries(layer.deploy.parentEnv)) {
      if (layerWritesVariable(layer, $manifest, key, value, allowEmptyValues)) {
        const existingValue = $manifest.deploy.env[key];

        if (existingValue !== value) {
          $manifest.deploy.sync.parentEnv[key] = value;
        }
      }
    }
  }

  if (layer.deploy?.secretEnv) {
    $manifest.deploy.env ??= {};
    $manifest.deploy.sync ??= {};
    $manifest.deploy.sync.secretEnv ??= {};

    for (const [key, value] of Object.entries(layer.deploy.secretEnv)) {
      if (layerWritesVariable(layer, $manifest, key, value, allowEmptyValues)) {
        const existingValue = $manifest.deploy.env[key];

        if (existingValue !== value) {
          $manifest.deploy.sync.secretEnv[key] = value;
        }
      }
    }
  }

  if (layer.deploy?.secretParentEnv) {
    $manifest.deploy.env ??= {};
    $manifest.deploy.sync ??= {};
    $manifest.deploy.sync.secretParentEnv ??= {};

    for (const [key, value] of Object.entries(layer.deploy.secretParentEnv)) {
      if (layerWritesVariable(layer, $manifest, key, value, allowEmptyValues)) {
        const existingValue = $manifest.deploy.env[key];

        if (existingValue !== value) {
          $manifest.deploy.sync.secretParentEnv[key] = value;
        }
      }
    }
  }

  if (layer.dependencies) {
    const externals = $manifest.externals ?? [];

    for (const [name, version] of Object.entries(layer.dependencies)) {
      externals.push({ name, version });
    }

    $manifest.externals = externals;
  }

  if (layer.image) {
    $manifest.image ??= {};
    $manifest.image.instructions ??= [];
    $manifest.image.pkgs ??= [];

    if (layer.image.instructions) {
      $manifest.image.instructions = $manifest.image.instructions.concat(layer.image.instructions);
    }

    if (layer.image.pkgs) {
      $manifest.image.pkgs = $manifest.image.pkgs.concat(layer.image.pkgs);
      $manifest.image.pkgs = Array.from(new Set($manifest.image.pkgs));
    }
  }

  if (layer.conditions) {
    $manifest.customConditions ??= [];
    $manifest.customConditions = $manifest.customConditions.concat(layer.conditions);
    $manifest.customConditions = Array.from(new Set($manifest.customConditions));
  }

  return $manifest;
}

export function resolvePluginsForContext(context: InternalBuildContext): esbuild.Plugin[] {
  const registeredPlugins = context.getPlugins();

  if (registeredPlugins.length === 0) {
    return [];
  }

  const sortedPlugins = [...registeredPlugins].sort((a, b) => {
    const order = { first: 0, undefined: 1, last: 2, $head: -1 };
    const aOrder = order[a.placement as keyof typeof order] ?? 1;
    const bOrder = order[b.placement as keyof typeof order] ?? 1;

    // If the placement order is different, sort based on that
    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }

    // If the placement order is the same, maintain original order
    return registeredPlugins.indexOf(a) - registeredPlugins.indexOf(b);
  });

  return sortedPlugins.map((plugin) => plugin.plugin);
}
