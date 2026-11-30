// 模擬行情的商品與交易日（docs/plans/core-formats.md 第 5 節、docs/tasks/skeleton.md 第 1 段）。
// 代號全是自編的，放在自己的 SIM 市場：假資料永遠不會被當成真的股票。
import { addDays, daysBetween, tickRule, weekday } from '@istock/sdk';
import type { InstrumentId, TickRule, TradingDay } from '@istock/sdk';
import { rngFor } from './random.ts';

/** 歷史從這天開始（星期一）。 */
export const FIRST_DAY: TradingDay = '2024-01-01';

export interface SimInstrument {
  /** 從 1 起的序號。 */
  index: number;
  id: InstrumentId;
  symbol: string;
  name: string;
  kind: 'stock' | 'etf';
  tickRuleName: 'tw-stock' | 'tw-etf';
  rule: TickRule;
  /** 2024-01-01 的參考價。 */
  basePrice: number;
  /** 成交很少的（每分鐘 0～3 筆）。 */
  thin: boolean;
}

const DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
const UNITS = ['', '十', '百', '千'];

/** 1～9999 寫成中文數字：1 → 一、12 → 十二、105 → 一百零五、2000 → 二千。 */
export function chineseNumber(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 9999) throw new Error(`只寫 1～9999：${n}`);
  const digits = String(n).split('').map(Number);
  let out = '';
  let zero = false;
  digits.forEach((d, i) => {
    const unit = UNITS[digits.length - 1 - i]!;
    if (d === 0) { zero = out !== ''; return; }
    if (zero) { out += '零'; zero = false; }
    out += (d === 1 && unit === '十' && out === '' ? '' : DIGITS[d]) + unit;
  });
  return out;
}

/** 第 index 檔的代號：A001～A999、B001～B999、C001……（每個字母 999 檔）。 */
export function simSymbol(index: number): string {
  const letter = String.fromCharCode(65 + Math.floor((index - 1) / 999));
  return `${letter}${String(((index - 1) % 999) + 1).padStart(3, '0')}`;
}

/** 價格的級距與機率（百分比）：讓參考價分佈在每一段升降單位上。 */
const STOCK_BANDS: [from: number, to: number, weight: number][] = [
  [500, 1000, 10], [1000, 5000, 35], [5000, 10000, 20], [10000, 50000, 25], [50000, 100000, 6], [100000, 200000, 4],
];

export function buildUniverse(seed: number, count: number): SimInstrument[] {
  if (!Number.isInteger(count) || count < 1 || count > 9999) throw new Error(`模擬的商品數要在 1～9999：${count}`);
  const out: SimInstrument[] = [];
  for (let index = 1; index <= count; index++) {
    const symbol = simSymbol(index);
    // 💡 每 100 檔有一檔是 ETF（2,000 檔裡 20 檔）。
    const kind = index % 100 === 0 ? 'etf' : 'stock';
    const tickRuleName = kind === 'etf' ? 'tw-etf' : 'tw-stock';
    const rule = tickRule(tickRuleName);
    const r = rngFor(seed, symbol, 'base');
    let price: number;
    if (kind === 'etf') price = r.range(1500, 15000);
    else {
      let pick = r.int(100);
      let band = STOCK_BANDS[0]!;
      for (const b of STOCK_BANDS) { if (pick < b[2]) { band = b; break; } pick -= b[2]; }
      price = r.range(band[0], band[1] - 1);
    }
    const tick = rule.bands.reduce((t, b) => (price >= b.from ? b.tick : t), 1);
    price -= price % tick;
    out.push({
      index, id: `SIM:${symbol}`, symbol, name: `模擬${chineseNumber(index)}號`, kind, tickRuleName, rule, basePrice: price,
      thin: r.int(10) === 0,
    });
  }
  return out;
}

// ── 交易日：模擬行情只看星期一到五（休市日的表在第 3 段）────────────────

export const isSimTradingDay = (day: TradingDay): boolean => day >= FIRST_DAY && weekday(day) >= 1 && weekday(day) <= 5;

/** 從 2024-01-01 起第幾個交易日（0 起）；不是交易日時丟出錯誤。 */
export function tradingOrdinal(day: TradingDay): number {
  if (!isSimTradingDay(day)) throw new Error(`不是模擬行情的交易日：${day}`);
  const d = daysBetween(FIRST_DAY, day);
  return Math.floor(d / 7) * 5 + (d % 7);
}

export const dayFromOrdinal = (ordinal: number): TradingDay => addDays(FIRST_DAY, Math.floor(ordinal / 5) * 7 + (ordinal % 5));

/** day 當天（是交易日的話）或之後的第一個交易日。 */
export function tradingDayOnOrAfter(day: TradingDay): TradingDay {
  let d = day < FIRST_DAY ? FIRST_DAY : day;
  while (!isSimTradingDay(d)) d = addDays(d, 1);
  return d;
}
