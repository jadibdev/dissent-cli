const MAX_RETRY_AFTER_MS = 60_000;
const DIGITS_ONLY = /^\d+$/;

/**
 * Parses an HTTP Retry-After header (seconds) into a bounded millisecond delay.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  fallbackMs = 2000,
): number {
  if (!headerValue) {
    return fallbackMs;
  }
  const trimmed = headerValue.trim();
  if (!DIGITS_ONLY.test(trimmed)) {
    return fallbackMs;
  }
  const seconds = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    return fallbackMs;
  }
  return Math.min(MAX_RETRY_AFTER_MS, seconds * 1000);
}
