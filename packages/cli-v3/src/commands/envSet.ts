/** Build the import-env-vars body. Omit `isSecret` unless `--secret` so an existing secret is not demoted. */
export function buildEnvSetImportBody(name: string, value: string, secret: boolean) {
  return {
    variables: { [name]: value },
    override: true as const,
    ...(secret ? { isSecret: true as const } : {}),
  };
}

/** Policy fields left out keep the value's current setting on the server. */
export function buildSecretProxyBody(options: {
  value?: string;
  allowedDomain?: string[];
  allowedHeader?: string[];
}) {
  return {
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.allowedDomain ? { allowedHosts: options.allowedDomain } : {}),
    ...(options.allowedHeader ? { allowedHeaders: options.allowedHeader } : {}),
  };
}
