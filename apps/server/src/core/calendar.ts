// 交易日與換日（docs/tasks/skeleton.md 3a 第 8 點）：照市場規則（@istock/model 的 market-days.ts），加上使用者標的臨時休市。
// - 交易日看休市日的表（市場模組的說明書，每年更新）：表上沒有那一年時「不知道」，照交易日處理，不自己判定成休市。
// - 換日的時間是第一段時段的開盤前（台股 💡 08:00）：過了才換到新的交易日；休市日不換（畫面繼續顯示上一個交易日的資料）。
// - 颱風這類臨時休市：表上看不出來，由核心看來源開盤 10 分鐘還沒有資料（「市場狀態不明」或「來源失聯」）；
//   休市只照表，或使用者在管理通道標記（markClosed；管理通道在第 4 段）。
import { createMarketDays, installedMarkets, localParts, weekday } from '@istock/model';
import type { MarketDays, MarketPhase, Micros, TradingDay, Venue } from '@istock/model';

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
  /** 某個時間點的「目前的交易日」：最近一個已經換到的交易日（或不知道的日子）。 */
  tradingDayAt(venue: Venue, ts: Micros): TradingDay;
  /** 某個時間點市場的階段；休市日一整天都是 closed。 */
  phaseAt(venue: Venue, ts: Micros): MarketPhase;
  /** 這個市場照這份行事曆算的時段與交易日（K 棒、快照的時段用）；標記之後跟著變。 */
  days(venue: Venue): MarketDays;
  /**
   * 標記或取消讓某一天從交易日變成休市（或反過來）時馬上叫：夜盤已經開始之後才標的，那一晚要改算到別的交易日
   * （market-day.ts 的 dayChanged）。本來就休市的不叫。回傳取消的函式。
   */
  onChange(listener: (venue: Venue, day: TradingDay) => void): () => void;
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
  const markets = new Map<Venue, MarketDays>();
  const days = (venue: Venue): MarketDays => {
    let market = markets.get(venue);
    // 交易日或不知道的日子，都照交易日處理。
    if (!market) { market = createMarketDays(venue, (day) => isTradingDay(venue, day) !== false); markets.set(venue, market); }
    return market;
  };

  const listeners = new Set<(venue: Venue, day: TradingDay) => void>();
  /** 改了標記之後：時段重算，答案真的變了才通知。 */
  const remark = (venue: Venue, day: TradingDay, change: () => void) => {
    const before = isTradingDay(venue, day) !== false;
    change();
    markets.get(venue)?.refresh();
    if ((isTradingDay(venue, day) !== false) !== before) for (const listener of listeners) listener(venue, day);
  };

  return {
    coversYear: (venue, year) => tables[venue]?.years.includes(year) ?? false,
    isTradingDay,
    markClosed(venue, day) {
      let set = marked.get(venue);
      if (!set) { set = new Set(); marked.set(venue, set); }
      const days = set;
      remark(venue, day, () => days.add(day));
    },
    unmarkClosed(venue, day) {
      remark(venue, day, () => marked.get(venue)?.delete(day));
    },
    tradingDayAt: (venue, ts) => days(venue).current(ts),
    phaseAt: (venue, ts) => days(venue).phase(ts),
    days,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * 這個交易日的盤：還沒開盤（含夜盤收了、日盤還沒開）、盤中（開盤到收盤，不含盤後定價）、收盤後；
 * 不是交易日、或日期已經過了是 undefined（到價提醒 4c）。有盤外時段的市場（美股）只看正規盤：夜盤、盤前是還沒開盤，盤後是收盤後。
 */
export function stageOf(market: MarketDays, tradingDay: TradingDay, now: Micros): 'pre' | 'open' | 'post' | undefined {
  if (!market.isOpen(tradingDay)) return undefined;
  const sessions = market.regular(tradingDay);
  if (sessions.some((s) => now >= s.start && now < s.end)) return 'open';
  if (now < sessions.at(-1)!.start) return 'pre';
  return localParts(now, market.venue).day <= sessions.at(-1)!.endsOn ? 'post' : undefined;
}

/** 這個交易日最近開盤的那一段是什麼時候開的；都還沒開是第一段（盤外的不算）。 */
export function openedAt(market: MarketDays, tradingDay: TradingDay, now: Micros): Micros {
  const sessions = market.regular(tradingDay);
  return (sessions.filter((s) => s.start <= now).at(-1) ?? sessions[0]!).start;
}

/**
 * 每個市場的休市日表，從市場規則來。沒有表的市場（模擬行情 SIM）星期一到五都開，休市日由設定給，和模擬行情的設定用同一份。
 * 表上沒有的年份是「不知道」，照交易日處理。
 */
export function holidayTables(options: { simHolidays?: readonly TradingDay[] } = {}): Partial<Record<Venue, HolidayTable>> {
  const allYears = Array.from({ length: 101 }, (_, i) => 2000 + i);
  const tables: Partial<Record<Venue, HolidayTable>> = {};
  for (const { rules } of installedMarkets()) {
    const { holidays } = rules;
    const table: HolidayTable = holidays
      ? { years: holidays.years, days: holidays.closed.map((c) => c.day) }
      : { years: allYears, days: options.simHolidays ?? [] };
    for (const venue of rules.venues) tables[venue] = table;
  }
  return tables;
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
