// 價格的換算、升降單位與漲跌停（docs/plans/core-formats.md 1.2）。價格一律是整數：實際價格 × 10^priceDecimals。
// 升降單位的表寫在市場模組（台股：modules/market-tw），這裡只照表算。漲跌停的算法照證交所的規定：〈集中市場交易制度介紹〉的
// 漲跌停價格計算範例（https://www.twse.com.tw/zh/products/system/trading.html，營業細則第 63 條，2026-11-30 讀）。
import type { TickRule } from './market.ts';
import type { Warning } from './types.ts';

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

/**
 * parsePrice 之後再檢查有沒有落在升降單位上；沒落在上面就記一筆警告（代表來源的資料或換算有問題），價格照樣回傳。
 * 規則寫了 offTick 的（美股），落在中間、小數位數比較多都是正常的，只四捨五入、不警告；四捨五入後是 0 的當成沒有價格。
 */
export function normalizePrice(input: string | number | null | undefined, rule: TickRule): PriceResult {
  const result = parsePrice(input, rule.decimals);
  if (rule.offTick) {
    const warnings = result.warnings.filter((w) => w.code !== 'price.precision');
    return result.value ? { value: result.value, warnings } : { warnings };
  }
  if (result.value !== undefined && !isOnTick(rule, result.value)) {
    result.warnings.push({ code: 'price.offTick', message: `價格不在升降單位上（${rule.name}）：${formatPrice(result.value, rule.decimals)}` });
  }
  return result;
}

/** 整數價格寫回文字，例如 4835 → "48.35"。小數超過 2 位的（美股存 4 位），第 3 位起後面的 0 不寫：6000000 → "600.00"、6000050 → "600.005"。 */
export function formatPrice(value: number, decimals: number): string {
  if (decimals === 0) return String(value);
  const sign = value < 0 ? '-' : '';
  const digits = String(Math.abs(value)).padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals);
  return `${sign}${digits.slice(0, -decimals)}.${fraction.slice(0, 2)}${fraction.slice(2).replace(/0+$/, '')}`;
}
