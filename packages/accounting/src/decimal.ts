// 精確的小數：價格乘股數、倒推稅費都用整數算，不用浮點數加加減減（差一塊錢就對不平）。
// 券商給的是 JSON 的數字：JavaScript 印回最短的寫法（100.1 印成 "100.1"），照那個寫法讀，不會多出誤差。

/** 值是 n ÷ 10^s。 */
export interface Decimal { n: bigint; s: number }

export const ZERO: Decimal = { n: 0n, s: 0 };
const FORM = /^([-+]?)(\d+)(?:\.(\d+))?(?:e([-+]?\d{1,3}))?$/i;

/** 數字，或寫成文字的數字；其他的（空的、NaN、讀不懂的字）是 undefined。 */
export function toDecimal(value: unknown): Decimal | undefined {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const m = FORM.exec(text);
  if (!m) return undefined;
  const fraction = m[3] ?? '';
  const n = BigInt(m[2]! + fraction) * (m[1] === '-' ? -1n : 1n);
  const s = fraction.length - Number(m[4] ?? 0);
  return s >= 0 ? { n, s } : { n: n * 10n ** BigInt(-s), s: 0 };
}

const align = (a: Decimal, s: number): bigint => a.n * 10n ** BigInt(s - a.s);
export function add(a: Decimal, b: Decimal): Decimal {
  const s = Math.max(a.s, b.s);
  return { n: align(a, s) + align(b, s), s };
}
export const negate = (a: Decimal): Decimal => ({ n: -a.n, s: a.s });
export const subtract = (a: Decimal, b: Decimal): Decimal => add(a, negate(b));
export const times = (a: Decimal, count: number): Decimal => ({ n: a.n * BigInt(count), s: a.s });
export const sum = (list: readonly Decimal[]): Decimal => list.reduce(add, ZERO);
export const isNegative = (a: Decimal): boolean => a.n < 0n;
export const isZero = (a: Decimal): boolean => a.n === 0n;
/** a > b */
export const greater = (a: Decimal, b: Decimal): boolean => isNegative(subtract(b, a));

/** 整數的除法，四捨五入（剛好一半時往離 0 遠的那邊）。 */
export function divideRounded(n: bigint, by: bigint): bigint {
  const negative = n < 0n !== by < 0n;
  const [a, b] = [n < 0n ? -n : n, by < 0n ? -by : by];
  const q = (a * 2n + b) / (b * 2n);
  return negative ? -q : q;
}

/** 換成「乘上 10^decimals 的整數」，多的位數四捨五入；大到放不進 JavaScript 的安全整數就是 undefined。 */
export function toScaled(a: Decimal, decimals: number): number | undefined {
  const n = Number(a.s <= decimals ? align(a, decimals) : divideRounded(a.n, 10n ** BigInt(a.s - decimals)));
  return Number.isSafeInteger(n) ? n : undefined;
}

/** 比對用的寫法：同一個值只有一種寫法（1.50 和 1.5 一樣）。 */
export function canonical(a: Decimal): string {
  const { n, s } = trim(a);
  return s === 0 ? String(n) : `${n}e-${s}`;
}
/** 去掉後面多的 0；s 就是真的有幾位小數。 */
export function trim(a: Decimal): Decimal {
  let { n, s } = a;
  while (s > 0 && n % 10n === 0n) { n /= 10n; s--; }
  return { n, s };
}
