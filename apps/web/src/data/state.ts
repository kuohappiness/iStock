// 資料中心裡不碰 DOM、不碰網路的部分（docs/tasks/skeleton.md 5a 第 2 點），Node 的測試直接跑（apps/web/tests）。
// - 行情時鐘的推算：hello 與 pong 帶伺服器的行情時鐘，pong 另外量 ping 的來回時間。
// - 一檔的報價：快照與即時成交合起來；每一檔記著手上資料的資料時間，比它舊的快照不用（5-8）。
// - 資料是不是活的：看該活著的那條資料流，不看多久沒成交。
import { ownDayMarket } from './days.ts';
import { kindRules, limitPrices, localParts, mainName, marketDays, marketOf, parseInstrumentId, tickRule } from '@istock/sdk';
import type { Book, ConnectionState, HoldingQuote, Instrument, InstrumentId, Micros, Quote, Snapshot, StreamPosition, Trade, TradingDay } from '@istock/sdk';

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
  /** 今天的累計成交金額（元）：快照的 turnover、成交帶的 cumTurnover；來源沒給是 undefined（大盤指數的量欄寫這個）。 */
  turnover: number | undefined;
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
  /** 有盤外時段的市場：今天正規盤收盤之後已經有別的成交價，之後就算剛好回到收盤價也算盤後的（afterRegular）。 */
  after?: boolean;
}

export const emptyQuote = (instrument: InstrumentId): QuoteState => ({
  instrument, referencePrice: undefined, last: undefined, close: undefined, day: undefined, open: undefined, high: undefined, low: undefined, volume: undefined, turnover: undefined,
  dataTs: undefined, fromSnapshot: true, streamed: false, trial: false, book: undefined, cached: false, partial: false,
});

/**
 * 推來的快照是不是「剛發生的」（自選股的閃色看這個，第一批第 5 段第二輪審查）：(重新)訂閱時伺服器先送 subscribed
 * （帶那條資料流現在的流水號），再補送最新的那一份；那一份的流水號不大於 subscribed 帶的，是補的、不是剛成交。
 */
export function freshSnapshot(subscribed: StreamPosition | undefined, generation: string, seq: number | undefined): boolean {
  return !(subscribed && seq !== undefined && subscribed.generation === generation && seq <= subscribed.seq);
}

/**
 * 有盤外時段的市場：最新價是不是今天正規盤收盤之後才成交的。收盤那一筆在 16:00 過幾秒才到，看時間分不出來，要價格和收盤價不同才算；
 * 差過一次就記著（q.after），不會在價格剛好回到收盤價的那一筆跳回去。
 */
function afterRegular(q: QuoteState): boolean {
  if (q.after) return true;
  if (q.close === undefined || q.last === undefined || q.last === q.close || q.day === undefined || q.dataTs === undefined) return false;
  return marketDays(parseInstrumentId(q.instrument).venue).hasExtended && q.dataTs >= regularEnd(q.instrument, q.day);
}
/** 這個交易日正規盤收盤的時刻。 */
const regularEnd = (instrument: InstrumentId, day: TradingDay): Micros => marketDays(parseInstrumentId(instrument).venue).regular(day).at(-1)!.end;

/** 寫進一份快照（帶試撮價的，成交價那一格用試撮價、標試撮）；比手上的資料舊就不用（參考價例外：手上沒有才補；手上是開 App 先畫的那一份時一律換掉）。回傳有沒有改。 */
export function applySnapshot(q: QuoteState, s: Snapshot): boolean {
  // 只有成交價的那一份（先畫的之後先到了成交）：同一天或之後的快照整份換上，比成交舊也換（開高低量以快照為準）。成交價會短暫回到
  // 快照的，下一筆成交或伺服器推來的快照就跟上；不在裝置上重播成交（對不準快照涵蓋到哪一筆；PR #234 第 4 輪）。前一天的不用。
  if (q.partial && q.day !== undefined && s.tradingDay < q.day) return false;
  if (!q.cached && !q.partial && q.dataTs !== undefined && s.ts < q.dataTs) {
    // 換日時清掉的參考價不讓前一天的快照補回來（第 4 輪）
    if (q.referencePrice === undefined && s.tradingDay === q.day) { q.referencePrice = s.referencePrice; return true; }
    return false;
  }
  q.referencePrice = s.referencePrice;
  // 試撮中（伺服器記著最近一次的試撮價）：成交價那一格顯示試撮價、標試撮，K 線的收盤價照樣是真的成交（applyTrade 的試撮一樣）
  q.last = s.trialPrice ?? s.last;
  // 有盤外時段的市場（美股）：今天那根日 K 的收盤是正規盤的，盤外的成交不算
  q.close = marketDays(parseInstrumentId(s.instrument).venue).hasExtended ? s.regularLast : s.last;
  if (q.day !== s.tradingDay) q.after = false;
  q.day = s.tradingDay;
  q.open = s.open;
  q.high = s.high;
  q.low = s.low;
  q.volume = s.volume;
  q.turnover = s.turnover;
  q.dataTs = s.ts;
  q.fromSnapshot = true;
  q.trial = s.trialPrice !== undefined;
  q.cached = false;
  q.partial = false;
  q.after = afterRegular(q);
  return true;
}

