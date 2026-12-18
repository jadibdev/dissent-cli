export const DEFAULT_RETRY_LIMIT = 3;

export type RetryDecision = "retry" | "rate_limit" | "fail";

export function classifyHttpStatus(statusCode: number): RetryDecision {
  if (statusCode === 429) {
    return "rate_limit";
  }
  if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
    return "retry";
  }
  return "fail";
}
