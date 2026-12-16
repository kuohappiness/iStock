// 價格的換算、升降單位與漲跌停（docs/plans/core-formats.md 1.2）。價格一律是整數：實際價格 × 10^priceDecimals。
// 升降單位與漲跌停照證交所的規定：〈集中市場交易制度介紹〉的升降單位表與漲跌停價格計算範例
// （https://www.twse.com.tw/zh/products/system/trading.html，營業細則第 62、63 條，2026-11-30 讀）。
import type { Warning } from './types.ts';

/** 一段價格區間的升降單位：price >= from 時用 tick（都是整數，小數位數 2，也就是「分」）。 */
interface Band { from: number; tick: number }
export interface TickRule { name: string; decimals: number; bands: readonly Band[] }

/**
 * 升降單位的規則表。
 * - tw-stock（股票）：未滿 10 元 0.01、10～50 元 0.05、50～100 元 0.1、100～500 元 0.5、500～1000 元 1、1000 元以上 5。
 *   證交所董事會通過把 1000 元以上改成 1 元，待主管機關核定（2026 年的報導寫預計 2027 年 7 月）：生效時改這張表，交易日之前的照舊表。
 * - tw-etf（ETF、受益證券）：未滿 50 元 0.01、50 元以上 0.05。
 * - tw-index（指數，D-011）：一律 0.01 點；指數沒有漲跌停，limitPrices 不用在指數上。
 */
export const TICK_RULES: Readonly<Record<string, TickRule>> = {
  'tw-stock': {
    name: 'tw-stock', decimals: 2,
    bands: [{ from: 0, tick: 1 }, { from: 1000, tick: 5 }, { from: 5000, tick: 10 }, { from: 10000, tick: 50 }, { from: 50000, tick: 100 }, { from: 100000, tick: 500 }],
  },
  'tw-etf': {
    name: 'tw-etf', decimals: 2,
    bands: [{ from: 0, tick: 1 }, { from: 5000, tick: 5 }],
  },
  'tw-index': {
    name: 'tw-index', decimals: 2,
    bands: [{ from: 0, tick: 1 }],
  },
};

export function tickRule(name: string): TickRule {
  const rule = TICK_RULES[name];
  if (!rule) throw new Error(`不認得的升降單位規則：${name}`);
  return rule;
}

/** price 所在區間的升降單位（剛好在分界上的，用上面那一段：10.00 元的升降單位是 0.05）。 */
export function tickSize(rule: TickRule, price: number): number {
  let tick = rule.bands[0]!.tick;
  for (const band of rule.bands) if (price >= band.from) tick = band.tick;
  return tick;
}

export const isOnTick = (rule: TickRule, price: number): boolean => Number.isSafeInteger(price) && price > 0 && price % tickSize(rule, price) === 0;

/** 往上（n > 0）或往下走 n 個升降單位；跨過區間的分界時，每一步用那一步所在區間的升降單位。往下最低到 1 個最小單位。 */
export function addTicks(rule: TickRule, price: number, n: number): number {
  let p = price;
  for (let i = 0; i < n; i++) p += tickSize(rule, p);
  for (let i = 0; i > n && p > 1; i--) p -= tickSize(rule, p - 1);
  return p;
}

/** 調到升降單位上：down 往下、up 往上（price 本身在上面就不動）。 */
export function roundToTick(rule: TickRule, price: number, direction: 'down' | 'up'): number {
  const tick = tickSize(rule, price);
  const rest = price % tick;
  if (rest === 0) return price;
  return direction === 'down' ? price - rest : price - rest + tick;
}

/**
 * 漲跌停價：參考價 × (1 ± pct%)，再調到那個價格的升降單位上，而且不能超過幅度：漲停往下調、跌停往上調
 * （證交所的例子：參考價 40.60 元，44.66 調成 44.65，36.54 調成 36.55）。
 * 換算後的幅度未滿一個最小單位時以一個最小單位計，跌停最低到一個最小單位（同一頁的註 1）。用整數算，沒有小數的誤差。
 */
