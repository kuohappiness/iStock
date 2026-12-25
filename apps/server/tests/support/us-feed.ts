// 自編的美股行情（美股第 3 段的端對端測試與截圖）：包在模擬行情外面，多一個清單留在伺服器的市場。時段、換日、提早收盤照真的美股市場規則
// （modules/market-us），價格與量都是公式算的（每一檔照代號算出自己的一套），不是真的行情。
// 資料都是行情時鐘的函式：成交、買賣價、1 分 K、快照用同一串成交算，畫面上的數字對得起來。和 futures-feed.ts 同一種做法。
import '../../src/markets.ts';
import { localToMicros, marketDays, MICROS_PER_MINUTE, MICROS_PER_SECOND } from '@istock/sdk';
import type { Adapter, Bar, Book, Instrument, InstrumentId, LiveKind, MarketClock, MarketData, Micros, SessionTime, Snapshot, Trade, TradingDay } from '@istock/sdk';

export const SPY = 'US:SPY' as InstrumentId;
export const NVDA = 'US:NVDA' as InstrumentId;
const SOURCE = 'sim';
const days = marketDays('US');
const common = (ts: Micros) => ({ v: 0 as const, source: SOURCE, ts });

/** 查得到名稱的（自編的英文短名），其他的名稱就寫代號加 Inc。quiet：盤外完全沒有成交。 */
const NAMES: Record<string, { name: string; kind: 'stock' | 'etf'; price: number; quiet?: true }> = {
  SPY: { name: 'Sample 500 ETF', kind: 'etf', price: 690 }, QQQ: { name: 'Sample 100 ETF', kind: 'etf', price: 620 },
  NVDA: { name: 'Sample Chip', kind: 'stock', price: 180 }, AAPL: { name: 'Sample Fruit', kind: 'stock', price: 270 }, F: { name: 'Sample Motor', kind: 'stock', price: 13 },
  THIN: { name: 'Sample Quiet', kind: 'stock', price: 40, quiet: true },
};
/** 整個市場的清單：上面幾檔，加上一些開頭是 S 的湊數。 */
export const SYMBOLS: readonly string[] = [...Object.keys(NAMES), 'BRK.B', ...Array.from({ length: 40 }, (_, i) => `S${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + ((i * 7) % 26))}`)];

const symbolOf = (id: InstrumentId) => id.slice(id.indexOf(':') + 1);
const isUs = (id: InstrumentId) => id.startsWith('US:');
/** 代號算出來的 0～1，每一檔走勢不一樣。 */
const seedOf = (id: InstrumentId) => ([...symbolOf(id)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 9973, 7) % 1000) / 1000;
const cents = (dollars: number) => Math.round(dollars * 100) * 100;

/** 那一天正規盤的收盤價（4 位小數的整數，落在一分錢上）。 */
export function closeOf(id: InstrumentId, day: TradingDay): number {
  const n = localToMicros('US', day) / 86_400_000_000;
  const s = seedOf(id) * 6;
  return cents((NAMES[symbolOf(id)]?.price ?? 20 + 200 * seedOf(id)) * (1 + 0.022 * Math.sin(n * 0.7 + s) + 0.011 * Math.sin(n * 1.9 + s * 2)));
}
/** 參考價：前一個交易日正規盤的收盤。 */
export const referenceOf = (id: InstrumentId, day: TradingDay): number => closeOf(id, days.previous(day));

