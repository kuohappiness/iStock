// K 棒的切法（docs/plans/core-formats.md 2.5、4.1、7.1），伺服器與裝置共用。時段照市場規則（market-days.ts）：
// - 一根涵蓋 [start, start + 週期)；分鐘 K 從它那一段的開盤起算，每一段各自重新起算（台股 09:00 起，60 分 K 最後一根 13:00～13:30 只有半小時）。
// - 逐筆組 1 分 K：試撮不算；收盤到 lateUntil 之前的整股成交（台股 13:30 收盤與最晚 13:33 的延後收盤）併進收盤前最後一根，台股一天最多 270 根；
//   之後的不算（台股 14:00 起的盤後定價，session 是 fixed，也不算）；零股（oddlot）是另一條序列，呼叫的人分開給。
//   來源標了時段的（marketSession，美股）照它分：16:00:03 到的正規盤收盤那一筆併進 15:59 那一根，不算盤後的。
// - 其他分鐘週期都由 1 分 K 合併；日 K 一根包含整個交易日的每一段（夜盤算進下一個交易日；盤外的那幾段不算），start 是交易日當地的 00:00。
import { marketDays } from './market-days.ts';
import type { MarketDays } from './market-days.ts';
import type { Bar, InstrumentId, Micros, Session, Trade, TradingDay, Venue } from './types.ts';
import { localParts, localToMicros, MICROS_PER_MINUTE, parseInstrumentId } from './time.ts';

export interface Interval { count: number; unit: 'm' | 'd' | 'w' | 'mo' }

export function parseInterval(text: string): Interval {
  const m = /^([1-9]\d{0,3})(m|d|w|mo)$/.exec(text);
  if (!m) throw new Error(`週期的寫法不對：${text}`);
  return { count: Number(m[1]), unit: m[2] as Interval['unit'] };
}

/** 畫面上分 K 最長的週期（分鐘；第一版第一批第 1 段）。 */
export const MAX_MINUTE_INTERVAL = 240;
/** 畫面上分 K 的分鐘數；不是分 K、或寫法不對（0、小數、前面補 0、超過 240）回 undefined。 */
export function minutesOf(interval: string): number | undefined {
  const m = /^([1-9]\d{0,2})m$/.exec(interval);
  if (!m) return undefined;
  const n = Number(m[1]);
  return n <= MAX_MINUTE_INTERVAL ? n : undefined;
}

/**
 * 一筆逐筆成交屬於哪一根 1 分 K（start）；不放進 K 棒的（試撮、盤後定價、不在任何一段裡）回 undefined。
 */
export function minuteBarStart(trade: Pick<Trade, 'ts' | 'trial' | 'session' | 'marketSession'>, venue: Venue): Micros | undefined {
  return minuteBarOf(trade, marketDays(venue))?.start;
}

/** 同上，另外回答屬於哪個交易日（伺服器用自己的行事曆，含使用者標的臨時休市）。 */
export function minuteBarOf(trade: Pick<Trade, 'ts' | 'trial' | 'session' | 'marketSession'>, days: MarketDays): { start: Micros; tradingDay: TradingDay } | undefined {
  if (trade.trial || trade.session === 'fixed') return undefined;
  const session = days.place(trade);
  if (!session) return undefined;
  // 照來源標的時段算的，時間可能比開盤早一點、比收盤晚一點：併進那一段的第一根、最後一根。
  const minute = Math.max(0, Math.floor((trade.ts - session.start) / MICROS_PER_MINUTE));
  return { start: Math.min(session.start + minute * MICROS_PER_MINUTE, session.end - MICROS_PER_MINUTE), tradingDay: session.tradingDay };
}

/** 成交值（元）：價格 × 股數，價格的小數位數一起除掉，最後才四捨五入。 */
const toTurnover = (priceTimesSize: number, priceDecimals: number) => Math.round(priceTimesSize / 10 ** priceDecimals);

/**
 * 一串逐筆成交（同一檔、同一個 session，照時間排好）組成收完的 1 分 K。沒有成交的那一分鐘沒有 K 棒。
 * @param options.ts 每根 K 棒的 ts；不給就用那一根最後一筆成交的時間。
 */
