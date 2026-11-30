// 模擬行情的亂數：自己寫、只用 32 位元的整數運算（Math.imul、位移、取餘數），不用 Math.random、Math.exp、Math.log
// 這類各家引擎可能算得不一樣的函式：同一個種子在任何電腦、任何 Node 版本產生一樣的資料（docs/tasks/skeleton.md 第 1 段）。

/** 把幾個值雜湊成一個 32 位元的整數（FNV-1a，再打散一次）。 */
export function hash32(...parts: readonly (string | number)[]): number {
  let h = 0x811c9dc5;
  for (const part of parts) {
    const text = typeof part === 'number' ? `#${part}` : `:${part}`;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0xff;
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export interface Rng {
  /** 0 到 2^32 − 1 的整數。 */
  next(): number;
  /** 0 到 n − 1 的整數（n 最大 2^32）。 */
  int(n: number): number;
  /** min 到 max（含）的整數。 */
  range(min: number, max: number): number;
  /** num / den 的機率是 true。 */
  chance(num: number, den: number): boolean;
}

/** mulberry32：小、快、只用整數運算的亂數產生器。 */
export function makeRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const int = (n: number) => (n <= 1 ? 0 : next() % n);
  return { next, int, range: (min, max) => min + int(max - min + 1), chance: (num, den) => int(den) < num };
}

/** 由幾個值決定的亂數產生器，例如 rngFor(seed, 'A001', '2026-12-01', 'minute', 37)。 */
export const rngFor = (...parts: readonly (string | number)[]): Rng => makeRng(hash32(...parts));