const stepOf = (s: SessionTime) => (s.extended ? 20 : 4) * MICROS_PER_SECOND;
/** 這個交易日 [from, until) 的成交。盤前、夜盤從參考價慢慢走到開盤價，正規盤走到收盤價，盤後從收盤價走開；都是同一條線接起來的。 */
function* trades(id: InstrumentId, day: TradingDay, from: Micros, until: Micros): Generator<Trade> {
  const reference = referenceOf(id, day), close = closeOf(id, day);
  const open = cents((reference + (close - reference) * 0.45) / 10_000);
  const s = seedOf(id) * 6;
  const ends: Record<string, [number, number]> = { overnight: [reference, (reference + open) / 2], pre: [(reference + open) / 2, open], regular: [open, close], post: [close, close * (1 + 0.006 * Math.sin(s + 1.2))] };
  for (const part of days.sessions(day)) {
    if (part.extended && NAMES[symbolOf(id)]?.quiet) continue;
    const step = stepOf(part), length = part.end - part.start;
    const [a, b] = ends[part.id]!;
    for (let ts = from <= part.start ? part.start : part.start + Math.ceil((from - part.start) / step) * step; ts < Math.min(part.end, until); ts += step) {
      const x = (ts - part.start) / length, k = (ts - part.start) / step;
      const wave = Math.sin(Math.PI * x) * (part.extended ? 0.0016 : 0.005) * (Math.sin(x * 13 + s) + 0.4 * Math.sin(x * 47 + s * 3)) + (part.extended ? 0.00008 : 0.0002) * Math.sin(k * 1.7) * Math.sin(Math.PI * x);
      const size = part.extended ? 1 + ((k * 7) % 90) : Math.round((200 + 150 * Math.sin(k / 31) * Math.sin(k / 130)) * (x < 0.06 || x > 0.94 ? 4 : 1));
      yield { type: 'trade', ...common(ts), instrument: id, price: cents((a + (b - a) * x) * (1 + wave) / 10_000), size, side: k % 3 ? 'buy' : 'sell', marketSession: part.id };
    }
  }
}

const barsOf = new Map<string, Bar[]>();
/** 一整天的 1 分 K（四個時段都有）。 */
export function minuteBars(id: InstrumentId, day: TradingDay): Bar[] {
  const key = `${id}|${day}`;
  let bars = barsOf.get(key);
  if (bars) return bars;
  bars = [];
  for (const t of trades(id, day, -Infinity, Infinity)) {
    const start = Math.floor(t.ts / MICROS_PER_MINUTE) * MICROS_PER_MINUTE;
    const last = bars.at(-1);
    if (last?.start === start) {
      last.high = Math.max(last.high, t.price); last.low = Math.min(last.low, t.price); last.close = t.price; last.volume += t.size; last.ts = t.ts;
    } else bars.push({ type: 'bar', ...common(t.ts), instrument: id, interval: '1m', start, tradingDay: day, open: t.price, high: t.price, low: t.price, close: t.price, volume: t.size, final: true });
  }
  barsOf.set(key, bars);
  return bars;
}
/** 正規盤的那幾根（日 K 只算這些）。 */
export function regularBars(id: InstrumentId, day: TradingDay): Bar[] {
  const parts = days.regular(day);
  return minuteBars(id, day).filter((b) => parts.some((p) => b.start >= p.start && b.start < p.end));
}

/** 今天到現在的快照：開高低與 regularLast 只算正規盤。 */
export function snapshotAt(id: InstrumentId, now: Micros): Snapshot {
  const tradingDay = days.current(now);
  const snapshot: Snapshot = { type: 'snapshot', ...common(now), instrument: id, tradingDay, referencePrice: referenceOf(id, tradingDay), volume: 0 };
  const regular = days.regular(tradingDay);
  for (const b of minuteBars(id, tradingDay)) {
    if (b.start > now) break;
    if (b.start + MICROS_PER_MINUTE > now) {
      for (const t of trades(id, tradingDay, b.start, now + 1)) add({ ...b, open: t.price, high: t.price, low: t.price, close: t.price, volume: t.size, ts: t.ts });
    } else add(b);
  }
  function add(b: Bar): void {
    snapshot.last = b.close;
    snapshot.volume += b.volume;
    snapshot.ts = b.ts;
    if (!regular.some((p) => b.start >= p.start && b.start < p.end)) return;
    snapshot.open ??= b.open;
    snapshot.high = Math.max(snapshot.high ?? b.high, b.high);
    snapshot.low = Math.min(snapshot.low ?? b.low, b.low);
    snapshot.regularLast = b.close;
  }
  return snapshot;
}

