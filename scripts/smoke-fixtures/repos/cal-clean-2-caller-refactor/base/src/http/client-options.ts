import { resolveRequestDeadline } from "../config/timeout-parser.js";

export interface HttpClientConfig {
  timeoutMs?: string | number;
  retries: number;
}

export function buildRequestOptions(
  nowMs: number,
  config: HttpClientConfig,
): { deadlineMs: number; retries: number } {
  return {
    deadlineMs: resolveRequestDeadline(nowMs, config.timeoutMs),
    retries: config.retries,
  };
}
