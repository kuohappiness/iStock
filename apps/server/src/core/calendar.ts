// 交易日與換日（docs/tasks/skeleton.md 3a 第 8 點）。
// - 交易日看休市日的表（證交所公布的，每年更新）：表上沒有那一年時「不知道」，照交易日處理，不自己判定成休市。
// - 換日的時間 💡 台北時間 08:00：過了才換到新的交易日；休市日不換（畫面繼續顯示上一個交易日的資料）。
// - 颱風這類臨時休市：表上看不出來，由核心看來源到 09:10 有沒有開盤的資料（「市場狀態不明」或「來源失聯」）；
//   休市只照表，或使用者在管理通道標記（markClosed；管理通道在第 4 段）。
import { addDays, localParts, localToMicros, weekday } from '@istock/model';
import type { MarketPhase, Micros, TradingDay, Venue } from '@istock/model';
import { TW_HOLIDAYS } from './holidays-tw.ts';

export const ROLLOVER_HOUR = 8;

export interface HolidayTable {
  /** 表上有的年份：這幾年的星期一到五，不在 days 裡的就是交易日。 */
  years: readonly number[];
  /** 休市日（星期一到五裡的）。 */
  days: readonly TradingDay[];
}

export interface TradingCalendar {
  /** 休市日的表上有沒有這一年（使用者標記的不算）。 */
  coversYear(venue: Venue, year: number): boolean;
  /** 是不是交易日；表上沒有那一年時是 undefined（不知道）。週末一律不是。 */
  isTradingDay(venue: Venue, day: TradingDay): boolean | undefined;
  /** 使用者在管理通道標記這一天休市。 */
  markClosed(venue: Venue, day: TradingDay): void;
  /** 取消使用者的標記（標錯了）。表上的休市日不受影響。 */
  unmarkClosed(venue: Venue, day: TradingDay): void;
  /** 某個時間點的「目前的交易日」：最近一個已經過了 08:00 的交易日（或不知道的日子）。 */
  tradingDayAt(venue: Venue, ts: Micros): TradingDay;
  /** 某個時間點市場的階段；休市日一整天都是 closed。 */
  phaseAt(venue: Venue, ts: Micros): MarketPhase;
}

export function createCalendar(tables: Partial<Record<Venue, HolidayTable>>): TradingCalendar {
  const marked = new Map<Venue, Set<TradingDay>>();
  const isTradingDay = (venue: Venue, day: TradingDay): boolean | undefined => {
    const wd = weekday(day);
    if (wd === 0 || wd === 6) return false;
    if (marked.get(venue)?.has(day)) return false;
    const table = tables[venue];
    if (!table || !table.years.includes(Number(day.slice(0, 4)))) return undefined;
    return !table.days.includes(day);
  };
  /** 交易日或不知道的日子，都照交易日處理。 */
  const maybeOpen = (venue: Venue, day: TradingDay) => isTradingDay(venue, day) !== false;

  return {
    coversYear: (venue, year) => tables[venue]?.years.includes(year) ?? false,
    isTradingDay,
    markClosed(venue, day) {
      let set = marked.get(venue);
      if (!set) { set = new Set(); marked.set(venue, set); }
      set.add(day);
    },
    unmarkClosed(venue, day) {
      marked.get(venue)?.delete(day);
    },
    tradingDayAt(venue, ts) {
      let day = localParts(ts, venue).day;
      if (ts < localToMicros(venue, day, ROLLOVER_HOUR)) day = addDays(day, -1);
      for (let guard = 0; guard < 400 && !maybeOpen(venue, day); guard++) day = addDays(day, -1);
      return day;
    },
    phaseAt(venue, ts) {
      const { day, microsOfDay } = localParts(ts, venue);
      if (!maybeOpen(venue, day)) return 'closed';
      const minute = Math.floor(microsOfDay / 60_000_000);
      // 台股：08:00 起開盤前、08:30 起開盤前試撮、09:00 起盤中、13:25 起收盤前試撮、13:30 收盤（和模擬行情一樣）。
      if (minute < 8 * 60) return 'closed';
      if (minute < 8 * 60 + 30) return 'preopen';
      if (minute < 9 * 60) return 'openingAuction';
      if (minute < 13 * 60 + 25) return 'continuous';
      if (minute < 13 * 60 + 30) return 'closingAuction';
      return 'closed';
    },
  };
}

/**
 * 休市日的表。SIM 是模擬行情（星期一到五都開，休市日由設定給，和模擬行情的設定用同一份）；
 * TWSE、TPEX 照證交所公告的表（holidays-tw.ts，上市、上櫃同一份）。
 * 表上沒有的年份是「不知道」，照交易日處理。
 */
export function holidayTables(options: { simHolidays?: readonly TradingDay[] } = {}): Partial<Record<Venue, HolidayTable>> {
  const allYears = Array.from({ length: 101 }, (_, i) => 2000 + i);
  const tw: HolidayTable = {
    years: Object.keys(TW_HOLIDAYS).map(Number),
    days: Object.values(TW_HOLIDAYS).flatMap((list) => list.map((h) => h.day)),
  };
  return {
    SIM: { years: allYears, days: options.simHolidays ?? [] },
    TWSE: tw,
    TPEX: tw,
  };
}

/** 12 月起要有明年的表（證交所約 11 月公告隔年的）。 */
const NEXT_YEAR_FROM_MONTH = 12;

/** doctor 用：休市日的表上要有今年；12 月起也要有明年。today 是那個市場當地的日期。 */
export function holidayTableCheck(calendar: TradingCalendar, venue: Venue, today: TradingDay): { ok: boolean; detail: string } {
  const year = Number(today.slice(0, 4));
  const needed = Number(today.slice(5, 7)) >= NEXT_YEAR_FROM_MONTH ? [year, year + 1] : [year];
  const missing = needed.filter((y) => !calendar.coversYear(venue, y));
  return missing.length
    ? { ok: false, detail: `表上沒有 ${missing.join('、')} 年：照證交所的公告更新 iStock（安裝說明〈每年更新休市日〉），更新之前的休市日用 mark-closed 標` }
    : { ok: true, detail: `有 ${needed.join('、')} 年` };
}
