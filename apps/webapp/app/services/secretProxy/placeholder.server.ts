import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import type { EffectiveEnvironmentVariable } from "./variables.server";
import type { SecretProxyFailureReason } from "./telemetry.server";
import {
  DEFAULT_PROXY_ALLOWED_HEADERS,
  isAllowedProxyHeader,
  MAX_PROXY_ALLOWED_HEADERS,
  MAX_PROXY_ALLOWED_HOSTS,
} from "./proxyPolicy";

export { DEFAULT_PROXY_ALLOWED_HEADERS } from "./proxyPolicy";

const MAX_KEY_ID_LENGTH = 32;
const KeyId = z
  .string()
  .min(1)
  .max(MAX_KEY_ID_LENGTH)
  .regex(/^[A-Za-z0-9-]+$/);
const Keyring = z
  .object({
    activeKeyId: KeyId,
    keys: z.record(KeyId, z.string().regex(/^[0-9a-f]{64}$/)),
  })
  .strict();
const MAX_RETAINED_KEYS = 8;
const MAX_EXECUTION_HOSTS = 256;
export const SECRET_PROXY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const SECRET_PROXY_MAX_CREDENTIAL_BYTES = 64 * 1024;
export type SecretProxySelection = { handle: string; hostname: string };
export class SecretProxyDeniedError extends Error {
  constructor(
    message: string,
    readonly reason: SecretProxyFailureReason,
    /** Set only when the run is valid and exactly these selections were refused. */
    readonly selections?: SecretProxySelection[]
  ) {
    super(message);
  }
}
export type PlaceholderKeyring = { activeKeyId: string; keys: Map<string, Buffer> };

export function parsePlaceholderKeyring(input: string): PlaceholderKeyring {
  const parsed = Keyring.parse(JSON.parse(input));
  const keys = Object.entries(parsed.keys);
  if (!Object.hasOwn(parsed.keys, parsed.activeKeyId) || keys.length > MAX_RETAINED_KEYS) {
    throw new Error("Invalid secret proxy placeholder keyring");
  }
  return {
    activeKeyId: parsed.activeKeyId,
    keys: new Map(keys.map(([id, key]) => [id, Buffer.from(key, "hex")])),
  };
}

export function configuredPlaceholderKeyring(enabled: boolean, input?: string) {
  return enabled && input ? parsePlaceholderKeyring(input) : undefined;
}

export function placeholderForVariable(
  keyring: PlaceholderKeyring,
  identity: { runId: string; attempt: number },
  variableId: string,
  keyId = keyring.activeKeyId
): string {
  const key = keyring.keys.get(keyId);
  if (!key || !Number.isSafeInteger(identity.attempt) || identity.attempt < 1) {
    throw new Error("Invalid secret proxy placeholder identity");
  }
  const digest = createHmac("sha256", key)
    .update(JSON.stringify(["proxy-placeholder-v1", identity.runId, identity.attempt, variableId]))
    .digest("hex");
  return `trsec_v1_${keyId}_${digest}`;
}

export function isCanonicalProxyHostname(hostname: string): boolean {
  return (
    hostname.length <= 253 &&
    !isIP(hostname) &&
    hostname.includes(".") &&
    hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export function secretProxyExecutionHosts(
  values: Array<Pick<EffectiveEnvironmentVariable, "proxyPolicy">>
) {
  const destinations = new Set<string>();
  for (const value of values) {
    const hosts = ProxyAllowedHosts.safeParse(value.proxyPolicy.allowedHosts);
    if (!hosts.success)
      throw new SecretProxyDeniedError("Invalid proxy-only destination policy", "policy");
    hosts.data.forEach((host) => destinations.add(host));
  }
  if (destinations.size > MAX_EXECUTION_HOSTS)
    throw new SecretProxyDeniedError(
      "Too many secret proxy destinations for an execution",
      "limit"
    );
  return [...destinations];
}

const ProxyAllowedHosts = z
  .array(z.string().refine(isCanonicalProxyHostname))
  .min(1)
  .max(MAX_PROXY_ALLOWED_HOSTS)
  .refine((hosts) => new Set(hosts).size === hosts.length);

const ProxyAllowedHeaders = z
  .array(z.string().refine(isAllowedProxyHeader))
  .min(1)
  .max(MAX_PROXY_ALLOWED_HEADERS)
  .refine((headers) => new Set(headers).size === headers.length);

// Stored as JSONB so later policy (for example paths) can be added. Strict: an unknown field may be
// a restriction this version cannot enforce, so it must deny rather than be ignored.
const ProxyConfig = z
  .object({
    allowedHosts: ProxyAllowedHosts,
    allowedHeaders: ProxyAllowedHeaders.default(DEFAULT_PROXY_ALLOWED_HEADERS),
  })
  .strict();

/** Where a Vault value may be sent. Stored as the value's `proxyConfig`. */
export type ProxyPolicy = z.output<typeof ProxyConfig>;

const DENY_ALL: ProxyPolicy = { allowedHosts: [], allowedHeaders: [] };

/** The policy of a stored or submitted config. Invalid config allows nothing, which denies. */
export function parseProxyConfig(config: unknown): ProxyPolicy {
  const parsed = ProxyConfig.safeParse(config);
  return parsed.success ? parsed.data : DENY_ALL;
}

const PROXY_DOMAINS_ERROR = "Enter exact domain names without protocols, paths, or wildcards.";
const PROXY_HEADERS_ERROR = `Enter 1 to ${MAX_PROXY_ALLOWED_HEADERS} header names, like authorization or x-api-key. Routing and proxy headers aren't allowed.`;

/**
 * Reads the comma-separated domains and headers a dashboard form submits. Each field is checked
 * on its own so the form can say which one is wrong.
 */
export function parseProxyPolicyForm(domains: string, headers: string) {
  return checkProxyPolicy({ allowedHosts: domains.split(","), allowedHeaders: headers.split(",") });
}

/** Checks a submitted policy, ignoring case and blank entries, and says which field is wrong. */
export function checkProxyPolicy(submitted: { allowedHosts: string[]; allowedHeaders: string[] }) {
  const list = (items: string[]) => items.map((item) => item.trim().toLowerCase()).filter(Boolean);
  const allowedHosts = ProxyAllowedHosts.safeParse(list(submitted.allowedHosts));
  const allowedHeaders = ProxyAllowedHeaders.safeParse(list(submitted.allowedHeaders));
  if (!allowedHosts.success) return { error: "domains" as const, message: PROXY_DOMAINS_ERROR };
  if (!allowedHeaders.success) return { error: "headers" as const, message: PROXY_HEADERS_ERROR };
  return { policy: { allowedHosts: allowedHosts.data, allowedHeaders: allowedHeaders.data } };
}

/** A value's own stored policy, before any narrowing by its parent, for editing it. */
export function configuredVaultPolicy(config: unknown) {
  const policy = parseProxyConfig(config);
  return {
    vaultConfiguredHosts: policy.allowedHosts,
    vaultConfiguredHeaders: policy.allowedHeaders,
  };
}

/** A value under a Vault parent can only narrow what the parent allows. */
export function intersectProxyPolicy(parent: ProxyPolicy, child: ProxyPolicy): ProxyPolicy {
  return {
    allowedHosts: child.allowedHosts.filter((host) => parent.allowedHosts.includes(host)),
    allowedHeaders: child.allowedHeaders.filter((header) => parent.allowedHeaders.includes(header)),
  };
}

/** The rules the proxy enforces itself. Hosts are left out: the resolver already checks them. */
export function proxyCredentialPolicy(policy: ProxyPolicy) {
  return { allowedHeaders: policy.allowedHeaders };
}
