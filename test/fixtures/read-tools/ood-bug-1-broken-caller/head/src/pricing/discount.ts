export type AccountTier = "standard" | "vip";

export interface DiscountResult {
  total: number;
  applied: boolean;
}

export function applyDiscount(amount: number, tier: AccountTier): DiscountResult {
  if (amount <= 0 || tier !== "vip") {
    return { total: Math.max(0, amount), applied: false };
  }
  const discounted = Math.round(amount * 85) / 100;
  return { total: discounted, applied: true };
}
