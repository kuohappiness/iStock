// 週 K、月 K 與還原權息（docs/tasks/skeleton.md 5b、docs/plans/core-formats.md 2.10），伺服器與裝置共用。
//
// - 週 K、月 K 由日 K 合：一週是交易所時區的週一到週日，一月是那個月；start 與 tradingDay 是期間裡第一個交易日的。
//   伺服器只存 1 分 K 與日 K；週、月在裝置上合，形成中的日 K 一改，這一週、這個月的那一根跟著改（重合一次就好）。
// - 還原權息（💡 往前還原）：最新的價格不動，以前的開高低收乘上還原因子。每個事件的因子是「那一天的參考價 ÷ 前一個有成交的
//   交易日的收盤價」；一根日 K 乘上在它之後的每個事件的因子（事件當天那一根不乘自己的）。量與成交值不調。
//   乘的順序固定：從最新的事件往前一個一個乘進累積的因子，每根日 K 的價格乘那個累積的因子一次（裝置與 Node 算出逐位元相同的數字）。
// - 還原的週 K、月 K 由還原過的日 K 合，不是把原始的週 K 乘因子：除息在週三的那一週，週一、週二和週三以後的因子不同。
// - 還原後的價格不在升降單位上：留著 Float64（價格的單位和原始的一樣，是實際價格 × 10^priceDecimals），顯示時才四捨五入。
import type { Bar, CorporateAction, TradingDay } from './types.ts';
import { addDays, weekday } from './time.ts';

/** 這一天屬於哪一週（那一週星期一的日期）或哪個月（YYYY-MM）。 */
export function periodKey(day: TradingDay, unit: 'w' | 'mo'): string {
  if (unit === 'mo') return day.slice(0, 7);
  // weekday：0 是星期日。星期日算前一週（週一到週日）。
  const w = weekday(day);
  return addDays(day, w === 0 ? -6 : 1 - w);
}

/**
 * 日 K 合成週 K（1w）或月 K（1mo）。輸入是同一檔、照時間排好、不重複的日 K（可以是還原過的）；
 * 輸出的 final 是「每一根都收完」，turnover 只有每一根都有時才放，adjusted 跟著輸入。
 */
export function mergeDailyBars(bars: readonly Bar[], interval: '1w' | '1mo'): Bar[] {
  const unit = interval === '1w' ? 'w' : 'mo';
  const out: Bar[] = [];
  let current: Bar | undefined;
  let key: string | undefined;
  let turnoverOk = true;
  let lastDay = '';
  const finish = () => {
    if (!current) return;
    if (!turnoverOk) delete current.turnover;
    out.push(current);
  };
  for (const bar of bars) {
    if (bar.interval !== '1d') throw new Error('只合併日 K');
    if (bar.tradingDay <= lastDay) throw new Error('日 K 要照時間排好、不重複');
    lastDay = bar.tradingDay;
    const k = periodKey(bar.tradingDay, unit);
    if (current && (k !== key || current.instrument !== bar.instrument)) { finish(); current = undefined; }
    if (!current) {
      key = k;
      turnoverOk = bar.turnover !== undefined;
      current = { ...bar, interval };
      continue;
    }
    current.high = Math.max(current.high, bar.high);
    current.low = Math.min(current.low, bar.low);
    current.close = bar.close;
    current.volume += bar.volume;
    if (bar.turnover === undefined) turnoverOk = false;
    else current.turnover = (current.turnover ?? 0) + bar.turnover;
    current.final = current.final && bar.final;
    current.ts = Math.max(current.ts, bar.ts);
  }
  finish();
  return out;
}

/** 一個事件的還原因子；資料不合理（不是正數）時回 undefined，那個事件不用。 */
export function adjustmentFactor(action: Pick<CorporateAction, 'prevClose' | 'referencePrice'>): number | undefined {
  const { prevClose, referencePrice } = action;
  if (!(prevClose > 0) || !(referencePrice > 0) || !Number.isFinite(prevClose) || !Number.isFinite(referencePrice)) return undefined;
  return referencePrice / prevClose;
}

/**
 * 每根日 K 要乘的累積因子（和 bars 一樣長）。bars 照時間排好；事件的順序不拘，同一天有兩筆的只用第一筆（草案：同一檔同一天只留一筆）。
 */
export function cumulativeFactors(bars: readonly Pick<Bar, 'tradingDay'>[], actions: readonly Pick<CorporateAction, 'tradingDay' | 'prevClose' | 'referencePrice'>[]): Float64Array {
  const events = factorEvents(actions);
  const out = new Float64Array(bars.length);
  let cum = 1;
  let next = 0;
  for (let i = bars.length - 1; i >= 0; i--) {
    const day = bars[i]!.tradingDay;
    // 在這根之後（日期大於它）的事件都乘進去：事件照日期由新到舊。
    while (next < events.length && events[next]![0] > day) { cum *= events[next]![1]; next++; }
    out[i] = cum;
  }
  return out;
}

/** 用得到的事件（同一天只用第一筆、因子不合理的不用），照日期由新到舊：[那一天, 因子]。 */
function factorEvents(actions: readonly Pick<CorporateAction, 'tradingDay' | 'prevClose' | 'referencePrice'>[]): [TradingDay, number][] {
  const byDay = new Map<TradingDay, number>();
  for (const action of actions) {
    if (byDay.has(action.tradingDay)) continue;
    const factor = adjustmentFactor(action);
    if (factor !== undefined) byDay.set(action.tradingDay, factor);
  }
  return [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
}

/** 某一天的日 K 要乘的累積因子（cumulativeFactors 的一根），不用整串日 K：畫線把錨點換到還原圖時用。 */
export interface FactorTable {
  /** 有事件的日子，由新到舊。 */
  readonly days: readonly TradingDay[];
  /** 那一天的日 K 要乘的累積因子（在它之後的事件全部乘進去）；和 cumulativeFactors 逐位元相同。 */
  factorFor(day: TradingDay): number;
}

export function factorTable(actions: readonly Pick<CorporateAction, 'tradingDay' | 'prevClose' | 'referencePrice'>[]): FactorTable {
  const events = factorEvents(actions);
  // products[k]：最新的 k 個事件依序乘起來（和 cumulativeFactors 同一個順序，所以位元相同）
  const products = [1];
  for (const [, factor] of events) products.push(products[products.length - 1]! * factor);
  const days = events.map(([day]) => day);
  return {
    days,
    factorFor(day) {
      // 日期大於 day 的事件有幾個：days 由新到舊，二分找第一個 ≤ day 的位置
      let lo = 0;
      let hi = days.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (days[mid]! > day) lo = mid + 1;
        else hi = mid;
      }
      return products[lo]!;
    },
  };
}

/**
 * 還原過的日 K：開高低收乘上累積因子，量與成交值不變，adjusted 是 true。因子是 1 的那幾根（最後一個事件當天與以後）價格不變。
 */
export function adjustDailyBars(bars: readonly Bar[], actions: readonly Pick<CorporateAction, 'tradingDay' | 'prevClose' | 'referencePrice'>[]): Bar[] {
  const factors = cumulativeFactors(bars, actions);
  return bars.map((bar, i) => {
    const f = factors[i]!;
    if (bar.interval !== '1d') throw new Error('只還原日 K');
    if (f === 1) return { ...bar, adjusted: true };
    return { ...bar, open: bar.open * f, high: bar.high * f, low: bar.low * f, close: bar.close * f, adjusted: true };
  });
}
