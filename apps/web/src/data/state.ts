// 資料中心裡不碰 DOM、不碰網路的部分（docs/tasks/skeleton.md 5a 第 2 點），Node 的測試直接跑（apps/web/tests）。
// - 行情時鐘的推算：hello 與 pong 帶伺服器的行情時鐘，pong 另外量 ping 的來回時間。
// - 一檔的報價：快照與即時成交合起來；每一檔記著手上資料的資料時間，比它舊的快照不用（5-8）。
// - 資料是不是活的：看該活著的那條資料流，不看多久沒成交。
import { limitPrices, localParts, parseInstrumentId, tickRule } from '@istock/sdk';
import type { Book, ConnectionState, InstrumentId, Micros, Quote, Snapshot, StreamPosition, Trade, TradingDay } from '@istock/sdk';

// ---- 行情時鐘 ----

export class ClockEstimate {
  #base: { market: Micros; mono: number } | undefined;
  #rtt: number | undefined;
  readonly #localNow: () => number;
  readonly #fallback: () => Micros;

  /** localNow：單調的毫秒（performance.now）；fallback：還沒連上過時用的（裝置的時鐘）。 */
  constructor(localNow: () => number, fallback: () => Micros) {
    this.#localNow = localNow;
    this.#fallback = fallback;
  }

  /** 連上時的 hello：不知道來回時間，用上次量到的一半補（還沒量過就不補）。 */
  hello(now: Micros): void {
    this.#base = { market: now + ((this.#rtt ?? 0) / 2) * 1000, mono: this.#localNow() };
  }

  /** pong：t 是送 ping 時的 localNow。來回時間是負的或太久（💡 超過 5 秒）就不用。 */
  pong(t: number, now: Micros): void {
    const rtt = this.#localNow() - t;
    if (!(rtt >= 0) || rtt > 5000) return;
    this.#rtt = rtt;
    this.#base = { market: now + (rtt / 2) * 1000, mono: this.#localNow() };
  }

