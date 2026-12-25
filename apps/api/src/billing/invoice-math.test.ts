import { describe, it, expect } from 'vitest';
import { centsToDecimal, computeTotals, taxRateToBps, toCents } from './invoice-math';

describe('invoice-math (pure money math, integer centimes/bps)', () => {
  it('zero tax: totals are plain sums', () => {
    const t = computeTotals(
      [ { qty: 2, unitPriceC: 5000, discountC: 1000 }, { qty: 1, unitPriceC: 750, discountC: 0 } ],
      0, 0);
    expect(t.subtotalC).toBe(10000 + 750);      // gross 10750
    expect(t.totalC).toBe(10750 - 1000);        // item discount only
  });
  it('14% VAT (1400 bps) with invoice-level discount, rounding', () => {
    const t = computeTotals([ { qty: 1, unitPriceC: 10000, discountC: 0 } ], 1000, 1400);
    expect(t.netC).toBe(9000);
    expect(t.totalC).toBe(Math.round(9000 * 11400 / 10000)); // 10260
  });
  it('fractional-cent tax rounds: 3c at 1400bps -> 3c total', () => {
    const t = computeTotals([ { qty: 1, unitPriceC: 3, discountC: 0 } ], 0, 1400);
    expect(t.totalC).toBe(Math.round(3 * 11400 / 10000)); // 3
  });
  it('rejects empty items / bad qty / negative price', () => {
    expect(() => computeTotals([], 0, 0)).toThrow(/no_items/);
    expect(() => computeTotals([{ qty: 0, unitPriceC: 100, discountC: 0 }], 0, 0)).toThrow(/invalid_qty/);
    expect(() => computeTotals([{ qty: 2.5, unitPriceC: 100, discountC: 0 }], 0, 0)).toThrow(/invalid_qty/);
    expect(() => computeTotals([{ qty: 1, unitPriceC: -1, discountC: 0 }], 0, 0)).toThrow(/invalid_price/);
  });
  it('rejects item discount > item gross and invoice discount > subtotal', () => {
    expect(() => computeTotals([{ qty: 1, unitPriceC: 100, discountC: 101 }], 0, 0)).toThrow(/invalid_discount/);
    expect(() => computeTotals([{ qty: 1, unitPriceC: 100, discountC: 0 }], 101, 0)).toThrow(/discount_exceeds_subtotal/);
  });
  it('toCents: 2 dp ok, 3 dp rejected; centsToDecimal round-trips', () => {
    expect(toCents(50.5)).toBe(5050);
    expect(toCents(100)).toBe(10000);
    expect(() => toCents(1.005)).toThrow(/amount_not_2dp/);
    expect(centsToDecimal(10260)).toBe('102.60');
    expect(centsToDecimal(0)).toBe('0.00');
  });
  it('taxRateToBps: 14.00 -> 1400; 14.005 rejected', () => {
    expect(taxRateToBps('14.00')).toBe(1400);
    expect(taxRateToBps(0)).toBe(0);
    expect(() => taxRateToBps('14.005')).toThrow(/tax_rate_not_2dp/);
  });
});
