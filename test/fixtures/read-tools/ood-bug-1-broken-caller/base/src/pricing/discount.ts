export type AccountTier = "standard" | "vip";

export function applyDiscount(amount: number, tier: AccountTier): number {
  if (amount <= 0) return 0;
  if (tier === "vip") {
    return Math.round(amount * 15) / 100;
  }
  return 0;
}