export function barsFromTrades(trades: readonly Trade[], options: { instrument: InstrumentId; priceDecimals: number; session?: Session; source?: string }): Bar[] {
  const days = marketDays(parseInstrumentId(options.instrument).venue);
  const bars: Bar[] = [];
  let current: (Bar & { sum: number }) | undefined;
  let lastTs = -Infinity;
  const finish = () => {
    if (!current) return;
    const { sum, ...bar } = current;
    bars.push({ ...bar, turnover: toTurnover(sum, options.priceDecimals) });
  };
  for (const trade of trades) {
    if (trade.ts < lastTs) throw new Error('逐筆成交要照時間排好');
    lastTs = trade.ts;
    if ((trade.session ?? 'regular') !== (options.session ?? 'regular')) continue;
    const bar = minuteBarOf(trade, days);
    if (!bar) continue;
    const { start, tradingDay } = bar;
    if (current && current.start !== start) { finish(); current = undefined; }
    if (!current) {
      current = {
        type: 'bar', v: 0, instrument: options.instrument, source: options.source ?? 'core', ts: trade.ts,
        interval: '1m', start, tradingDay,
        open: trade.price, high: trade.price, low: trade.price, close: trade.price, volume: 0, final: true, sum: 0,
        ...(options.session && options.session !== 'regular' ? { session: options.session } : {}),
      };
    }
    current.high = Math.max(current.high, trade.price);
    current.low = Math.min(current.low, trade.price);
    current.close = trade.price;
    current.volume += trade.size;
    current.sum += trade.price * trade.size;
    current.ts = trade.ts;
  }
  finish();
  return bars;
}

/** 一根 1 分 K 的 start 屬於哪一根 N 分 K（從它那一段的開盤起算）或日 K。 */
export function bucketStart(start: Micros, interval: Interval, venue: Venue): Micros {
  const days = marketDays(venue);
  if (interval.unit === 'd' && interval.count === 1) return localToMicros(venue, days.tradingDayOf(start));
  if (interval.unit !== 'm') throw new Error(`還不支援合併成 ${interval.count}${interval.unit}`);
  // 不在任何一段裡的（收盤之後的 K 棒）照同一天前面那一段的開盤算。
  const day = localParts(start, venue).day;
  const session = days.at(start) ?? days.sessions(day).filter((s) => s.opensOn === day && s.start <= start).at(-1);
  if (!session) throw new Error('開盤前不會有 K 棒');
  const width = interval.count * MICROS_PER_MINUTE;
  return session.start + Math.floor((start - session.start) / width) * width;
}

/**
 * 1 分 K 合併成其他分鐘週期（例如 5m、60m）或 1d。輸入是同一檔、照時間排好的 1 分 K；
 * 輸出的 final 是「每一根都收完」，turnover 只有每一根都有時才放。日 K 不算盤外的那幾段（美股的夜盤、盤前、盤後）。
 */
export function mergeBars(bars: readonly Bar[], intervalText: string): Bar[] {
  const interval = parseInterval(intervalText);
  const daily = interval.unit === 'd' && interval.count === 1;
  const out: Bar[] = [];
  let current: Bar | undefined;
  let turnoverOk = true;
  let lastStart = -Infinity;
  const finish = () => {
    if (!current) return;
    if (!turnoverOk) delete current.turnover;
    out.push(current);
  };
  for (const bar of bars) {
    if (bar.interval !== '1m') throw new Error('只合併 1 分 K');
    if (bar.start <= lastStart) throw new Error('1 分 K 要照時間排好、不重複');
    lastStart = bar.start;
    const venue = parseInstrumentId(bar.instrument).venue;
    if (daily) {
      const days = marketDays(venue);
      if (days.hasExtended && days.at(bar.start)?.extended) continue;
    }
    // 交易日照 K 棒自己寫的，不重算：臨時休市標在伺服器上，裝置照規則表算會把前一晚的夜盤算成休市的那一天
    const start = daily ? localToMicros(venue, bar.tradingDay) : bucketStart(bar.start, interval, venue);
    if (current && (current.start !== start || current.instrument !== bar.instrument)) { finish(); current = undefined; }
    if (!current) {
      turnoverOk = bar.turnover !== undefined;
      current = { ...bar, interval: intervalText, start, turnover: bar.turnover ?? 0 };
      if (current.turnover === undefined) delete current.turnover;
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
