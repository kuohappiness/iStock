// 期貨一個交易日的累計（台指期第 3 段）：夜盤加日盤是同一天（D-010），來源的累計量與開高低在日盤開盤時會不會重新算 💡 還不知道
// （futures-probe 會看）。兩種都認得：後面那一段的累計比前面那一段最後的還小，就是重新算了，把前面的加回去：量與成交金額相加，
// 開盤價用最前面那一段的，最高最低取極值。
// 前面那一段的從推播或快照記；都沒看過（日盤開了才啟動）就照來源給的。
import type { MarketDays, Micros, TradingDay } from '@istock/sdk';

export interface Totals {
  volume: number;
  turnover: number | undefined;
  open?: number | undefined;
  high?: number | undefined;
  low?: number | undefined;
}
export interface DayTotals {
  /** 來源的累計換成整個交易日的；restarted 是這一段重新算過。 */
  add(ts: Micros, totals: Totals): Totals & { restarted: boolean };
}

const EMPTY: Totals = { volume: 0, turnover: undefined };
const pick = (of: (...values: number[]) => number, a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : of(a, b));
/** 前一段加後一段。 */
const plus = (a: Totals, b: Totals): Totals => ({
  volume: a.volume + b.volume,
  turnover: a.turnover === undefined && b.turnover === undefined ? undefined : (a.turnover ?? 0) + (b.turnover ?? 0),
  open: a.open, high: pick(Math.max, a.high, b.high), low: pick(Math.min, a.low, b.low),
});

export function createDayTotals(days: MarketDays): DayTotals {
  let day: TradingDay | undefined;
  /** 現在這一段（照開盤的時間分）與它最後的累計；前面幾段的合計。 */
  let start = -Infinity;
  let last = EMPTY;
  let before: Totals | undefined;
  return {
    add(ts, totals) {
      const session = days.at(ts);
      if (!session || (day !== undefined && session.tradingDay < day) || (session.tradingDay === day && session.start < start)) return { ...totals, restarted: false };
      if (session.tradingDay !== day) {
        day = session.tradingDay;
        start = session.start;
        last = EMPTY;
        before = undefined;
      } else if (session.start > start) {
        // 換到後面的一段：累計變小是重新算。同一段裡變小的只是晚到的舊資料。
        start = session.start;
        if (totals.volume < last.volume) before = before ? plus(before, last) : last;
        last = EMPTY;
      }
      // 推播不一定帶開高低：有帶過的留著。
      if (totals.volume >= last.volume) last = { ...totals, open: last.open ?? totals.open, high: pick(Math.max, last.high, totals.high), low: pick(Math.min, last.low, totals.low) };
      return before ? { ...plus(before, totals), restarted: true } : { ...totals, restarted: false };
    },
  };
}
