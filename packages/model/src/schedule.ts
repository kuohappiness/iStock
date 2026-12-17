// 市場的交易時間（docs/tasks/drawing.md 第 1 段第 2 點）：哪幾天開盤、每個交易日的盤中時段。
// 畫線的交易分鐘軸（drawing/trading-minutes.ts）只認得這個介面，不認得任何一個市場：
// 台指期第 1 段把時段與休市日搬進市場模組時（D-010），換成市場模組提供的 TradingSchedule，畫線不用改。
// 現在的來源：時段是 bars.ts 的 SESSION_MINUTES，台股的休市日是 holidays-tw.ts（伺服器的 calendar.ts 用同一份）。
import { SESSION_MINUTES } from './bars.ts';
import { TW_HOLIDAYS } from './holidays-tw.ts';
import { localParts, localToMicros, MICROS_PER_MINUTE, weekday } from './time.ts';
import type { Micros, TradingDay, Venue } from './types.ts';

/** 一段盤中時間：[start, end)，epoch 微秒。 */
export interface SessionSpan { start: Micros; end: Micros }

export interface TradingSchedule {
  /** 時刻在那個市場的時區是哪一天（日曆的日期，不是交易日）。 */
  localDay(t: Micros): TradingDay;
  /** 這一天是不是交易日。休市日的表上沒有的年份照交易日（和伺服器的 calendar.ts 一樣：不自己判定成休市）。 */
  isTradingDay(day: TradingDay): boolean;
  /**
   * 這個交易日的盤中時段，照時間排、不重疊，每段至少一分鐘；不是交易日回空的。
   * 夜盤可以從前一個日曆天開始（台指期：前一晚 15:00 起算進下一個交易日），但一個交易日的時段都在前一個交易日的之後。
   */
  sessions(day: TradingDay): readonly SessionSpan[];
}

/**
 * 一段時段（當地從 00:00 起算的分鐘，[open, close)）。venueSchedule 只做同一天裡的時段；
 * 跨午夜的夜盤由期貨的市場模組自己實作 TradingSchedule（台指期第 2 段）。
 */
export interface SessionMinutes { open: number; close: number }

/**
 * 照固定的時段與休市日表做的 TradingSchedule。
 * @param options.holidays 休市日（星期一到五裡的）；不給時照市場：TWSE、TPEX、TAIFEX 用 holidays-tw.ts，SIM 沒有休市日。
 * @param options.years 表上有的年份；不在裡面的年份照交易日。不給時照 holidays 所屬的表（SIM 是每一年都有）。
 */
export function venueSchedule(venue: Venue, options: { holidays?: readonly TradingDay[]; years?: readonly number[]; sessions?: readonly SessionMinutes[] } = {}): TradingSchedule {
  const tw = venue !== 'SIM';
  const holidays = new Set(options.holidays ?? (tw ? Object.values(TW_HOLIDAYS).flatMap((list) => list.map((h) => h.day)) : []));
  const years = options.years ? new Set(options.years) : tw && !options.holidays ? new Set(Object.keys(TW_HOLIDAYS).map(Number)) : undefined;
  const minutes = options.sessions ?? [SESSION_MINUTES[venue]];
  for (const s of minutes) {
    if (!Number.isInteger(s.open) || !Number.isInteger(s.close) || s.open < 0 || s.open >= 1440 || s.close <= 0 || s.close > 1440 || s.close <= s.open) {
      throw new RangeError('時段要是同一天裡的 [open, close) 分鐘，open 小於 close');
    }
  }
  const sorted = [...minutes].sort((a, b) => a.open - b.open);
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.open < sorted[i - 1]!.close) throw new RangeError('時段不能重疊');
  const isTradingDay = (day: TradingDay): boolean => {
    const wd = weekday(day);
    if (wd === 0 || wd === 6) return false;
    if (years && !years.has(Number(day.slice(0, 4)))) return true;
    return !holidays.has(day);
  };
  return {
    localDay: (t) => localParts(t, venue).day,
    isTradingDay,
    sessions(day) {
      if (!isTradingDay(day)) return [];
      const midnight = localToMicros(venue, day);
      return sorted.map((s) => ({ start: midnight + s.open * MICROS_PER_MINUTE, end: midnight + s.close * MICROS_PER_MINUTE }));
    },
  };
}
