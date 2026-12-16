import type { Waitpoint } from "@trigger.dev/database";
import { readHttpCallbackScope, verifyScopedHttpCallbackHash } from "./httpCallbackHash.server";

type CallbackEnvironment = {
  id: string;
  projectId: string;
  parentEnvironmentId?: string | null;
  apiKey: string | null;
  parentEnvironment?: { id: string; apiKey: string | null } | null;
  project: { id: string };
  organizationId: string;
  organization: { id: string };
};

// Imported by run-engine tests, so it takes webapp-only effects as arguments rather than importing them.
export async function verifyWaitpointCallback<T extends CallbackEnvironment>(
  environment: T,
  verify: (key: string | null) => boolean,
  serverCallbackKey?: (environment: T) => Promise<string | undefined>,
  onRootKeyVerified?: (environment: T) => void
): Promise<boolean> {
  // Older URLs can use the branch's own key, but only while its parent still has a root.
  if (
    verify((environment.parentEnvironment ?? environment).apiKey) ||
    (environment.parentEnvironment?.apiKey && verify(environment.apiKey))
  ) {
    onRootKeyVerified?.(environment);
    return true;
  }

  const key = await serverCallbackKey?.(environment);
  return key !== undefined && verify(key);
}

/** Authenticate the signed scope before the native read. The id routes it, not the org flag. */
export async function resolveScopedWaitpointCallback<T extends CallbackEnvironment>(
  waitpointId: string,
  hash: string,
  deps: {
    resolveEnvironment: (environmentId: string) => Promise<T | null>;
    serverCallbackKey?: (environment: T) => Promise<string | undefined>;
    onRootKeyVerified?: (environment: T) => void;
    getWaitpoint: (scope: {
      waitpointId: string;
      environmentId: string;
      projectId: string;
      organizationId: string;
    }) => Promise<Waitpoint | null>;
  }
): Promise<{ environment: T; waitpoint: Waitpoint } | { error: string; status: 401 | 404 }> {
  const scope = readHttpCallbackScope(hash);
  if (!scope || scope.waitpointId !== waitpointId) {
    return { error: "Invalid URL, hash doesn't match", status: 401 };
  }
  const environment = await deps.resolveEnvironment(scope.environmentId);
  if (!environment) return { error: "Waitpoint not found", status: 404 };
  const valid = await verifyWaitpointCallback(
    environment,
    (key) => verifyScopedHttpCallbackHash(waitpointId, environment.id, hash, key),
    deps.serverCallbackKey,
    deps.onRootKeyVerified
  );
  if (!valid) return { error: "Invalid URL, hash doesn't match", status: 401 };
  const waitpoint = await deps.getWaitpoint({
    waitpointId,
    environmentId: environment.id,
    projectId: environment.project.id,
    organizationId: environment.organization.id,
  });
  if (!waitpoint) return { error: "Waitpoint not found", status: 404 };
  return { waitpoint, environment };
}
