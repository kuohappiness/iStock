// 市場的交易時間（docs/tasks/drawing.md 第 1 段第 2 點）：哪幾天開盤、每個交易日的盤中時段。
// 畫線的交易分鐘軸（drawing/trading-minutes.ts）只認得這個介面，不認得任何一個市場：時段與休市日從市場規則來（market-days.ts，
// 伺服器的 calendar.ts 用同一份）。
import { marketOf } from './market.ts';
import { createMarketDays, openByRules } from './market-days.ts';
import { localParts, localToMicros, MICROS_PER_MINUTE } from './time.ts';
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
 * 一段時段（當地從 00:00 起算的分鐘，[open, close)）。自己給的時段只做同一天裡的；
 * 跨午夜的夜盤寫在市場規則裡。
 */
export interface SessionMinutes { open: number; close: number }

/**
 * 市場的 TradingSchedule：時段與休市日照市場規則，也可以自己給。
 * @param options.holidays 休市日（星期一到五裡的）；不給時照市場規則（SIM 沒有休市日）。
 * @param options.sessions 每個交易日的時段；不給時照市場規則。
 */
export function venueSchedule(venue: Venue, options: { holidays?: readonly TradingDay[]; sessions?: readonly SessionMinutes[] } = {}): TradingSchedule {
  const market = marketOf(venue);
  const own = options.holidays && new Set(options.holidays);
  const byRules = openByRules(own ? { ...market, holidays: undefined } : market);
  const isTradingDay = (day: TradingDay): boolean => byRules(day) && !own?.has(day);
  const localDay = (t: Micros) => localParts(t, venue).day;
  if (!options.sessions) {
    const days = createMarketDays(venue, isTradingDay);
    return { localDay, isTradingDay, sessions: (day) => (isTradingDay(day) ? days.sessions(day).map(({ start, end }) => ({ start, end })) : []) };
  }
  for (const s of options.sessions) {
    if (!Number.isInteger(s.open) || !Number.isInteger(s.close) || s.open < 0 || s.open >= 1440 || s.close <= 0 || s.close > 1440 || s.close <= s.open) {
      throw new RangeError('時段要是同一天裡的 [open, close) 分鐘，open 小於 close');
    }
  }
  const sorted = [...options.sessions].sort((a, b) => a.open - b.open);
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.open < sorted[i - 1]!.close) throw new RangeError('時段不能重疊');
  return {
    localDay,
    isTradingDay,
    sessions(day) {
      if (!isTradingDay(day)) return [];
      const midnight = localToMicros(venue, day);
      return sorted.map((s) => ({ start: midnight + s.open * MICROS_PER_MINUTE, end: midnight + s.close * MICROS_PER_MINUTE }));
    },
  };
}
