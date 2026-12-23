// K 線圖要的序列（docs/tasks/skeleton.md 5b），不碰 DOM、不碰網路，Node 的測試直接跑。
// - 伺服器只有 1 分 K 與日 K：其他分 K（2 分、15 分、自訂的 N 分）由 1 分 K 合；週、月由日 K 合（還原的由還原過的日 K 合）。
// - 今天形成中的日 K 由報價（快照與即時成交）組：開高低收量；伺服器的日 K 在收盤後才寫，今天那一根以報價為準。
// - 每個週期的預設範圍（💡，docs/tasks/first-release-batch1.md 第 1 段）：分 K 不到 5 分的近 5 個交易日、5 分到不到 60 分的近 20 個、
//   60 分以上的近 60 個；日 K 近 2 年、週 K 近 5 年、月 K 近 10 年。
import { addDays, adjustDailyBars, bucketStart, levelBars, localToMicros, mergeBars, mergeDailyBars, MICROS_PER_MINUTE, minutesOf, parseInstrumentId } from '@istock/sdk';
import type { Bar, ChartInterval, ContinuousRoll, CorporateAction, InstrumentId, Micros, MinuteInterval, TradingDay, Venue } from '@istock/sdk';
import type { QuoteState } from './state.ts';

/** 分 K 的預設範圍（交易日數）：天數分三級，同一級的週期之間切換不用再拿資料。 */
export function minuteDays(interval: MinuteInterval): number {
  const n = minutesOf(interval);
  if (n === undefined) throw new Error(`分 K 的週期寫法不對：${interval}`);
  return n < 5 ? 5 : n < 60 ? 20 : 60;
}
/** 日、週、月的預設範圍（年）。 */
export const DAILY_YEARS: Readonly<Record<'1d' | '1w' | '1mo', number>> = { '1d': 2, '1w': 5, '1mo': 10 };
/** 日 K 抓多久（最長的月 K 要 10 年）。 */
export const DAILY_FETCH_YEARS = 10;
export const isMinute = (interval: ChartInterval): interval is MinuteInterval => minutesOf(interval) !== undefined;

/**
 * 排好的 K 棒裡 start 在 [from, to) 的那一段（二分找頭尾，不從頭掃；第 5 段第四輪審查 R4-N5、第一批 B1-1-7）。
 * 回傳 [開始的位置, 結束的位置)。
 */
export function rangeByStart(bars: readonly Bar[], from: Micros, to: Micros): [number, number] {
  const lower = (x: Micros) => {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid]!.start < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const i = lower(from);
  return [i, Math.max(i, lower(to))];
}

/**
 * 排好的 1 分 K 裡，at 所在的那一根 N 分 K（資料中心的 barFor：收到一根 1 分 K 就叫一次）。二分找那一桶，不整檔掃（B1-1-7）。
 */
export function minuteBarAt(bars: readonly Bar[], interval: MinuteInterval, at: Micros, venue: Venue): Bar | undefined {
  const n = minutesOf(interval);
  if (n === undefined) return undefined;
  const start = n === 1 ? at : bucketStart(at, { count: n, unit: 'm' }, venue);
  const [i, j] = rangeByStart(bars, start, start + n * MICROS_PER_MINUTE);
  if (i === j) return undefined;
  if (n === 1) return bars[i]!.start === at ? bars[i] : undefined;
  return mergeBars(bars.slice(i, j), interval)[0];
}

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

/**
 * 換了交易日之後，日 K 從哪一天往後抓、手上留哪幾根：平常從手上最後一根那天往後補（那天之前的留著）；手上沒有、或 refetchAll
 * 的整份重抓 DAILY_FETCH_YEARS 年。refetchAll 給歷史會往前長的商品（指數：伺服器收盤後一晚一晚往前補，docs/tasks/market-index.md
 * 第 3 段），只往後補的話，補完之前打開過的裝置永遠只看得到當時那一段。
 */
export function dailyFetchPlan(base: readonly Bar[] | undefined, today: TradingDay, refetchAll: boolean): { fromDay: TradingDay; keep: Bar[] } {
  if (refetchAll || !base?.length) return { fromDay: yearsBefore(today, DAILY_FETCH_YEARS), keep: [] };
  const fromDay = base.at(-1)!.tradingDay;
  return { fromDay, keep: base.filter((b) => b.tradingDay < fromDay) };
}