/** 一筆真的成交（不是試撮）接進今天的開高低收量；盤外的（outside）只算量，不算進開高低收。 */
function addToDay(q: QuoteState, t: Trade, outside: boolean): void {
  if (!outside) {
    q.close = t.price;
    q.open ??= t.price;
    q.high = q.high === undefined ? t.price : Math.max(q.high, t.price);
    q.low = q.low === undefined ? t.price : Math.min(q.low, t.price);
  }
  q.volume = t.cumVolume ?? (q.volume ?? 0) + t.size;
  if (t.cumTurnover !== undefined) q.turnover = t.cumTurnover;
}

/**
 * 寫進一筆即時成交。試撮只改成交價與試撮的標記，不改開高低與量。比手上的資料舊（重送的）不用。
 * day 是這一筆的交易日：夜盤的成交算進下一個交易日，不能看日期（資料中心給伺服器說的那一天）。
 */
export function applyTrade(q: QuoteState, t: Trade, day: TradingDay = marketDays(parseInstrumentId(t.instrument).venue).tradingDayOf(t.ts)): boolean {
  if (q.cached) {
    // 手上是開 App 先畫的那一份：開高低量不接著用（可能是更早的），參考價同一天才留；之後只更新成交價，等快照補齊
    if (q.day !== day) q.referencePrice = undefined;
    q.open = undefined; q.high = undefined; q.low = undefined; q.close = undefined; q.volume = undefined; q.turnover = undefined;
    q.day = day; q.dataTs = undefined; q.cached = false; q.partial = true; q.after = false;
  }
  if (q.dataTs !== undefined && t.ts < q.dataTs) return false;
  q.dataTs = t.ts;
  q.fromSnapshot = false;
  // 新的一天的第一筆（含試撮）：昨天的開高低收量與參考價都不接著用，等新的一天的快照（第 3 輪）
  if (q.day !== day) {
    q.referencePrice = undefined;
    q.day = day;
    q.open = undefined; q.high = undefined; q.low = undefined; q.close = undefined; q.volume = undefined; q.turnover = undefined;
    q.after = false;
  }
  q.last = t.price;
  q.trial = t.trial === true;
  if (t.trial) return true;
  const session = marketDays(parseInstrumentId(t.instrument).venue).place(t);
  const outside = session?.extended === true;
  if (q.partial) {
    // 只有成交價：只改成交價與累計量，等快照補齊（盤外的不當成正規盤的收盤）
    if (!outside) q.close = t.price;
    if (t.cumVolume !== undefined) q.volume = t.cumVolume;
    if (t.cumTurnover !== undefined) q.turnover = t.cumTurnover;
    return true;
  }
  addToDay(q, t, outside);
  // 盤後的成交，照來源標的時段分：價格剛好等於收盤價的也算
  if (outside && q.close !== undefined && session.start >= regularEnd(q.instrument, day)) q.after = true;
  return true;
}

/**
 * 算損益用的報價：今天最後一筆真的成交（不用試撮價；今天還沒成交的沒有，有的來源會給前一天的價格）。
 * 開 App 先畫的那一份可能是舊的，不算；接著先到的是試撮時，手上只有存著的參考價，也不算，等快照。
 */
export function tradedOf(q: QuoteState, priceDecimals: number): HoldingQuote | undefined {
  if (q.cached || q.day === undefined || (q.partial && q.close === undefined)) return undefined;
  return { tradingDay: q.day, priceDecimals, last: q.volume === 0 ? undefined : q.close, referencePrice: q.referencePrice };
}

// ---- 資料是不是活的 ----

/** 💡 全市場快照的刷新間隔（伺服器盤中每 30 分鐘一次，apps/server/src/core/snapshots.ts 的 refreshSlots）。 */
export const SNAPSHOT_REFRESH_MS = 30 * 60_000;
/** 💡 只有快照的那一檔，資料時間超過刷新間隔的幾倍算舊。 */
export const STALE_FACTOR = 2;

