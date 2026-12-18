export const DEFAULT_RETRY_LIMIT = 5;

export type RetryDecision = "retry" | "rate_limit" | "fail";

export function classifyHttpStatus(statusCode: number): RetryDecision {
  if (statusCode === 429 || statusCode === 502 || statusCode === 504) {
    return "retry";
  }
  if (statusCode === 503) {
    return "fail";
  }
  return "fail";
}
