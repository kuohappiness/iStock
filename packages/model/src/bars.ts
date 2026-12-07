// K 棒的切法（docs/plans/core-formats.md 2.5、7.1），伺服器與裝置共用。
// - 一根涵蓋 [start, start + 週期)，用市場的時區切；分鐘 K 從開盤（09:00）起算，60 分 K 最後一根 13:00～13:30 只有半小時。
// - 逐筆組 1 分 K：試撮不算；13:30 收盤與延後收盤（到 13:33）的整股成交併進 13:29 那一根，一天最多 270 根；
//   14:00 以後的盤後定價（session 是 fixed）不算；零股（oddlot）是另一條序列，呼叫的人分開給。
// - 其他分鐘週期都由 1 分 K 合併；日 K 的 start 是那一天當地的 00:00。
import type { Bar, InstrumentId, Micros, Session, Trade, TradingDay, Venue } from './types.ts';
import { localParts, localToMicros, MICROS_PER_MINUTE, parseInstrumentId } from './time.ts';

/** 每個市場的盤中時間（當地時間，從 00:00 起算的分鐘）。 */
export const SESSION_MINUTES: Readonly<Record<Venue, { open: number; close: number }>> = {
  TWSE: { open: 9 * 60, close: 13 * 60 + 30 },
  TPEX: { open: 9 * 60, close: 13 * 60 + 30 },
  TAIFEX: { open: 8 * 60 + 45, close: 13 * 60 + 45 },
  SIM: { open: 9 * 60, close: 13 * 60 + 30 },
};
/** 收盤之後到這個時間（當地 14:00，從 00:00 起算的分鐘）的整股成交，都是收盤或延後收盤的那一筆，併進收盤前最後一根。 */
export const AFTER_CLOSE_LIMIT = 14 * 60;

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
 * 一筆逐筆成交屬於哪一根 1 分 K（start）；不放進 K 棒的（試撮、盤後定價、開盤前、14:00 以後）回 undefined。
 */
export function minuteBarStart(trade: Pick<Trade, 'ts' | 'trial' | 'session'>, venue: Venue): Micros | undefined {
  if (trade.trial || trade.session === 'fixed') return undefined;
  const { open, close } = SESSION_MINUTES[venue];
  const { day, microsOfDay } = localParts(trade.ts, venue);
  const minute = Math.floor(microsOfDay / MICROS_PER_MINUTE);
  if (minute < open || minute >= AFTER_CLOSE_LIMIT) return undefined;
  const bucket = minute >= close ? close - 1 : minute;
  return localToMicros(venue, day, Math.floor(bucket / 60), bucket % 60);
}

/** 成交值（元）：價格 × 股數，價格的小數位數一起除掉，最後才四捨五入。 */
const toTurnover = (priceTimesSize: number, priceDecimals: number) => Math.round(priceTimesSize / 10 ** priceDecimals);

/**
 * 一串逐筆成交（同一檔、同一個 session，照時間排好）組成收完的 1 分 K。沒有成交的那一分鐘沒有 K 棒。
 * @param options.ts 每根 K 棒的 ts；不給就用那一根最後一筆成交的時間。
 */
export function barsFromTrades(trades: readonly Trade[], options: { instrument: InstrumentId; priceDecimals: number; session?: Session; source?: string }): Bar[] {
  const { venue } = parseInstrumentId(options.instrument);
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
    const start = minuteBarStart(trade, venue);
    if (start === undefined) continue;
    if (current && current.start !== start) { finish(); current = undefined; }
    if (!current) {
      current = {
        type: 'bar', v: 0, instrument: options.instrument, source: options.source ?? 'core', ts: trade.ts,
        interval: '1m', start, tradingDay: localParts(start, venue).day,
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

/** 一根 1 分 K 的 start 屬於哪一根 N 分 K（從開盤起算）或日 K。 */
export function bucketStart(start: Micros, interval: Interval, venue: Venue): Micros {
  const { day, microsOfDay } = localParts(start, venue);
  if (interval.unit === 'd' && interval.count === 1) return localToMicros(venue, day);
  if (interval.unit !== 'm') throw new Error(`還不支援合併成 ${interval.count}${interval.unit}`);
  const { open } = SESSION_MINUTES[venue];
  const minute = Math.floor(microsOfDay / MICROS_PER_MINUTE);
  if (minute < open) throw new Error('開盤前不會有 K 棒');
  const bucket = open + Math.floor((minute - open) / interval.count) * interval.count;
  return localToMicros(venue, day, Math.floor(bucket / 60), bucket % 60);
}

/**
 * 1 分 K 合併成其他分鐘週期（例如 5m、60m）或 1d。輸入是同一檔、照時間排好的 1 分 K；
 * 輸出的 final 是「每一根都收完」，turnover 只有每一根都有時才放。
 */
export function mergeBars(bars: readonly Bar[], intervalText: string): Bar[] {
  const interval = parseInterval(intervalText);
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
    const start = bucketStart(bar.start, interval, venue);
    if (current && (current.start !== start || current.instrument !== bar.instrument)) { finish(); current = undefined; }
    if (!current) {
      turnoverOk = bar.turnover !== undefined;
      current = { ...bar, interval: intervalText, start, tradingDay: localParts(start, venue).day as TradingDay, turnover: bar.turnover ?? 0 };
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
