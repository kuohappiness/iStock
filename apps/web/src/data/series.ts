// K 線圖要的序列（docs/tasks/skeleton.md 5b），不碰 DOM、不碰網路，Node 的測試直接跑。
// - 伺服器只有 1 分 K 與日 K：5 分、60 分由 1 分 K 合；週、月由日 K 合（還原的由還原過的日 K 合）。
// - 今天形成中的日 K 由報價（快照與即時成交）組：開高低收量；伺服器的日 K 在收盤後才寫，今天那一根以報價為準。
// - 每個週期的預設範圍（💡）：1 分 K 近 5 個交易日、5 分 K 近 20 個、60 分 K 近 60 個、日 K 近 2 年、週 K 近 5 年、月 K 近 10 年。
import { addDays, adjustDailyBars, localToMicros, mergeBars, mergeDailyBars, parseInstrumentId } from '@istock/sdk';
import type { Bar, ChartInterval, CorporateAction, InstrumentId, TradingDay } from '@istock/sdk';
import type { QuoteState } from './state.ts';

/** 分 K 的預設範圍（交易日數）。 */
export const MINUTE_DAYS: Readonly<Record<'1m' | '5m' | '60m', number>> = { '1m': 5, '5m': 20, '60m': 60 };
/** 日、週、月的預設範圍（年）。 */
export const DAILY_YEARS: Readonly<Record<'1d' | '1w' | '1mo', number>> = { '1d': 2, '1w': 5, '1mo': 10 };
/** 日 K 抓多久（最長的月 K 要 10 年）。 */
export const DAILY_FETCH_YEARS = 10;
/** 分 K 抓多少個交易日（最長的 60 分 K 要 60 個）。 */
export const MINUTE_FETCH_DAYS = 60;

export const isMinute = (interval: ChartInterval): interval is '1m' | '5m' | '60m' => interval.endsWith('m') && interval !== '1mo';

/** 日期往前 years 年（同月同日；2/29 往前到 2/28）。 */
export function yearsBefore(day: TradingDay, years: number): TradingDay {
  const y = Number(day.slice(0, 4)) - years;
  const md = day.slice(5);
  const text = `${String(y).padStart(4, '0')}-${md}`;
  return md === '02-29' ? addDays(`${String(y).padStart(4, '0')}-03-01`, -1) : text;
}

/** 從排好的 K 棒裡留下最後 n 個交易日的。 */
export function lastTradingDays(bars: readonly Bar[], n: number): Bar[] {
  let days = 0;
  let previous: TradingDay | undefined;
  for (let i = bars.length - 1; i >= 0; i--) {
    const day = bars[i]!.tradingDay;
    if (day !== previous) {
      days++;
      previous = day;
      if (days > n) return bars.slice(i + 1);
    }
  }
  return bars.slice();
}

/** 1 分 K 照 start 放進排好的陣列：同一個 start 的換掉（收完之後晚到的成交改的是那一根，5-6），新的接在後面。 */
export function upsertBar(bars: Bar[], bar: Bar): void {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.start < bar.start) lo = mid + 1;
    else hi = mid;
  }
  if (bars[lo]?.start === bar.start) bars[lo] = bar;
  else bars.splice(lo, 0, bar);
}

/** 今天形成中的日 K（由報價組）。沒有成交（量是 0、沒有成交價）就沒有。 */
export function formingDaily(instrument: InstrumentId, day: TradingDay, q: Pick<QuoteState, 'open' | 'high' | 'low' | 'close' | 'volume' | 'dataTs' | 'day'>): Bar | undefined {
  if (q.day !== day || q.close === undefined || q.open === undefined || q.high === undefined || q.low === undefined || !q.volume) return undefined;
  const venue = parseInstrumentId(instrument).venue;
  return {
    type: 'bar', v: 0, source: 'core', instrument, interval: '1d', start: localToMicros(venue, day), tradingDay: day, ts: q.dataTs ?? localToMicros(venue, day),
    open: q.open, high: q.high, low: q.low, close: q.close, volume: q.volume, final: false,
  };
}

/** 日 K 接上今天形成中的那一根（伺服器已經有今天的就用伺服器的）。 */
export function withForming(daily: readonly Bar[], forming: Bar | undefined): Bar[] {
  if (!forming) return daily.slice();
  const last = daily.at(-1);
  if (last && last.tradingDay >= forming.tradingDay) return daily.slice();
  return [...daily, forming];
}

export interface SeriesInputData {
  instrument: InstrumentId;
  interval: ChartInterval;
  adjusted: boolean;
  /** 日 K（照時間排好、不重複），含今天形成中的那一根。 */
  daily: readonly Bar[];
  actions: readonly CorporateAction[];
  /** 1 分 K（照時間排好）。 */
  minute: readonly Bar[];
  /** 今天（行情時鐘的交易日）。 */
  today: TradingDay;
}

/** 照週期、還原與預設範圍組出要畫的 K 棒。分 K 沒有還原（adjusted 不理）。 */
export function buildSeries(input: SeriesInputData): Bar[] {
  const { interval } = input;
  if (isMinute(interval)) {
    const minute = lastTradingDays(input.minute, MINUTE_DAYS[interval]);
    return interval === '1m' ? minute : mergeBars(minute, interval);
  }
  const from = yearsBefore(input.today, DAILY_YEARS[interval]);
  const daily = input.adjusted ? adjustDailyBars(input.daily, input.actions) : input.daily.slice();
  if (interval === '1d') return daily.filter((b) => b.tradingDay >= from);
  // 週、月：先合再切，切在期間的開頭（第一根是完整的一週或一個月）。
  return mergeDailyBars(daily, interval).filter((b) => b.tradingDay >= from);
}

/**
 * 日、週、月最新的那一根（今天形成中的日 K 變了時，圖要更新的那一根）。和 buildSeries 走同一條路、只算最後 💡 31 個交易日：
 * 還原時，事件在這一週、這個月的中間，前幾天照樣乘因子（只有日 K 的最新一根因子一定是 1；第一輪審查 R1-M3）。
 */
export function latestPeriodBar(input: Omit<SeriesInputData, 'minute'>): Bar | undefined {
  return buildSeries({ ...input, daily: input.daily.slice(-31), minute: [] }).at(-1);
}
