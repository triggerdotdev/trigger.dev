import { RateLimitSection, type RateLimitWrapperProps } from "./RateLimitSection";

export const BUFFER_RATE_LIMIT_INTENT = "set-buffer-rate-limit";
export const BUFFER_RATE_LIMIT_SAVED_VALUE = "buffer-rate-limit";

export function BufferRateLimitSection(props: RateLimitWrapperProps) {
  return (
    <RateLimitSection
      title="Buffered tasks ingest rate limit"
      intent={BUFFER_RATE_LIMIT_INTENT}
      {...props}
    />
  );
}
