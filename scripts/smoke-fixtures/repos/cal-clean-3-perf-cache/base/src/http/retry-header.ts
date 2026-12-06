/**
 * Parses an HTTP Retry-After header (seconds) into a millisecond delay.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  fallbackMs = 2000,
): number {
  if (!headerValue) {
    return fallbackMs;
  }
  const trimmed = headerValue.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallbackMs;
  }
  const seconds = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(seconds) || seconds < 0) {
    return fallbackMs;
  }
  return seconds * 1000;
}
