import { applyDiscount, type AccountTier } from "../pricing/discount.js";

export interface InvoiceLine {
  unitPrice: number;
  quantity: number;
}

export function calculateAmountDue(lines: InvoiceLine[], tier: AccountTier): number {
  const subtotal = lines.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const discount = applyDiscount(subtotal, tier);
  return Math.max(0, subtotal - discount);
}
