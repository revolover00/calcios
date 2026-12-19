import { describe, expect, it } from 'vitest';
import { evaluateBaseN } from './basen';

describe('BASE-N signed 32-bit boundaries', () => {
  it('accepts the minimum signed DEC value when its magnitude is parenthesized under unary negation', () => {
    expect(evaluateBaseN('-(2147483648)', 'DEC', 0n)).toBe(-2147483648n);
    expect(evaluateBaseN('Neg((2147483648))', 'DEC', 0n)).toBe(-2147483648n);
    expect(() => evaluateBaseN('(2147483648)', 'DEC', 0n)).toThrow(/32-bit|overflow/i);
  });
});