  now(): Micros {
    const base = this.#base;
    return base ? Math.round(base.market + (this.#localNow() - base.mono) * 1000) : this.#fallback();
  }

  /** 最近一次的來回時間（毫秒）；還沒量過是 null。 */
  rttMs(): number | null {
    return this.#rtt ?? null;
  }
}

// ---- 一檔的報價 ----

export interface QuoteState {
  instrument: InstrumentId;
  referencePrice: number | undefined;
  last: number | undefined;
  /** 最後一筆真的成交價（不算試撮）：K 線形成中的那一根用它當收盤價（試撮價可能超出今天的最高、最低）。 */
  close: number | undefined;
  /** 開高低收量是哪一個交易日的：換日之後、新的一天的快照或成交到之前，昨天的不能組成今天的 K 棒（第二輪審查 R2-M2）。 */
  day: TradingDay | undefined;
  open: number | undefined;
  high: number | undefined;
  low: number | undefined;
  volume: number | undefined;
  /** 手上資料的資料時間（快照或成交，取新的）。 */
  dataTs: Micros | undefined;
  /** 價格來自快照（最後一次寫進來的是快照）。 */
  fromSnapshot: boolean;
  /** 最後一次寫進來的是即時推來的（逐筆，或伺服器由成交算出來的快照），不是重新拿整份（開 App、重新連上）：自選股只在這種時候閃色（第一批第 5 段）。 */
  streamed: boolean;
  trial: boolean;
  book: Book | undefined;
  /** 開 App 先畫的、上次存在裝置上的那一份（boot.ts）：不算即時；伺服器的快照一到就整份換掉，不比時間新舊。 */
  cached: boolean;
  /**
   * 先畫的那一份之後、伺服器的快照之前先到了成交：只有成交價（與累計量），今天的開高低不完整，不組 K 棒；快照一到就補齊
   * （PR #234 獨立查核 3）。
   */
  partial: boolean;
  /** 只有成交價的那段時間收到的成交（不含試撮；最多 PARTIAL_TRADES_MAX 筆）：比它們早的快照到時，接在快照後面重播（第 3 輪必修）。 */
  partialTrades: Trade[];
}

/** 💡 只有成交價的那段時間最多記幾筆成交（快照通常幾秒內就到；超過時丟最舊的，它們多半早於快照）。 */
export const PARTIAL_TRADES_MAX = 2000;

export const emptyQuote = (instrument: InstrumentId): QuoteState => ({
  instrument, referencePrice: undefined, last: undefined, close: undefined, day: undefined, open: undefined, high: undefined, low: undefined, volume: undefined,
  dataTs: undefined, fromSnapshot: true, streamed: false, trial: false, book: undefined, cached: false, partial: false, partialTrades: [],
});

/**
 * 推來的快照是不是「剛發生的」（自選股的閃色看這個，第一批第 5 段第二輪審查）：(重新)訂閱時伺服器先送 subscribed
 * （帶那條資料流現在的流水號），再補送最新的那一份；那一份的流水號不大於 subscribed 帶的，是補的、不是剛成交。
 */
export function freshSnapshot(subscribed: StreamPosition | undefined, generation: string, seq: number | undefined): boolean {
  return !(subscribed && seq !== undefined && subscribed.generation === generation && seq <= subscribed.seq);
}

/** 寫進一份快照；比手上的資料舊就不用（參考價例外：手上沒有才補；手上是開 App 先畫的那一份時一律換掉）。回傳有沒有改。 */
export function applySnapshot(q: QuoteState, s: Snapshot): boolean {
  if (q.partial && q.dataTs !== undefined && s.ts < q.dataTs) {
    // 只有成交價的那一份（先畫的之後先到了成交）：同一天、比成交早的快照照樣補上參考價與開高低量，成交價留新的（PR #234 第 2 輪 1）
    // 快照之後的成交接在快照後面重播：最高最低、量、開盤價（快照時還沒成交）都算進去；成交價與資料時間留成交的（第 3 輪必修）
    if (s.tradingDay !== q.day) return false;
    const { last, trial, dataTs, partialTrades } = q;
    q.referencePrice = s.referencePrice;
    q.close = s.last;
    q.open = s.open;
    q.high = s.high;
    q.low = s.low;
    q.volume = s.volume;
    for (const t of partialTrades) if (t.ts > s.ts) addToDay(q, t);
    q.last = last;
    q.trial = trial;
    q.dataTs = dataTs;
    q.partial = false;
    q.partialTrades = [];
    return true;
  }
  if (!q.cached && q.dataTs !== undefined && s.ts < q.dataTs) {
    if (q.referencePrice === undefined) { q.referencePrice = s.referencePrice; return true; }
    return false;
  }
  q.referencePrice = s.referencePrice;
  q.last = s.last;
  q.close = s.last;
  q.day = s.tradingDay;
  q.open = s.open;
  q.high = s.high;
  q.low = s.low;
  q.volume = s.volume;
  q.dataTs = s.ts;
  q.fromSnapshot = true;
  q.trial = false;
  q.cached = false;
  q.partial = false;
  q.partialTrades = [];
  return true;
}

/** 一筆真的成交（不是試撮）接進今天的開高低收量。 */
function addToDay(q: QuoteState, t: Trade): void {
  q.close = t.price;
  q.open ??= t.price;
  q.high = q.high === undefined ? t.price : Math.max(q.high, t.price);
  q.low = q.low === undefined ? t.price : Math.min(q.low, t.price);
  q.volume = t.cumVolume ?? (q.volume ?? 0) + t.size;
}

/** 寫進一筆即時成交。試撮只改成交價與試撮的標記，不改開高低與量。比手上的資料舊（重送的）不用。 */
export function applyTrade(q: QuoteState, t: Trade): boolean {
  const day = localParts(t.ts, parseInstrumentId(t.instrument).venue).day;
  if (q.cached) {
    // 手上是開 App 先畫的那一份：開高低量不接著用（可能是更早的），參考價同一天才留；之後只更新成交價，等快照補齊
    if (q.day !== day) q.referencePrice = undefined;
    q.open = undefined; q.high = undefined; q.low = undefined; q.close = undefined; q.volume = undefined;
    q.day = day; q.dataTs = undefined; q.cached = false; q.partial = true; q.partialTrades = [];
  }
  if (q.dataTs !== undefined && t.ts < q.dataTs) return false;
  q.dataTs = t.ts;
  q.fromSnapshot = false;
  // 新的一天的第一筆（含試撮）：昨天的開高低收量與參考價都不接著用，等新的一天的快照（台股沒有夜盤，成交時間的日期就是交易日；第 3 輪）
  if (q.day !== day) {
    q.referencePrice = undefined;
    q.day = day;
    q.open = undefined; q.high = undefined; q.low = undefined; q.close = undefined; q.volume = undefined;
    q.partialTrades = [];
  }
  q.last = t.price;
  q.trial = t.trial === true;
  if (t.trial) return true;
  if (q.partial) {
    // 只有成交價：只改成交價與累計量，記下這筆，等快照到時重播
    q.close = t.price;
    if (t.cumVolume !== undefined) q.volume = t.cumVolume;
    q.partialTrades.push(t);
    if (q.partialTrades.length > PARTIAL_TRADES_MAX) q.partialTrades.shift();
    return true;
  }
  addToDay(q, t);
  return true;
}

// ---- 資料是不是活的 ----

/** 💡 全市場快照的刷新間隔（伺服器盤中每 30 分鐘一次，apps/server/src/core/snapshots.ts 的 refreshSlots）。 */
export const SNAPSHOT_REFRESH_MS = 30 * 60_000;
/** 💡 只有快照的那一檔，資料時間超過刷新間隔的幾倍算舊。 */
export const STALE_FACTOR = 2;

/** 只有快照的那一檔，在這段時間裡（台北時間 08:45～14:00）才會刷新；之外的時間快照不會再變，不算舊。 */
/** 伺服器盤中刷新快照的時段（8:45～14:00，交易所的時間）。 */
export const inRefreshHours = (instrument: InstrumentId, now: Micros): boolean => {
  const minute = Math.floor(localParts(now, parseInstrumentId(instrument).venue).microsOfDay / 60_000_000);
  return minute >= 8 * 60 + 45 && minute < 14 * 60;
};

/**
 * 價格只在這些時候變灰：裝置斷線、來源斷線、它沒有即時訂閱而且快照的資料時間超過刷新間隔的 2 倍。
 * 快照的資料時間取「那一份快照的時間」與「伺服器最近一次刷新成功的時段」的新的那個：很久沒成交的股票，刷新過就不算舊。
 */
export function isLive(connection: ConnectionState, input: { instrument: InstrumentId; subscribed: boolean; dataTs: Micros | undefined; refreshedAt: Micros | undefined; now: Micros }): boolean {
  if (connection.device !== 'open') return false;
  if (connection.source === 'down' || connection.source === 'reconnecting' || connection.market === 'sourceDown') return false;
  if (input.subscribed) return true;
  if (connection.market === 'closed' || !inRefreshHours(input.instrument, input.now)) return true;
  const fresh = Math.max(input.dataTs ?? -Infinity, input.refreshedAt ?? -Infinity);
  return input.now - fresh <= SNAPSHOT_REFRESH_MS * STALE_FACTOR * 1000;
}

/** subscribed：有即時訂閱。沒有的話價格來自快照（畫面標出是幾點幾分的）。 */
/** realtime：這台收不收得到這一檔的即時成交（自選股第 2 段，資料中心照伺服器的 mode 算），不知道是 undefined；沒給時自己訂了逐筆的算 true。 */
export function toQuote(q: QuoteState, info: { name: string; priceDecimals: number; kind?: string; tickRule?: string } | undefined, live: boolean, subscribed: boolean, realtime?: boolean): Quote {
  const limits = limitsOf(q.referencePrice, info);
  const limit = limitOf(q.last, q.referencePrice, info);
  const isRealtime = realtime ?? (subscribed ? true : undefined);
  return {
    instrument: q.instrument, name: info?.name ?? q.instrument, priceDecimals: info?.priceDecimals ?? 2,
    referencePrice: q.referencePrice, last: q.last, open: q.open, high: q.high, low: q.low, volume: q.volume,
    ts: q.dataTs, fromSnapshot: !subscribed, streamed: q.streamed, live, trial: q.trial,
    ...(limit ? { limit } : {}),
    ...(limits ? limits : {}),
    ...(isRealtime === undefined ? {} : { realtime: isRealtime }),
    ...(q.cached ? { cached: true } : {}),
  };
}

/**
 * 成交價是不是剛好在漲停、跌停（手機自選股那一列淡淡的底色）：股票的漲跌幅度是參考價的 10%，照升降單位往內取（model 的 limitPrices）。
 * 其他商品（ETF、權證、指數）的漲跌幅規定不一樣，不算；升降單位的規則認不得也不算。
 */
export function limitOf(last: number | undefined, reference: number | undefined, info: { kind?: string; tickRule?: string } | undefined): 'up' | 'down' | undefined {
  const limits = limitsOf(reference, info);
  if (last === undefined || !limits) return undefined;
  return last >= limits.limitUp ? 'up' : last <= limits.limitDown ? 'down' : undefined;
}

/** 漲停、跌停價（股票才算，規則同 limitOf）；算不出來是 undefined。 */
export function limitsOf(reference: number | undefined, info: { kind?: string; tickRule?: string } | undefined): { limitUp: number; limitDown: number } | undefined {
  if (reference === undefined || info?.kind !== 'stock' || !info.tickRule) return undefined;
  try { return limitPrices(tickRule(info.tickRule), reference); } catch { return undefined; }
}

// ---- 逐筆 ----

/** 💡 每一檔在記憶體裡留幾筆逐筆。 */
export const TAPE_LIMIT = 200;

export interface TapeState { trades: Trade[]; gaps: number[]; generation: string | undefined; lastSeq: number }

export const emptyTape = (): TapeState => ({ trades: [], gaps: [], generation: undefined, lastSeq: -1 });

/**
 * 一筆逐筆進來：同一個世代裡流水號不大於最後一筆的丟掉（重送的），換世代或收到 reset 時標一個缺口。
 * 回傳有沒有加進去。
 */
export function addTrade(tape: TapeState, generation: string, trade: Trade): boolean {
  const seq = trade.seq ?? -1;
  if (tape.generation !== generation) {
    if (tape.generation !== undefined && tape.trades.length) tape.gaps.push(tape.trades.length);
    tape.generation = generation;
    tape.lastSeq = -1;
  } else if (seq <= tape.lastSeq) return false;
  tape.lastSeq = seq;
  tape.trades.push(trade);
  if (tape.trades.length > TAPE_LIMIT) {
    const drop = tape.trades.length - TAPE_LIMIT;
    tape.trades.splice(0, drop);
    tape.gaps = tape.gaps.map((g) => g - drop).filter((g) => g > 0);
  }
  return true;
}

/** subscribed（新訂的、或重連後的）：記下世代與流水號；世代和手上的不同、手上又有資料，就是缺口。 */
export function startTape(tape: TapeState, generation: string, seq: number): void {
  if (tape.generation === generation && seq <= tape.lastSeq) return;
  if (tape.generation !== undefined && tape.trades.length && (tape.generation !== generation || seq > tape.lastSeq)) tape.gaps.push(tape.trades.length);
  tape.generation = generation;
  tape.lastSeq = seq;
}

/** reset：補不回來了，標一個缺口、從 seq 之後接。 */
export function resetTape(tape: TapeState, generation: string, seq: number): void {
  if (tape.trades.length && tape.gaps.at(-1) !== tape.trades.length) tape.gaps.push(tape.trades.length);
  tape.generation = generation;
  tape.lastSeq = seq;
}
