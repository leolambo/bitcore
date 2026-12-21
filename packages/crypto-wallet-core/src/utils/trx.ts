/** The largest TRC-20 amount: uint256 */
export const MAX_UINT256 = 2n ** 256n - 1n;
// A uint256 in decimal has at most 78 digits
const MAX_UINT256_DIGITS = MAX_UINT256.toString().length;
// Unsigned decimal digits only: no sign, space, exponent, fraction or prefix
const DECIMAL_DIGITS = /^[0-9]+$/;

/**
 * A TRC-20 amount in base units, exactly: a positive uint256 given as a bigint, a safe integer, or plain decimal
 * digits without leading zeros. undefined for anything else, so callers refuse rather than round or guess.
 */
export function parseTokenAmount(amount: unknown): bigint | undefined {
  let value: bigint | undefined;
  if (typeof amount === 'bigint') {
    value = amount;
  } else if (Number.isSafeInteger(amount)) {
    value = BigInt(amount as number);
  } else if (typeof amount === 'string' && DECIMAL_DIGITS.test(amount) && !amount.startsWith('0') && amount.length <= MAX_UINT256_DIGITS) {
    value = BigInt(amount);
  }
  return value !== undefined && value > 0n && value <= MAX_UINT256 ? value : undefined;
}
