import { applyDiscount } from "./discount.js";

export function testStandardDiscount(): boolean {
  const res = applyDiscount(100, "standard");
  return res.total === 100 && res.applied === false;
}

export function testVipDiscount(): boolean {
  const res = applyDiscount(100, "vip");
  return res.total === 85 && res.applied === true;
}
