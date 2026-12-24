// 自編的台指期行情（台指期第 4 段的端對端測試）：包在模擬行情外面，多一檔 TAIFEX:TXFR1。時段、換日照真的期貨市場規則
// （modules/market-taifex），價格與量都是公式算的，不是真的行情。模擬行情自己只有台股那一套時段，所以另外做。
// 資料都是行情時鐘的函式：每 2 秒一筆成交、每 4 秒一次五檔；1 分 K、快照用同一串成交算，畫面上的數字對得起來。
import '../../src/markets.ts';
import { localToMicros, marketDays, MICROS_PER_MINUTE, MICROS_PER_SECOND } from '@istock/sdk';
import type { Adapter, Bar, Book, InstrumentId, LiveKind, MarketClock, MarketData, Micros, Snapshot, Trade, TradingDay } from '@istock/sdk';

export const FUTURE = 'TAIFEX:TXFR1' as InstrumentId;
/** 2026-11-18 結算那一次換月的價差（自編）：新的月份從 11-19 起。 */
export const ROLL_SPREAD = 135;
const SOURCE = 'sim';
const STEP = 2 * MICROS_PER_SECOND;
const days = marketDays('TAIFEX');
const common = (ts: Micros) => ({ v: 0 as const, source: SOURCE, ts });

/** 那一天日盤的收盤價（也是結算價）：每天不一樣，一天差一兩百點。 */
export const settlement = (day: TradingDay): number => {
  const n = localToMicros('TAIFEX', day) / 86_400_000_000;
  return Math.round(23_000 + 260 * Math.sin(n * 0.9) + 120 * Math.sin(n * 2.3));
};
/** 參考價：前一個交易日的結算價。 */
export const referenceOf = (day: TradingDay): number => settlement(days.previous(day));

/** 這個交易日到 until（不含）為止的成交。 */
function* trades(day: TradingDay, from: Micros, until: Micros): Generator<Trade> {
  const start = referenceOf(day);
  const drift = settlement(day) - start;
  let before = 0;
  const total = days.sessions(day).reduce((sum, s) => sum + (s.end - s.start), 0);
  for (const s of days.sessions(day)) {
    for (let ts = from <= s.start ? s.start : s.start + Math.ceil((from - s.start) / STEP) * STEP; ts < Math.min(s.end, until); ts += STEP) {
      const minute = (before + ts - s.start) / MICROS_PER_MINUTE;
      const k = (ts - s.start) / STEP;
      const swing = Math.sin((minute / (total / MICROS_PER_MINUTE)) * Math.PI);
      const price = Math.round(start + drift * (minute / (total / MICROS_PER_MINUTE)) + swing * (70 * Math.sin(minute / 83) + 30 * Math.sin(minute / 21)) + 5 * Math.sin(minute / 3.1) + 2 * Math.sin(k * 1.7));
      yield { type: 'trade', ...common(ts), instrument: FUTURE, price, size: 1 + ((k * 7) % 5) + Math.round((s.id === 'day' ? 12 : 3) * (1 + Math.sin(minute / 11) * Math.sin(minute / 47)) * (ts - s.start < 20 * MICROS_PER_MINUTE ? 2 : 1)), side: k % 3 ? 'buy' : 'sell' };
    }
    before += s.end - s.start;
  }
}

const barsOf = new Map<TradingDay, Bar[]>();
/** 一整天的 1 分 K（1140 根）。 */
export function minuteBars(day: TradingDay): Bar[] {
  let bars = barsOf.get(day);
  if (bars) return bars;
  bars = [];
  for (const t of trades(day, -Infinity, Infinity)) {
    const start = Math.floor(t.ts / MICROS_PER_MINUTE) * MICROS_PER_MINUTE;
    const last = bars.at(-1);
    if (last?.start === start) {
      last.high = Math.max(last.high, t.price); last.low = Math.min(last.low, t.price); last.close = t.price; last.volume += t.size; last.ts = t.ts;
    } else bars.push({ type: 'bar', ...common(t.ts), instrument: FUTURE, interval: '1m', start, tradingDay: day, open: t.price, high: t.price, low: t.price, close: t.price, volume: t.size, final: true });
  }
  barsOf.set(day, bars);
  return bars;
}

