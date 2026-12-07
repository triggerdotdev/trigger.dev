/** Sent on every dev attempt start: the dev run controller installs and refreshes run tokens. */
export const DEV_ATTEMPT_START_CAPABILITIES = {
  supportsRunTokenRefresh: true,
  supportsRootKeyFreeExecution: true,
} as const;

/** Credentials of the CLI itself, never passed to tasks of an environment that requires run tokens. */
export const CLI_CREDENTIAL_ENV_KEYS = ["TRIGGER_SECRET_KEY", "TRIGGER_ACCESS_TOKEN"] as const;

export const RUN_TOKEN_ENV_KEY = "TRIGGER_RUN_TOKEN";
