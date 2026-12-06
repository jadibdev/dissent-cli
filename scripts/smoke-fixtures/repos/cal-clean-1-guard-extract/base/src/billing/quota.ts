export interface QuotaUsage {
  usedTokens: number;
  limitTokens: number;
}

export function computeRemainingQuota(usage: QuotaUsage): {
  remainingTokens: number;
  exhausted: boolean;
  utilizationRatio: number;
} {
  const used = Math.max(0, Math.floor(usage.usedTokens));
  const limit = Math.max(0, Math.floor(usage.limitTokens));
  if (limit === 0) {
    return { remainingTokens: 0, exhausted: true, utilizationRatio: 1 };
  }
  const remainingTokens = Math.max(0, limit - used);
  return {
    remainingTokens,
    exhausted: remainingTokens === 0,
    utilizationRatio: Math.min(1, Number((used / limit).toFixed(4))),
  };
}
