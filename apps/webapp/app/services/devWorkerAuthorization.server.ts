// Operating a local dev worker: fetching dev config, dequeuing, running attempts, and
// registering worker versions. Root keys hold `admin` and already pass.
export const DEV_WORKER_ACTION = "write";
export const DEV_WORKER_RESOURCE = { type: "devWorkers" } as const;

export const devWorkerAuthorization = {
  action: DEV_WORKER_ACTION,
  resource: () => DEV_WORKER_RESOURCE,
};

/**
 * Dev run tokens are minted and refreshed only for a dev worker's own credential in a Development
 * environment. A run token can't act as the worker that renews it.
 */
export function isDevWorkerCredential(authentication: {
  credentialKind?: string;
  environment: { type: string };
}): boolean {
  return (
    authentication.credentialKind !== "run_token" &&
    authentication.environment.type === "DEVELOPMENT"
  );
}
