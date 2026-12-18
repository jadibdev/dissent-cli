import { classifyHttpStatus, DEFAULT_RETRY_LIMIT } from "./retry-policy.js";

export function verifyClientContract(): boolean {
  return (
    DEFAULT_RETRY_LIMIT === 3 &&
    classifyHttpStatus(503) === "retry" &&
    classifyHttpStatus(429) === "rate_limit"
  );
}