const instrumentOf = (id: InstrumentId): Instrument => {
  const known = NAMES[symbolOf(id)];
  return { type: 'instrument', ...common(0), instrument: id, symbol: symbolOf(id), venue: 'US', name: known?.name ?? `${symbolOf(id)} Inc`, kind: known?.kind ?? 'stock', currency: 'USD', priceDecimals: 4, lotSize: 1, tickRule: 'us-stock' };
};

/** 包一層：美股的由這裡答，其他的照原本的模擬行情。detailsDelay：查商品資料要多久（毫秒），看得到「先加進去、名稱晚一點才到」。 */
export function withUs(sim: Adapter, clock: MarketClock, emit: (data: MarketData) => void, detailsDelay = 0): Adapter {
  const kinds = new Map<InstrumentId, Set<LiveKind>>();
  let last = clock.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const pump = () => {
    const now = clock.now();
    const from = last + 1;
    last = now;
    if (now < from) return;
    for (const [id, wants] of kinds) {
      for (const day of new Set([days.current(from), days.current(now)])) {
        for (const t of trades(id, day, from, now + 1)) {
          if (wants.has('trade')) emit(t);
          if (wants.has('book')) emit({ type: 'book', ...common(t.ts), instrument: id, bids: [{ price: t.price - 100, size: 3 + (t.size % 40) }], asks: [{ price: t.price + 100, size: 5 + ((t.size * 3) % 40) }] } satisfies Book);
        }
      }
    }
  };
  return {
    ...sim,
    start() { sim.start(); timer = setInterval(pump, 100); },
    stop() { clearInterval(timer); sim.stop(); },
    liveKinds: (id) => (isUs(id) ? undefined : sim.liveKinds?.(id)),
    async subscribe(id, kind) {
      if (!isUs(id)) return sim.subscribe(id, kind);
      kinds.set(id, (kinds.get(id) ?? new Set()).add(kind));
      return { ok: true, value: undefined };
    },
    async unsubscribe(id, kind) {
      if (!isUs(id)) return sim.unsubscribe(id, kind);
      const wants = kinds.get(id);
      wants?.delete(kind);
      if (!wants?.size) kinds.delete(id);
    },
    catalog: async () => ({ ok: true, value: SYMBOLS.map((symbol) => ({ symbol, exchange: 'NYSE' })) }),
    async details(list) {
      if (detailsDelay) await new Promise((r) => setTimeout(r, detailsDelay));
      const now = clock.now();
      const tradingDay = days.current(now);
      const ids = list.map((x) => x.instrument).filter((id) => SYMBOLS.includes(symbolOf(id)));
      return { ok: true, value: { instruments: ids.map(instrumentOf), days: ids.map((id) => ({ type: 'instrumentDay', ...common(now), instrument: id, tradingDay, referencePrice: referenceOf(id, tradingDay) })) } };
    },
    async snapshots(ids) {
      const others = ids?.filter((id) => !isUs(id));
      const list = others && !others.length ? { ok: true as const, value: [] } : await sim.snapshots(others);
      if (list.ok) for (const id of ids ?? []) if (isUs(id)) list.value.push(snapshotAt(id, clock.now()));
      return list;
    },
    async historyBars(request) {
      if (!isUs(request.instrument)) return sim.historyBars(request);
      const now = clock.now();
      const value: Bar[] = [];
      if (request.interval === '1m') {
        for (let day = request.start; day <= request.end; day = days.next(day)) if (days.isOpen(day)) value.push(...minuteBars(request.instrument, day).filter((b) => b.start + MICROS_PER_MINUTE <= now).map((b) => ({ ...b })));
      }
      return { ok: true, value };
    },
  };
}
