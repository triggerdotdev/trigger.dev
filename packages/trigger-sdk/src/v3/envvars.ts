import type {
  ApiPromise,
  ApiRequestOptions,
  CreateEnvironmentVariableParams,
  EnvironmentVariableAvailability,
  EnvironmentVariableResponseBody,
  EnvironmentVariableWithSecret,
  ImportEnvironmentVariablesParams,
  UpdateEnvironmentVariableParams,
} from "@trigger.dev/core/v3";
import {
  apiClientManager,
  isRequestOptions,
  mergeRequestOptions,
  taskContext,
} from "@trigger.dev/core/v3";
import { tracer } from "./tracer.js";

export type {
  CreateEnvironmentVariableParams,
  EnvironmentVariableAvailability,
  ImportEnvironmentVariablesParams,
  UpdateEnvironmentVariableParams,
};

export function upload(
  projectRef: string,
  slug: string,
  params: ImportEnvironmentVariablesParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function upload(
  params: ImportEnvironmentVariablesParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function upload(
  projectRefOrParams: string | ImportEnvironmentVariablesParams,
  slugOrRequestOptions?: string | ApiRequestOptions,
  params?: ImportEnvironmentVariablesParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody> {
  let $projectRef: string | undefined;
  let $slug: string | undefined;
  let $params: ImportEnvironmentVariablesParams;
  const $requestOptions = overloadRequestOptions("upload", slugOrRequestOptions, requestOptions);

  if (typeof projectRefOrParams === "object" && projectRefOrParams !== null) {
    $projectRef = taskContext.ctx?.project.ref;
    $slug = taskContext.ctx?.environment.slug;
    $params = projectRefOrParams;
  } else {
    if (!params) {
      throw new Error("params is required");
    }

    $projectRef = projectRefOrParams;
    $slug = typeof slugOrRequestOptions === "string" ? slugOrRequestOptions : undefined;
    $params = params;
  }

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.importEnvVars($projectRef, $slug, $params, $requestOptions);
}

export function list(
  projectRef: string,
  slug: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret[]>;
export function list(
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret[]>;
export function list(
  projectRefOrRequestOptions?: string | ApiRequestOptions,
  slug?: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret[]> {
  const inTaskForm = typeof projectRefOrRequestOptions !== "string" && slug === undefined;
  const $projectRef = inTaskForm
    ? taskContext.ctx?.project.ref
    : typeof projectRefOrRequestOptions === "string"
      ? projectRefOrRequestOptions
      : undefined;
  const $slug = inTaskForm ? taskContext.ctx?.environment.slug : slug;
  const $requestOptions = overloadRequestOptions(
    "list",
    projectRefOrRequestOptions,
    requestOptions
  );

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.listEnvVars($projectRef, $slug, $requestOptions);
}

export function create(
  projectRef: string,
  slug: string,
  params: CreateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function create(
  params: CreateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function create(
  projectRefOrParams: string | CreateEnvironmentVariableParams,
  slugOrRequestOptions?: string | ApiRequestOptions,
  params?: CreateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody> {
  let $projectRef: string | undefined;
  let $slug: string | undefined;
  let $params: CreateEnvironmentVariableParams;
  const $requestOptions = overloadRequestOptions("create", slugOrRequestOptions, requestOptions);

  if (typeof projectRefOrParams === "object" && projectRefOrParams !== null) {
    $projectRef = taskContext.ctx?.project.ref;
    $slug = taskContext.ctx?.environment.slug;
    $params = projectRefOrParams;
  } else {
    if (!params) {
      throw new Error("params is required");
    }

    $projectRef = projectRefOrParams;
    $slug = typeof slugOrRequestOptions === "string" ? slugOrRequestOptions : undefined;
    $params = params;
  }

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.createEnvVar($projectRef, $slug, $params, $requestOptions);
}

export function retrieve(
  projectRef: string,
  slug: string,
  name: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret>;
export function retrieve(
  name: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret>;
export function retrieve(
  projectRefOrName: string,
  slugOrRequestOptions?: string | ApiRequestOptions,
  name?: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableWithSecret> {
  let $projectRef: string | undefined;
  let $slug: string | undefined;
  let $name: string;
  const $requestOptions = overloadRequestOptions("retrieve", slugOrRequestOptions, requestOptions);

  if (typeof name === "string") {
    $projectRef = projectRefOrName;
    $slug = typeof slugOrRequestOptions === "string" ? slugOrRequestOptions : undefined;
    $name = name;
  } else {
    $projectRef = taskContext.ctx?.project.ref;
    $slug = taskContext.ctx?.environment.slug;
    $name = projectRefOrName;
  }

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.retrieveEnvVar($projectRef, $slug, $name, $requestOptions);
}

export function del(
  projectRef: string,
  slug: string,
  name: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function del(
  name: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function del(
  projectRefOrName: string,
  slugOrRequestOptions?: string | ApiRequestOptions,
  name?: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody> {
  let $projectRef: string | undefined;
  let $slug: string | undefined;
  let $name: string;
  const $requestOptions = overloadRequestOptions("del", slugOrRequestOptions, requestOptions);

  if (typeof name === "string") {
    $projectRef = projectRefOrName;
    $slug = typeof slugOrRequestOptions === "string" ? slugOrRequestOptions : undefined;
    $name = name;
  } else {
    $projectRef = taskContext.ctx?.project.ref;
    $slug = taskContext.ctx?.environment.slug;
    $name = projectRefOrName;
  }

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.deleteEnvVar($projectRef, $slug, $name, $requestOptions);
}

export function update(
  projectRef: string,
  slug: string,
  name: string,
  params: UpdateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function update(
  name: string,
  params: UpdateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody>;
export function update(
  projectRefOrName: string,
  slugOrParams: string | UpdateEnvironmentVariableParams,
  nameOrRequestOptions?: string | ApiRequestOptions,
  params?: UpdateEnvironmentVariableParams,
  requestOptions?: ApiRequestOptions
): ApiPromise<EnvironmentVariableResponseBody> {
  let $projectRef: string | undefined;
  let $slug: string | undefined;
  let $name: string;
  let $params: UpdateEnvironmentVariableParams;
  const $requestOptions = overloadRequestOptions("update", nameOrRequestOptions, requestOptions);

  if (typeof slugOrParams === "object" && slugOrParams !== null) {
    $projectRef = taskContext.ctx?.project.ref;
    $slug = taskContext.ctx?.environment.slug;
    $name = projectRefOrName;
    $params = slugOrParams;
  } else {
    if (typeof nameOrRequestOptions !== "string") {
      throw new Error("name is required");
    }

    if (!params) {
      throw new Error("params is required");
    }

    $projectRef = projectRefOrName;
    $slug = slugOrParams;
    $name = nameOrRequestOptions;
    $params = params;
  }

  if (!$projectRef) {
    throw new Error("projectRef is required");
  }

  if (!$slug) {
    throw new Error("slug is required");
  }

  const apiClient = apiClientManager.clientOrThrow();

  return apiClient.updateEnvVar($projectRef, $slug, $name, $params, $requestOptions);
}

function overloadRequestOptions(
  name: string,
  slugOrRequestOptions?: string | ApiRequestOptions,
  requestOptions?: ApiRequestOptions
): ApiRequestOptions {
  if (isRequestOptions(slugOrRequestOptions)) {
    return mergeRequestOptions(
      {
        tracer,
        name: `envvars.${name}()`,
        icon: "id-badge",
      },
      slugOrRequestOptions
    );
  } else {
    return mergeRequestOptions(
      {
        tracer,
        name: `envvars.${name}()`,
        icon: "id-badge",
      },
      requestOptions
    );
  }
}
