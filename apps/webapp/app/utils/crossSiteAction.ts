/**
 * Remix refuses a document POST whose Origin isn't this host by throwing, and answers 500. That is
 * a refusal, not a fault: `handleError` marks it so the response goes out as 403 and Sentry
 * doesn't hear of it. Matches the two messages `throwIfPotentialCSRFAttack` throws.
 */
export function isCrossSiteActionRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.endsWith(
      "header does not match `origin` header from a forwarded action request. Aborting the action."
    ) || error.message.startsWith("`x-forwarded-host` or `host` headers are not provided.")
  );
}
