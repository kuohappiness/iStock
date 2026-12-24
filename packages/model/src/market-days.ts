// 照市場規則算交易日（docs/plans/core-formats.md 4.1）：一個時間點落在哪一段、屬於哪個交易日、什麼時候換日、現在是哪個階段。
// K 棒（bars.ts）、伺服器的交易日（apps/server/src/core/calendar.ts）與畫線的交易分鐘軸（schedule.ts）都用這一份，不各算各的。
// 不比日曆日：夜盤開在前一個交易日的晚上，過了午夜照樣是同一個交易日。
import { marketOf } from './market.ts';
import type { Market, SessionTimes } from './market.ts';
import type { MarketPhase, Micros, Trade, TradingDay, Venue } from './types.ts';
import { addDays, localParts, localToMicros, MICROS_PER_MINUTE, weekday } from './time.ts';

/** 一個交易日裡的一段，換成時間點。 */
export interface SessionTime {
  id: string;
  tradingDay: TradingDay;
  /** 盤外的那一段（說明書的 extended）；不是盤外的沒有這一欄。 */
  extended?: true | undefined;
  /** 開盤那一天的日期（夜盤是前一個交易日或前一個日曆日，照說明書的 on）。 */
  opensOn: TradingDay;
  /** 收完（lateEnd）那一刻的日期：過了午夜才收的是隔天。 */
  endsOn: TradingDay;
  /** 盤中是 [start, end)。 */
  start: Micros;
  end: Micros;
  /** 收盤之後到這個時刻以前的成交，併進收盤前最後一根 K 棒。 */
  lateEnd: Micros;
  preopen?: Micros | undefined;
  openingAuction?: Micros | undefined;
  closingAuction?: Micros | undefined;
}

export interface MarketDays {
  readonly venue: Venue;
  /** 是不是交易日；休市日的表上沒有的年份照交易日。 */
  isOpen(day: TradingDay): boolean;
  /** day 之後的下一個、之前的上一個交易日。 */
  next(day: TradingDay): TradingDay;
  previous(day: TradingDay): TradingDay;
  /** 這個交易日有開的每一段，照時間排。不看是不是交易日：不是的話回平常的那幾段。 */
  sessions(day: TradingDay): readonly SessionTime[];
  /** 這個交易日算進日 K 的那幾段（盤外的不算）；沒有盤外的市場就是每一段。 */
  regular(day: TradingDay): readonly SessionTime[];
  /** 有沒有盤外的時段（說明書的 extended）。 */
  readonly hasExtended: boolean;
  /** 時間點落在哪一段（開盤到 lateEnd）；都不在是 undefined。 */
  at(ts: Micros): SessionTime | undefined;
  /**
   * 一筆成交算哪一段：來源標了時段（marketSession）就照它，晚到 💡 15 分鐘以內、早到 💡 1 分鐘以內都算那一段的；
   * 沒標、標的那一段不認得、或差太多的，照時間（同 at）。
   */
  place(trade: Pick<Trade, 'ts' | 'marketSession'>): SessionTime | undefined;
  /** 時間點屬於哪個交易日：在某一段裡的照那一段，都不在的是當地的日期。 */
  tradingDayOf(ts: Micros): TradingDay;
  /** 換到這個交易日的時刻：第一段的開盤前（沒有開盤前就是開盤）。 */
  startsAt(day: TradingDay): Micros;
  /** 這個時間點「目前的交易日」：最近一個已經換到的。 */
  current(ts: Micros): TradingDay;
  /** 市場的階段；不在任何一段裡是 closed。 */
  phase(ts: Micros): MarketPhase;
  /** isOpen 的答案變了（使用者標了臨時休市）：記著的重算。 */
  refresh(): void;
}

/** 找上一個、下一個交易日時最多看幾天（休市最長也不會這麼久）。 */
export const MAX_GAP_DAYS = 400;

/** 💡 來源標了時段的成交，比那一段的收盤晚、比開盤早多久以內還照它標的算。 */
const TAGGED_LATE = 15 * MICROS_PER_MINUTE;
const TAGGED_EARLY = MICROS_PER_MINUTE;

/** 沒有休市日的表是星期一到五都開；表上沒有的年份是「不知道」，照交易日處理。 */
export function openByRules(market: Market): (day: TradingDay) => boolean {
  const { holidays } = market;
  return (day) => {
    const wd = weekday(day);
    if (wd === 0 || wd === 6) return false;
    return !holidays || !holidays.years.has(Number(day.slice(0, 4))) || !holidays.days.has(day);
  };
}