/**
 * 今天形成中的日 K（由報價組）。沒有成交（量是 0、沒有成交價）就沒有。
 * priceOnly：成交只有價格、量是 0 的商品（指數），有開高低收就算有成交。
 */
export function formingDaily(instrument: InstrumentId, day: TradingDay, q: Pick<QuoteState, 'open' | 'high' | 'low' | 'close' | 'volume' | 'dataTs' | 'day'> & { cached?: boolean; turnover?: number | undefined }, priceOnly = false): Bar | undefined {
  // 開 App 先畫的那一份（上次存的）不拿來組今天的 K 棒：等伺服器的快照或成交
  if (q.cached || q.day !== day || q.close === undefined || q.open === undefined || q.high === undefined || q.low === undefined || (!q.volume && !priceOnly)) return undefined;
  const venue = parseInstrumentId(instrument).venue;
  return {
    type: 'bar', v: 0, source: 'core', instrument, interval: '1d', start: localToMicros(venue, day), tradingDay: day, ts: q.dataTs ?? localToMicros(venue, day),
    open: q.open, high: q.high, low: q.low, close: q.close, volume: q.volume ?? 0, ...(q.turnover === undefined ? {} : { turnover: q.turnover }), final: false,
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
  /** 到今天為止的換月（期貨近月才有）：以前的月份照價差調平（docs/tasks/taifex-futures.md 第 5 段）；日、週、月和分 K 都調。 */
  rolls?: readonly ContinuousRoll[] | undefined;
  /** 1 分 K（照時間排好）。 */
  minute: readonly Bar[];
  /** 今天（行情時鐘的交易日）。 */
  today: TradingDay;
}

/** 照週期、還原與預設範圍組出要畫的 K 棒。分 K 沒有還原（adjusted 不理）；換月調平每一種都有，不分還原不還原。 */
export function buildSeries(input: SeriesInputData): Bar[] {
  return buildSeriesWithWarmup(input, 0).bars;
}

const level = (bars: Bar[], rolls: readonly ContinuousRoll[] | undefined): Bar[] => (rolls?.length ? levelBars(bars, rolls) : bars);

/**
 * 和 buildSeries 一樣，另外給範圍以前最多 warmup 根（只給指標暖機、不畫；docs/tasks/ma-lines.md 3.5）。
 * 日、週、月才有：手上本來就有 DAILY_FETCH_YEARS 年的日 K。分 K 不給（多拿要查來源）。
 */
export function buildSeriesWithWarmup(input: SeriesInputData, warmup: number): { bars: Bar[]; warmup: Bar[] } {
  const { interval } = input;
  if (isMinute(interval)) {
    const minute = level(lastTradingDays(input.minute, minuteDays(interval)), input.rolls);
    return { bars: interval === '1m' ? minute : mergeBars(minute, interval), warmup: [] };
  }
  const from = yearsBefore(input.today, DAILY_YEARS[interval]);
  const daily = level(input.adjusted ? adjustDailyBars(input.daily, input.actions) : input.daily.slice(), input.rolls);
  // 週、月：先合再切，切在期間的開頭（第一根是完整的一週或一個月）。
  const all = interval === '1d' ? daily : mergeDailyBars(daily, interval);
  let at = all.findIndex((b) => b.tradingDay >= from);
  if (at < 0) at = all.length;
  return { bars: all.slice(at), warmup: warmup > 0 ? all.slice(Math.max(0, at - warmup), at) : [] };
}

/**
 * 日、週、月最新的那一根（今天形成中的日 K 變了時，圖要更新的那一根）。和 buildSeries 走同一條路、只算最後 💡 31 個交易日：
 * 還原時，事件在這一週、這個月的中間，前幾天照樣乘因子（只有日 K 的最新一根因子一定是 1；第一輪審查 R1-M3）。
 */
export function latestPeriodBar(input: Omit<SeriesInputData, 'minute'>): Bar | undefined {
  return buildSeries({ ...input, daily: input.daily.slice(-31), minute: [] }).at(-1);
}
