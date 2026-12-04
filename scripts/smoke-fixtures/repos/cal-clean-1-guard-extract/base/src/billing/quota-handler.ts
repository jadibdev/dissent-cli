import { computeRemainingQuota, type QuotaUsage } from "./quota.js";

export interface QuotaCheckResult {
  allowed: boolean;
  remainingTokens: number;
  utilizationRatio: number;
}

export function evaluateTenantQuota(usage: QuotaUsage): QuotaCheckResult {
  const status = computeRemainingQuota(usage);
  return {
    allowed: !status.exhausted,
    remainingTokens: status.remainingTokens,
    utilizationRatio: status.utilizationRatio,
  };
}
