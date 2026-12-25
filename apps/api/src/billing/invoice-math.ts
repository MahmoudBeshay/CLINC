/**
 * Pure invoice money math — integer centimes (EGP 0.01 units) and integer bps
 * (tax rate in 1/100th of a percent) only. No NestJS, no Prisma, no I/O.
 *
 * Money invariants:
 * - All amounts are integer centimes; all rates are integer bps.
 * - subtotalC is GROSS (sum of qty * unitPriceC, before any discount).
 * - discountC is item discounts + invoice-level discount combined.
 * - netC = subtotalC - discountC (post-discount, pre-tax).
 * - totalC = Math.round((netC * (10000 + taxRateBps)) / 10000) — the pinned
 *   rounding formula from the Phase 3 task brief (integer product, one division).
 * - Every rejection throws an Error whose message contains a stable substring:
 *   no_items | invalid_qty | invalid_price | invalid_discount |
 *   discount_exceeds_subtotal | amount_not_2dp | tax_rate_not_2dp.
 *   Task 5's API tests match on these substrings.
 */

export interface ItemC { qty: number; unitPriceC: number; discountC: number }
export interface TotalsC { subtotalC: number; discountC: number; totalC: number; netC: number }

/** Item net = qty*unit - item discount. */
export function itemNetC(i: ItemC): number {
  return i.qty * i.unitPriceC - i.discountC;
}

export function computeTotals(items: ItemC[], invoiceDiscountC: number, taxRateBps: number): TotalsC {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('no_items: invoice requires at least one line item');
  }
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
    throw new Error('invalid_tax_rate: taxRateBps must be an integer between 0 and 10000');
  }

  let subtotalC = 0; // gross, before any discount
  let itemDiscountC = 0;

  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty < 1 || item.qty > 1000) {
      throw new Error('invalid_qty: qty must be an integer between 1 and 1000');
    }
    if (!Number.isInteger(item.unitPriceC) || item.unitPriceC < 0) {
      throw new Error('invalid_price: unitPriceC must be a non-negative integer (centimes)');
    }
    if (!Number.isInteger(item.discountC) || item.discountC < 0) {
      throw new Error('invalid_discount: discountC must be a non-negative integer (centimes)');
    }
    const itemGrossC = item.qty * item.unitPriceC;
    if (item.discountC > itemGrossC) {
      throw new Error('invalid_discount: item discount exceeds the item gross');
    }
    subtotalC += itemGrossC;
    itemDiscountC += item.discountC;
  }

  if (!Number.isInteger(invoiceDiscountC) || invoiceDiscountC < 0) {
    throw new Error('invalid_discount: invoice discount must be a non-negative integer (centimes)');
  }
  // Per-invoice check is pinned by the brief; the combined check additionally
  // guarantees discounts can never drive the taxable base below zero.
  if (invoiceDiscountC > subtotalC || itemDiscountC + invoiceDiscountC > subtotalC) {
    throw new Error('discount_exceeds_subtotal: discounts cannot exceed the gross subtotal');
  }

  const discountC = itemDiscountC + invoiceDiscountC;
  const netC = subtotalC - discountC;
  const totalC = Math.round((netC * (10000 + taxRateBps)) / 10000);
  return { subtotalC, discountC, totalC, netC };
}

/** EGP centimes -> 2-dp decimal string ("114.00"); rounds half away from zero is unnecessary (ints). */
export function centsToDecimal(c: number): string {
  if (!Number.isInteger(c)) {
    throw new Error('cents_not_integer: expected integer centimes');
  }
  const sign = c < 0 ? '-' : '';
  let a = BigInt(c);
  if (a < 0n) a = -a;
  const units = a / 100n;
  const frac = a % 100n;
  return `${sign}${units}.${frac.toString().padStart(2, '0')}`;
}

/**
 * Expand a JS number's string form to a plain decimal string,
 * unwrapping exponential notation ("1e-7" -> "0.0000001", "1.5E+3" -> "1500").
 */
function toPlainDecimalString(value: string | number): string {
  const s = String(value);
  if (!s.includes('e') && !s.includes('E')) return s;
  const negative = s.startsWith('-');
  const [mantissa, expPart] = s.replace('-', '').toLowerCase().split('e');
  const exp = Number(expPart);
  const dot = mantissa.indexOf('.');
  const digits = mantissa.replace('.', '');
  const intLen = dot === -1 ? mantissa.length : dot;
  const pointAt = intLen + exp;
  let out: string;
  if (pointAt <= 0) {
    out = `0.${'0'.repeat(-pointAt)}${digits}`;
  } else if (pointAt >= digits.length) {
    out = `${digits}${'0'.repeat(pointAt - digits.length)}`;
  } else {
    out = `${digits.slice(0, pointAt)}.${digits.slice(pointAt)}`;
  }
  return (negative ? '-' : '') + out;
}

/** 2-dp EGP number/Decimal -> integer centimes; throws 'amount_not_2dp' when value has >2 decimals. */
export function toCents(amount: number): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new Error('amount_not_2dp: expected a finite EGP amount');
  }
  const s = toPlainDecimalString(amount);
  const negative = s.startsWith('-');
  const body = negative ? s.slice(1) : s;
  const dot = body.indexOf('.');
  const intPart = dot === -1 ? body : body.slice(0, dot);
  const fracPart = dot === -1 ? '' : body.slice(dot + 1);
  if (fracPart.length > 2) {
    throw new Error(`amount_not_2dp: ${amount} has more than two decimal places`);
  }
  const padded = (fracPart + '00').slice(0, 2);
  const cents = Number(BigInt(intPart || '0') * 100n + BigInt(padded));
  return negative ? -cents : cents;
}

/** Branch taxRate Decimal -> integer bps (14.00 -> 1400); throws 'tax_rate_not_2dp' beyond 2 dp. */
export function taxRateToBps(taxRate: { toString(): string } | number): number {
  const s = toPlainDecimalString(typeof taxRate === 'number' ? taxRate : taxRate.toString());
  const negative = s.startsWith('-');
  const body = negative ? s.slice(1) : s;
  const dot = body.indexOf('.');
  const intPart = dot === -1 ? body : body.slice(0, dot);
  const fracPart = dot === -1 ? '' : body.slice(dot + 1);
  if (fracPart.length > 2) {
    throw new Error(`tax_rate_not_2dp: ${taxRate} has more than two decimal places`);
  }
  const padded = (fracPart + '00').slice(0, 2);
  const bps = Number(BigInt(intPart || '0') * 100n + BigInt(padded));
  return negative ? -bps : bps;
}