/** 今天到現在的開高低收量（快照）。 */
function snapshotAt(now: Micros): Snapshot {
  const tradingDay = days.current(now);
  const snapshot: Snapshot = { type: 'snapshot', ...common(now), instrument: FUTURE, tradingDay, referencePrice: referenceOf(tradingDay), volume: 0 };
  const add = (open: number, high: number, low: number, close: number, volume: number, ts: Micros) => {
    snapshot.open ??= open;
    snapshot.high = Math.max(snapshot.high ?? high, high);
    snapshot.low = Math.min(snapshot.low ?? low, low);
    snapshot.last = close;
    snapshot.volume += volume;
    snapshot.ts = ts;
  };
  const minute = Math.floor(now / MICROS_PER_MINUTE) * MICROS_PER_MINUTE;
  for (const b of minuteBars(tradingDay)) if (b.start < minute) add(b.open, b.high, b.low, b.close, b.volume, b.ts);
  for (const t of trades(tradingDay, minute, now + 1)) add(t.price, t.price, t.price, t.price, t.size, t.ts);
  return snapshot;
}

const bookAt = (ts: Micros, price: number): Book => {
  const level = (side: 1 | -1) => Array.from({ length: 5 }, (_, i) => ({ price: price + side * i + (side > 0 ? 1 : 0), size: 8 + ((i * 13 + Math.floor(ts / STEP) * 3) % 37) }));
  return { type: 'book', ...common(ts), instrument: FUTURE, bids: level(-1), asks: level(1) };
};

/** 包一層：台指期的由這裡答，其他的照原本的模擬行情。 */
export function withFutures(sim: Adapter, clock: MarketClock, emit: (data: MarketData) => void): Adapter {
  const kinds = new Set<LiveKind>();
  let last = clock.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const pump = () => {
    const now = clock.now();
    const from = last + 1;
    last = now;
    if (!kinds.size || now < from) return;
    for (const day of new Set([days.current(from), days.current(now)])) {
      for (const t of trades(day, from, now + 1)) {
        if (kinds.has('trade')) emit(t);
        if (kinds.has('book') && (t.ts / STEP) % 2 === 0) emit(bookAt(t.ts, t.price));
      }
    }
  };
  return {
    ...sim,
    start() { sim.start(); timer = setInterval(pump, 100); },
    stop() { clearInterval(timer); sim.stop(); },
    liveKinds: (instrument) => (instrument === FUTURE ? undefined : sim.liveKinds?.(instrument)),
    async subscribe(instrument, kind) {
      if (instrument !== FUTURE) return sim.subscribe(instrument, kind);
      kinds.add(kind);
      return { ok: true, value: undefined };
    },
    async unsubscribe(instrument, kind) {
      if (instrument !== FUTURE) return sim.unsubscribe(instrument, kind);
      kinds.delete(kind);
    },
    async instruments() {
      const list = await sim.instruments();
      if (!list.ok) return list;
      const now = clock.now();
      const tradingDay = days.current(now);
      list.value.instruments.push({ type: 'instrument', ...common(now), instrument: FUTURE, symbol: 'TXFR1', venue: 'TAIFEX', name: '台指期', kind: 'future', currency: 'TWD', priceDecimals: 0, lotSize: 1, tickRule: 'taifex-tx' });
      list.value.days.push({ type: 'instrumentDay', ...common(now), instrument: FUTURE, tradingDay, referencePrice: referenceOf(tradingDay) });
      return list;
    },
    async snapshots(ids) {
      const others = ids?.filter((id) => id !== FUTURE);
      const list = others && !others.length ? { ok: true as const, value: [] } : await sim.snapshots(others);
      if (list.ok && (!ids || ids.includes(FUTURE))) list.value.push(snapshotAt(clock.now()));
      return list;
    },
    async historyBars(request) {
      if (request.instrument !== FUTURE) return sim.historyBars(request);
      const now = clock.now();
      const from = localToMicros('TAIFEX', request.start), to = localToMicros('TAIFEX', request.end, 24);
      const value: Bar[] = [];
      if (request.interval === '1m') {
        for (let day = request.start; ; day = days.next(day)) {
          if (days.isOpen(day)) value.push(...minuteBars(day).filter((b) => b.start >= from && b.start < to && b.start + MICROS_PER_MINUTE <= now).map((b) => ({ ...b })));
          if (day > request.end) break;
        }
      }
      return { ok: true, value };
    },
  };
}
