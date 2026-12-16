/**
 * Features in preview. Their API can change between minor releases, and they need to be enabled
 * for your organization.
 */
import type { PreviewTaskOptions } from "@trigger.dev/core/v3";
import { machine as rootMachine, type NamedMachine as RootNamedMachine } from "./machines.js";
import * as rootSchedules from "./schedules/index.js";
import { schemaTask as rootSchemaTask, task as rootTask } from "./tasks.js";

/** @deprecated Import `machine` from `@trigger.dev/sdk`. */
export const machine = rootMachine;

/** @deprecated Import `NamedMachine` from `@trigger.dev/sdk`. */
export type NamedMachine = RootNamedMachine;

export type { PreviewTaskOptions };

/** @deprecated `task()` from `@trigger.dev/sdk` accepts `sandbox` and a named machine. */
export const task = rootTask;

/** @deprecated `schemaTask()` from `@trigger.dev/sdk` accepts `sandbox` and a named machine. */
export const schemaTask = rootSchemaTask;

/** @deprecated `schedules` from `@trigger.dev/sdk` accepts `sandbox` and a named machine. */
export const schedules = rootSchedules;

export * from "./buffer.js";
export {
  sandboxes,
  Sandbox,
  SandboxError,
  type CallOptions,
  type CommandContext,
  type DefineSandboxOptions,
  type ExecCallOptions,
  type ExecOptions,
  type ExecResult,
  type SandboxBootParams,
  type SandboxErrorCode,
  type SandboxExit,
} from "./sandboxes.js";
