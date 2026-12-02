// Shared with the dashboard, so it must stay free of server-only imports.

export const MAX_PROXY_ALLOWED_HOSTS = 64;
export const MAX_PROXY_ALLOWED_HEADERS = 16;
const MAX_PROXY_HEADER_NAME_LENGTH = 128;

/** The headers a value may be placed in when its config doesn't list any. */
export const DEFAULT_PROXY_ALLOWED_HEADERS = ["authorization", "x-api-key"];

// The proxy always refuses placeholders in these, so allowing them would never work.
const RESERVED_PROXY_HEADERS = new Set([
  "connection",
  "content-length",
  "expect",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via",
]);

/** Whether a lowercase header name can hold a Secret Proxy value. */
export function isAllowedProxyHeader(name: string): boolean {
  return (
    name.length <= MAX_PROXY_HEADER_NAME_LENGTH &&
    /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name) &&
    !RESERVED_PROXY_HEADERS.has(name) &&
    !name.startsWith("x-trigger-") &&
    !name.startsWith("x-forwarded-")
  );
}
