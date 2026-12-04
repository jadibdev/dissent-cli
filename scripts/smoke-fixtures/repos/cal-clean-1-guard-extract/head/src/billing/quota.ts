export interface QuotaUsage {
  usedTokens: number;
  limitTokens: number;
}

export function normalizeTokenCount(raw: number): number {
  if (!Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.floor(raw);
}

export function computeRemainingQuota(usage: QuotaUsage): {
  remainingTokens: number;
  exhausted: boolean;
  utilizationRatio: number;
} {
  const used = normalizeTokenCount(usage.usedTokens);
  const limit = normalizeTokenCount(usage.limitTokens);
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
