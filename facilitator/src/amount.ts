// Amounts are integer atomic units in a branded type (AGENT.md §8): no floats, no bare numbers.
// For CCD the atomic unit is the microCCD (6 decimals).

export type Atomic = bigint & { readonly __brand: 'Atomic' };

/** Accepts a non-negative bigint or a canonical decimal string ("0", "42"; no sign, no leading zeros). */
export function atomic(value: bigint | string): Atomic {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error('amount must not be negative');
    return value as Atomic;
  }
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,38})$/.test(value)) throw new Error('amount must be a canonical decimal string');
  return BigInt(value) as Atomic;
}

/** An exact fraction, as the chain reports its exchange rates. */
export type Ratio = { numerator: bigint; denominator: bigint };

/** ceil(a / b) for non-negative a and positive b. */
export function ceilDiv(a: bigint, b: bigint): bigint {
  if (a < 0n || b <= 0n) throw new Error('ceilDiv needs a >= 0 and b > 0');
  return (a + b - 1n) / b;
}
