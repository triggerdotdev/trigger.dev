import type { ApiAuthenticationResultSuccess } from "./apiAuth.server";

// Operating a local dev worker: fetching dev config, dequeuing, running attempts, and
// registering worker versions. Root keys hold `admin` and already pass.
export const DEV_WORKER_ACTION = "write";
export const DEV_WORKER_RESOURCE = { type: "devWorkers" } as const;

export const devWorkerAuthorization = {
  action: DEV_WORKER_ACTION,
  resource: () => DEV_WORKER_RESOURCE,
};

export function isNamedDevWorkerKey(authentication: ApiAuthenticationResultSuccess): boolean {
  return (
    authentication.environment.type === "DEVELOPMENT" &&
    authentication.credentialKind === "additional_api_key" &&
    authentication.apiKeyIssuedBy === "USER"
  );
}

export function canIssueDevRunToken(authentication: ApiAuthenticationResultSuccess): boolean {
  // A run token carries broad task authority. An explicit named key keeps its own scopes.
  return (
    authentication.environment.type === "DEVELOPMENT" &&
    (!!authentication.devWorkerSessionExpiresAt ||
      (authentication.credentialKind === "root_api_key" && !authentication.environmentScoped))
  );
}
