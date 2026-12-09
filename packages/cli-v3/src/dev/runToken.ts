/** Sent on every dev attempt start: the dev run controller installs and refreshes run tokens. */
export const DEV_ATTEMPT_START_CAPABILITIES = {
  supportsRunTokenRefresh: true,
  supportsRootKeyFreeExecution: true,
  requestDevRunToken: true,
} as const;

export const RUN_TOKEN_ENV_KEY = "TRIGGER_RUN_TOKEN";
const CLI_CREDENTIAL_ENV_KEYS = new Set([
  "TRIGGER_SECRET_KEY",
  "TRIGGER_ACCESS_TOKEN",
  RUN_TOKEN_ENV_KEY,
]);
const CLI_CREDENTIAL_VALUE =
  /^tr_(?:(?:pat|oat)_[0-9a-z]{40}(?:[0-9a-z]{2})?|(?:dev|stg|preview|prod)_(?:sk_)?[0-9a-z]{20}(?:[0-9a-z]{4}(?:[0-9a-z]{6})?)?)$/i;

export function stripDevCredentials(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (CLI_CREDENTIAL_ENV_KEYS.has(key) || (value && CLI_CREDENTIAL_VALUE.test(value.trim()))) {
      delete env[key];
    }
  }
}
