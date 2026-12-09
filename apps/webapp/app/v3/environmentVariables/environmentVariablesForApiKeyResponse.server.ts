type EnvironmentVariable = {
  key: string;
  value: string;
};

/**
 * Preserve the resolved runtime variables while ensuring an API-key caller
 * only receives the credential it already presented.
 */
export function environmentVariablesForApiKeyResponse(
  variables: EnvironmentVariable[],
  presentedApiKey: string | undefined
): Record<string, string> {
  return variables.reduce<Record<string, string>>((acc, variable) => {
    if (variable.key === "TRIGGER_SECRET_KEY") {
      if (presentedApiKey) acc[variable.key] = presentedApiKey;
    } else {
      acc[variable.key] = variable.value;
    }
    return acc;
  }, {});
}
