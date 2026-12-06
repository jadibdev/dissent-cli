import { parseRetryAfterMs } from "./retry-header.js";

export function nextBackoffDelayMs(
  headers: Record<string, string | undefined>,
  attempt: number,
): number {
  const baseDelayMs = Math.min(30_000, 1000 * Math.pow(2, Math.max(0, attempt)));
  return parseRetryAfterMs(headers["retry-after"], baseDelayMs);
}