/** @param isOpen 哪幾天是交易日；不給就照市場規則的休市日（伺服器另外加上使用者標的臨時休市）。 */
export function createMarketDays(venue: Venue, isOpen: (day: TradingDay) => boolean = openByRules(marketOf(venue))): MarketDays {
  const market = marketOf(venue);
  const step = (day: TradingDay, by: 1 | -1): TradingDay => {
    let d = addDays(day, by);
    for (let i = 1; i < MAX_GAP_DAYS && !isOpen(d); i++) d = addDays(d, by);
    return d;
  };
  const next = (day: TradingDay) => step(day, 1);
  const previous = (day: TradingDay) => step(day, -1);

  const timesOf = (s: SessionTimes, day: TradingDay): SessionTime => {
    const opensOn = s.dayBefore ? addDays(day, -1) : s.previous ? previous(day) : day;
    const at = (minute: number) => localToMicros(venue, opensOn, 0, minute);
    const endsOn = addDays(opensOn, Math.ceil(s.lateUntil / 1440) - 1);
    const out: SessionTime = { id: s.id, tradingDay: day, opensOn, endsOn, start: at(s.open), end: at(s.close), lateEnd: at(s.lateUntil) };
    if (s.extended) out.extended = true;
    if (s.preopen !== undefined) out.preopen = at(s.preopen);
    if (s.openingAuction !== undefined) out.openingAuction = at(s.openingAuction);
    if (s.closingAuction !== undefined) out.closingAuction = at(s.closingAuction);
    return out;
  };
  /** 記著最近算過的：伺服器每 50 毫秒問好幾次同一天。 */
  const placed = new Map<TradingDay, readonly SessionTime[]>();
  const sessions = (day: TradingDay): readonly SessionTime[] => {
    let list = placed.get(day);
    if (!list) {
      list = (market.exceptions.get(day) ?? market.sessions).map((s) => timesOf(s, day));
      if (placed.size >= 64) placed.clear();
      placed.set(day, list);
    }
    return list;
  };
  const startOf = (list: readonly SessionTime[], day: TradingDay): Micros => {
    const first = list[0];
    return first ? first.preopen ?? first.start : localToMicros(venue, day);
  };

  /**
   * 當地的這一天碰得到的時段：前一天開到半夜的、當天的、當天晚上開始而算進下一個交易日的。
   * 休市日只留當天開的那幾段（來源照樣推來的資料還看得懂是哪一天的）：前一晚的夜盤是下一個交易日的，不是它的。
   * 每一筆成交都要查，所以照日期記著最近幾天的。
   */
  const near = new Map<TradingDay, readonly SessionTime[]>();
  const around = (ts: Micros): readonly SessionTime[] => {
    const { day } = localParts(ts, venue);
    let list = near.get(day);
    if (!list) {
      list = [addDays(day, -1), day, next(day)].flatMap((d) => sessions(d).filter((s) => isOpen(d) || s.opensOn === d)).sort((a, b) => a.start - b.start);
      if (near.size >= 64) near.clear();
      near.set(day, list);
    }
    return list;
  };
  const at = (ts: Micros) => around(ts).find((s) => ts >= s.start && ts < s.lateEnd);
  const place = ({ ts, marketSession: id }: Pick<Trade, 'ts' | 'marketSession'>): SessionTime | undefined => {
    if (id === undefined) return at(ts);
    return around(ts).find((s) => s.id === id && ts >= s.start - TAGGED_EARLY && ts < s.end + TAGGED_LATE) ?? at(ts);
  };
  const hasExtended = market.sessions.some((s) => s.extended);
  /** 同上，盤外的拿掉。 */
  const main = new Map<TradingDay, readonly SessionTime[]>();
  const regular = (day: TradingDay): readonly SessionTime[] => {
    if (!hasExtended) return sessions(day);
    let list = main.get(day);
    if (!list) {
      list = sessions(day).filter((s) => !s.extended);
      if (main.size >= 64) main.clear();
      main.set(day, list);
    }
    return list;
  };

  return {
    venue, isOpen, next, previous, sessions, regular, hasExtended, at, place,
    tradingDayOf: (ts) => at(ts)?.tradingDay ?? localParts(ts, venue).day,
    startsAt: (day) => startOf(sessions(day), day),
    current(ts) {
      let day = next(localParts(ts, venue).day);
      for (let i = 0; i < 3 && ts < startOf(sessions(day), day); i++) day = previous(day);
      return day;
    },
    phase(ts) {
      for (const s of around(ts)) {
        if (!isOpen(s.tradingDay) || ts >= s.end) continue;
        if (ts >= (s.closingAuction ?? s.end)) return 'closingAuction';
        if (ts >= s.start) return 'continuous';
        if (ts >= (s.openingAuction ?? s.start)) return 'openingAuction';
        if (ts >= (s.preopen ?? s.start)) return 'preopen';
      }
      return 'closed';
    },
    refresh() { near.clear(); placed.clear(); main.clear(); },
  };
}

const defaults = new Map<Venue, MarketDays>();

/** 照市場規則的休市日算的那一份（K 棒、畫線與裝置用）；伺服器有使用者標的臨時休市，用 TradingCalendar.days。 */
export function marketDays(venue: Venue): MarketDays {
  let days = defaults.get(venue);
  if (!days) { days = createMarketDays(venue); defaults.set(venue, days); }
  return days;
}
