import { applyDiscount } from "./discount.js";

export function testStandardDiscount(): boolean {
  return applyDiscount(100, "standard") === 0;
}

export function testVipDiscount(): boolean {
  return applyDiscount(100, "vip") === 15;
}