/** 主要市場盤中刷新快照的時段（8:45～14:00，交易所的時間；休市日不算）。 */
export const inMainHours = (connection: ConnectionState, instrument: InstrumentId, now: Micros): boolean => {
  if (connection.market === 'closed') return false;
  const minute = Math.floor(localParts(now, parseInstrumentId(instrument).venue).microsOfDay / 60_000_000);
  return minute >= 8 * 60 + 45 && minute < 14 * 60;
};

/**
 * 只有快照的那一檔現在會不會刷新，會的話是從什麼時候開始的；之外的時間快照不會再變，不算舊（undefined）。
 * 有夜盤的市場照它自己的時段：開盤後才刷新，伺服器說的「休市」是主要市場的，不看。
 */
export const refreshingSince = (connection: ConnectionState, instrument: InstrumentId, now: Micros): Micros | undefined => {
  if (ownDayMarket(instrument) !== undefined) return marketDays(parseInstrumentId(instrument).venue).at(now)?.start;
  return inMainHours(connection, instrument, now) ? -Infinity : undefined;
};

/**
 * 價格只在這些時候變灰：裝置斷線、來源斷線、它沒有即時訂閱而且快照的資料時間超過刷新間隔的 2 倍。
 * 快照的資料時間取「那一份快照的時間」與「伺服器最近一次刷新成功的時段」的新的那個：很久沒成交的股票，刷新過就不算舊。
 */
export function isLive(connection: ConnectionState, input: { instrument: InstrumentId; subscribed: boolean; dataTs: Micros | undefined; refreshedAt: Micros | undefined; now: Micros }): boolean {
  if (connection.device !== 'open') return false;
  if (connection.source === 'down' || connection.source === 'reconnecting' || connection.market === 'sourceDown') return false;
  if (input.subscribed) return true;
  const since = refreshingSince(connection, input.instrument, input.now);
  if (since === undefined) return true;
  // 伺服器說的刷新時段是主要市場的；有夜盤的市場從開盤算
  const refreshed = ownDayMarket(input.instrument) === undefined ? input.refreshedAt : since;
  const fresh = Math.max(input.dataTs ?? -Infinity, refreshed ?? -Infinity);
  return input.now - fresh <= SNAPSHOT_REFRESH_MS * STALE_FACTOR * 1000;
}

/** subscribed：有即時訂閱。沒有的話價格來自快照（畫面標出是幾點幾分的）。 */
/** realtime：這台收不收得到這一檔的即時成交（自選股第 2 段，資料中心照伺服器的 mode 算），不知道是 undefined；沒給時自己訂了逐筆的算 true。 */
/** outsideNow：有盤外時段的市場現在是哪一段（TradingDays.outsideNow）；沒有盤外的市場是 undefined。 */
export function toQuote(q: QuoteState, info: { symbol?: string; name: string; priceDecimals: number; kind?: string; tickRule?: string } | undefined, live: boolean, subscribed: boolean, realtime?: boolean, outsideNow?: string): Quote {
  const limits = hasLimits(q.instrument, info?.kind) ? limitsOf(q.referencePrice, info) : undefined;
  const limit = limits && limitOf(q.last, q.referencePrice, info);
  const isRealtime = realtime ?? (subscribed ? true : undefined);
  return {
    instrument: q.instrument, name: info ? mainName({ symbol: info.name, ...info, instrument: q.instrument }) : q.instrument, priceDecimals: info?.priceDecimals ?? 2,
    referencePrice: q.referencePrice, last: q.last, open: q.open, high: q.high, low: q.low, volume: q.volume,
    ...(q.turnover === undefined ? {} : { turnover: q.turnover }),
    ...(info?.kind === 'index' ? { index: true as const } : info?.kind === 'future' ? { future: true as const } : {}),
    ts: q.dataTs, ...(q.day === undefined ? {} : { tradingDay: q.day }), fromSnapshot: !subscribed, streamed: q.streamed, live, trial: q.trial,
    ...(limit ? { limit } : {}),
    ...(limits ? limits : {}),
    ...(outsideNow === undefined ? {} : { outside: { now: outsideNow, regularLast: q.close, after: afterRegular(q) ? afterTitle(q.instrument) : undefined } }),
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

/** 這個市場的這一種商品有沒有漲跌停（市場規則寫 priceLimit: false 的沒有；美股）。 */
const hasLimits = (instrument: InstrumentId, kind: string | undefined): boolean =>
  kindRules(parseInstrumentId(instrument).venue, kind as Instrument['kind'])?.priceLimit !== false;

/** 正規盤後面那一段的名稱（盤後）。 */
const afterTitle = (instrument: InstrumentId): string => marketOf(parseInstrumentId(instrument).venue).sessions.at(-1)?.title ?? '盤外';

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