export function limitPrices(rule: TickRule, reference: number, pct = 10): { limitUp: number; limitDown: number } {
  // 先算到「分 × 100」：reference × (100 ± pct) 是整數，除以 100 才是價格。
  const upTimes100 = reference * (100 + pct);
  const downTimes100 = reference * (100 - pct);
  const upTick = tickSize(rule, Math.floor(upTimes100 / 100));
  const downTick = tickSize(rule, Math.floor(downTimes100 / 100));
  let limitUp = Math.floor(upTimes100 / (100 * upTick)) * upTick;
  let limitDown = Math.ceil(downTimes100 / (100 * downTick)) * downTick;
  if (limitUp <= reference) limitUp = reference + 1;
  if (limitDown >= reference) limitDown = reference - 1;
  if (limitDown < 1) limitDown = 1;
  return { limitUp, limitDown };
}

export interface PriceResult {
  /** 換好的整數價格；沒有價格（空的、0、負的、不是數字）時沒有這個欄位。 */
  value?: number;
  warnings: Warning[];
}

/**
 * 把來源的價格換成整數。文字（永豐的即時推播，例如 "48.35"）逐字換算，沒有誤差；小數（快照、歷史 K）四捨五入到小數位數。
 * 來源用 0 代表「沒有價格」，所以 0 也當成沒有價格（不然會被當成跌到 0 元）。小數位數比規定多、而且不是 0 的，四捨五入並警告。
 */
export function parsePrice(input: string | number | null | undefined, decimals: number): PriceResult {
  const warnings: Warning[] = [];
  if (input === null || input === undefined || input === '') return { warnings };
  if (typeof input === 'string') {
    const m = /^\s*(\d+)(?:\.(\d+))?\s*$/.exec(input);
    if (!m) return { warnings: [{ code: 'price.invalid', message: `價格不是數字：${JSON.stringify(input.slice(0, 20))}` }] };
    const frac = m[2] ?? '';
    const kept = frac.slice(0, decimals).padEnd(decimals, '0');
    const dropped = frac.slice(decimals);
    let value = Number(m[1]!) * 10 ** decimals + Number(kept);
    if (/[^0]/.test(dropped)) {
      if (dropped[0]! >= '5') value += 1;
      warnings.push({ code: 'price.precision', message: `價格的小數位數超過 ${decimals} 位，已四捨五入：${input}` });
    }
    if (!Number.isSafeInteger(value)) return { warnings: [{ code: 'price.invalid', message: '價格超出範圍' }] };
    return value === 0 ? { warnings } : { value, warnings };
  }
  if (!Number.isFinite(input) || input < 0) return { warnings: [{ code: 'price.invalid', message: `價格不是有效的數字：${input}` }] };
  if (input === 0) return { warnings };
  // 先取 15 位有效數字，去掉小數乘法的誤差（48.35 × 100 = 4834.999…），再四捨五入。
  const scaled = Number((input * 10 ** decimals).toPrecision(15));
  const value = Math.round(scaled);
  if (Math.abs(scaled - value) > 1e-9) warnings.push({ code: 'price.precision', message: `價格的小數位數超過 ${decimals} 位，已四捨五入：${input}` });
  return { value, warnings };
}

/** parsePrice 之後再檢查有沒有落在升降單位上；沒落在上面就記一筆警告（代表來源的資料或換算有問題），價格照樣回傳。 */
export function normalizePrice(input: string | number | null | undefined, rule: TickRule): PriceResult {
  const result = parsePrice(input, rule.decimals);
  if (result.value !== undefined && !isOnTick(rule, result.value)) {
    result.warnings.push({ code: 'price.offTick', message: `價格不在升降單位上（${rule.name}）：${formatPrice(result.value, rule.decimals)}` });
  }
  return result;
}

/** 整數價格寫回文字，例如 4835 → "48.35"。 */
export function formatPrice(value: number, decimals: number): string {
  if (decimals === 0) return String(value);
  const sign = value < 0 ? '-' : '';
  const digits = String(Math.abs(value)).padStart(decimals + 1, '0');
  return `${sign}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}
