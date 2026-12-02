// `shioaji` 程式的 HTTP 與 SSE 格式，和換成標準格式的換算（docs/tasks/skeleton.md 6a 第 1～3 點；草案各欄的「永豐」）。
//
// ⚠ 欄位名稱與形狀還沒和鎖定版本的 /openapi.json 核對過：6b 在 Windows 的執行機上跑過，它沒登入就不聽（假金鑰登不進去就結束），
//   所以 /openapi.json 要等第 8 段在使用者的電腦上登入之後拿（握手）。這裡照官方說明與程式裡的型別名稱寫
//   （Python 套件的 _core.pyi、程式裡的 SnapshotData 22 欄、UsageOut 4 欄、KBarsRequest 4 欄、TickSTKv1、BidAskSTKv1），
//   格式只寫在這一個檔：核對出不一樣時只改這裡與假的 shioaji（tests/support/fake-shioaji.ts），轉接器的其他部分不動。
//
// 換算（草案 1.2～1.5、2.3、2.4、2.6、7.11）：
// - 時間：不帶時區的台北時間文字（小數的位數不固定）→ epoch 微秒；SSE 的日期與時間分成兩欄。
// - 價格：SSE 是文字（"48.35" 逐字換成 4835，沒有誤差），快照與歷史 K 是數字（四捨五入到小數位數）；不在升降單位上的記警告。
// - 數量：整股的推播、快照、歷史 K 是張，乘上 lotSize 換成股；盤中零股（intraday_odd）本來就是股。
// - 歷史 K 標在 K 棒結束的時間，換成開始（減一根的長度）。
import { localTextToMicros, MICROS_PER_MINUTE, normalizePrice, tickRule } from '@istock/sdk';
import type { Bar, Book, BookLevel, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, SourceUsage, Trade, TradingDay, Venue } from '@istock/sdk';

export const SOURCE = 'sinopac';

// ── 允許清單（6-2）：只呼叫這幾個「方法加路徑」；下單、上傳應用程式、AI 代理之類的路徑一律不呼叫。──────────
export const ALLOWED: readonly (readonly [method: 'GET' | 'POST', path: string])[] = [
  ['GET', '/api/v1/health'],
  ['GET', '/api/v1/info'],
  ['GET', '/api/v1/auth/usage'],
  ['GET', '/api/v1/data/contracts'],
  ['POST', '/api/v1/data/snapshots'],
  ['POST', '/api/v1/data/kbars'],
  ['POST', '/api/v1/stream/subscribe'],
  ['POST', '/api/v1/stream/unsubscribe'],
  ['GET', '/api/v1/stream/data'],
  // 握手時存下它的介面說明（第 8 段）。
  ['GET', '/openapi.json'],
];
export const isAllowed = (method: string, path: string): boolean => ALLOWED.some(([m, p]) => m === method && p === path);

// ── 形狀 ─────────────────────────────────────────────────────────────

export type WireExchange = 'TSE' | 'OTC';

export interface WireInfo { version?: string; simulation: boolean }
export interface WireUsage { connections: number; bytes: number; limit_bytes: number; remaining_bytes: number }

/** 商品資料（股票）：每頁 page_size 筆。 */
export interface WireContract {
  code: string;
  symbol?: string;
  name: string;
  exchange: WireExchange;
  category?: string;
  unit: number;
  reference: number;
  limit_up: number;
  limit_down: number;
  update_date: string;
  day_trade?: string;
}
export interface WireContractsPage { contracts: WireContract[]; total: number; page: number; page_size: number }

export interface WireContractRef { security_type: 'STK'; exchange: WireExchange; code: string }

/** 快照（數字的價格；量是張）。 */
export interface WireSnapshot {
  ts: string;
  code: string;
  exchange: WireExchange;
  open: number;
  high: number;
  low: number;
  close: number;
  tick_type: string;
  change_price: number;
  change_rate: number;
  change_type: string;
  average_price: number;
  volume: number;
  total_volume: number;
  amount: number;
  total_amount: number;
  yesterday_volume: number;
  buy_price: number;
  buy_volume: number;
  sell_price: number;
  sell_volume: number;
  volume_ratio: number;
}
export interface WireSnapshotsResponse { snapshots: WireSnapshot[] }

export interface WireKBarsRequest { security_type: 'STK'; code: string; start: TradingDay; end: TradingDay }
/** 歷史 K：一欄一個陣列，欄位名稱首字大寫，ts 是 K 棒結束的台北時間文字；量是張。 */
export interface WireKBars { ts: string[]; Open: number[]; High: number[]; Low: number[]; Close: number[]; Volume: number[]; Amount: number[] }

export interface WireSubscribe { security_type: 'STK'; exchange: WireExchange; code: string; quote_type: 'tick' | 'bidask'; intraday_odd: boolean }

/** SSE 的成交（事件名稱 tick_stk）：價格是文字，日期與時間分成兩欄。 */
export interface WireTick {
  code: string;
  exchange?: WireExchange;
  date: string;
  time: string;
  close: string;
  volume: number;
  total_volume: number;
  amount?: string;
  total_amount?: string;
  tick_type: number;
  simtrade: boolean;
  intraday_odd: boolean;
  suspend?: boolean;
}
/** SSE 的五檔（事件名稱 bidask_stk）。 */
export interface WireBidAsk {
  code: string;
  exchange?: WireExchange;
  date: string;
  time: string;
  bid_price: string[];
  bid_volume: number[];
  ask_price: string[];
  ask_volume: number[];
  simtrade: boolean;
  intraday_odd: boolean;
  suspend?: boolean;
}

export const SSE_TICK = 'tick_stk';
export const SSE_BIDASK = 'bidask_stk';

// ── 代號 ─────────────────────────────────────────────────────────────

export const venueOf = (exchange: WireExchange): Venue => (exchange === 'OTC' ? 'TPEX' : 'TWSE');
export const exchangeOf = (venue: Venue): WireExchange | undefined => (venue === 'TWSE' ? 'TSE' : venue === 'TPEX' ? 'OTC' : undefined);
export const instrumentId = (exchange: WireExchange, code: string): InstrumentId => `${venueOf(exchange)}:${code}`;

// ── 換算 ─────────────────────────────────────────────────────────────

export interface Warning { code: string; message: string }

/** 台北時間文字 → epoch 微秒；格式不對時回 undefined（記警告由呼叫的人決定）。 */
export function wireTime(text: string): Micros | undefined {
  try { return localTextToMicros(text, 'TWSE'); } catch { return undefined; }
}

/** 台股的 ETF 代號是 00 開頭（骨架只分這兩種；其他種類之後照商品資料的 category 再分）。 */
export const tickRuleFor = (code: string) => (code.startsWith('00') ? 'tw-etf' : 'tw-stock');

/** 價格換成整數：文字逐字換算、數字四捨五入；不在升降單位上（rule 是那一檔的升降單位）的記警告（價格照樣回傳）。 */
export function wirePrice(input: string | number | undefined, rule: string, warnings: Warning[]): number | undefined {
  const result = normalizePrice(input, tickRule(rule));
  warnings.push(...result.warnings);
  return result.value;
}

/** 張 → 股（盤中零股本來就是股）。 */
export const wireShares = (volume: number, lotSize: number, oddLot = false): number => (oddLot ? volume : volume * lotSize);

export function toInstrument(c: WireContract, ts: Micros): { instrument: Instrument; day: InstrumentDay | undefined; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const id = instrumentId(c.exchange, c.code);
  const rule = tickRuleFor(c.code);
  const instrument: Instrument = {
    type: 'instrument', v: 0, source: SOURCE, ts, instrument: id, symbol: c.code, venue: venueOf(c.exchange), name: c.name,
    kind: rule === 'tw-etf' ? 'etf' : 'stock', currency: 'TWD', priceDecimals: 2, lotSize: c.unit > 0 ? c.unit : 1000, tickRule: rule,
  };
  if (c.category) instrument.industry = c.category;
  const tradingDay = c.update_date.replaceAll('/', '-');
  const reference = wirePrice(c.reference, rule, warnings);
  if (reference === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(tradingDay)) {
    warnings.push({ code: 'contract.invalid', message: '商品資料沒有參考價或日期' });
    return { instrument, day: undefined, warnings };
  }
  const day: InstrumentDay = { type: 'instrumentDay', v: 0, source: SOURCE, ts, instrument: id, tradingDay, referencePrice: reference };
  const up = wirePrice(c.limit_up, rule, warnings);
  const down = wirePrice(c.limit_down, rule, warnings);
  if (up !== undefined) day.limitUp = up;
  if (down !== undefined) day.limitDown = down;
  if (c.day_trade === 'Yes') day.dayTrade = 'both';
  else if (c.day_trade === 'OnlyBuy') day.dayTrade = 'buyFirst';
  else if (c.day_trade === 'No') day.dayTrade = 'none';
  return { instrument, day, warnings };
}

export function toSnapshot(s: WireSnapshot, tradingDay: TradingDay, referencePrice: number, lotSize: number, rule: string, warnings: Warning[]): Snapshot | undefined {
  const ts = wireTime(s.ts);
  if (ts === undefined) { warnings.push({ code: 'time.invalid', message: '快照的時間格式不對' }); return undefined; }
  const snap: Snapshot = {
    type: 'snapshot', v: 0, source: SOURCE, ts, instrument: instrumentId(s.exchange, s.code), tradingDay, referencePrice,
    volume: wireShares(s.total_volume, lotSize),
  };
  const set = (field: 'last' | 'open' | 'high' | 'low' | 'bidPrice' | 'askPrice', value: number) => {
    const price = wirePrice(value, rule, warnings);
    if (price !== undefined) snap[field] = price;
  };
  set('last', s.close);
  set('open', s.open);
  set('high', s.high);
  set('low', s.low);
  set('bidPrice', s.buy_price);
  set('askPrice', s.sell_price);
  if (snap.bidPrice !== undefined) snap.bidSize = wireShares(s.buy_volume, lotSize);
  if (snap.askPrice !== undefined) snap.askSize = wireShares(s.sell_volume, lotSize);
  if (Number.isFinite(s.total_amount) && s.total_amount > 0) snap.turnover = Math.round(s.total_amount);
  return snap;
}

/** 歷史 1 分 K：ts 是結束的時間，換成開始（減一分鐘）。tradingDay 由呼叫的人照開始的時間算。 */
export function toBars(instrument: InstrumentId, rule: string, k: WireKBars, lotSize: number, dayOf: (ts: Micros) => TradingDay, warnings: Warning[]): Bar[] {
  const out: Bar[] = [];
  const n = k.ts.length;
  for (const column of [k.Open, k.High, k.Low, k.Close, k.Volume]) {
    if (column.length !== n) { warnings.push({ code: 'kbars.shape', message: '歷史 K 各欄的長度不一樣' }); return []; }
  }
  for (let i = 0; i < n; i++) {
    const end = wireTime(k.ts[i]!);
    if (end === undefined) { warnings.push({ code: 'time.invalid', message: '歷史 K 的時間格式不對' }); continue; }
    const start = end - MICROS_PER_MINUTE;
    const open = wirePrice(k.Open[i], rule, warnings);
    const high = wirePrice(k.High[i], rule, warnings);
    const low = wirePrice(k.Low[i], rule, warnings);
    const close = wirePrice(k.Close[i], rule, warnings);
    if (open === undefined || high === undefined || low === undefined || close === undefined) continue;
    const bar: Bar = {
      type: 'bar', v: 0, source: SOURCE, ts: end, instrument, interval: '1m', start, tradingDay: dayOf(start),
      open, high, low, close, volume: wireShares(k.Volume[i]!, lotSize), final: true,
    };
    const amount = k.Amount[i];
    if (amount !== undefined && Number.isFinite(amount) && amount > 0) bar.turnover = Math.round(amount);
    out.push(bar);
  }
  return out;
}

const SIDE: Record<number, Trade['side']> = { 1: 'buy', 2: 'sell' };

export function toTrade(t: WireTick, exchange: WireExchange, lotSize: number, rule: string, warnings: Warning[]): Trade | undefined {
  const ts = wireTime(`${t.date} ${t.time}`);
  if (ts === undefined) { warnings.push({ code: 'time.invalid', message: '成交的時間格式不對' }); return undefined; }
  const price = wirePrice(t.close, rule, warnings);
  if (price === undefined) return undefined;
  const odd = t.intraday_odd === true;
  const trade: Trade = {
    type: 'trade', v: 0, source: SOURCE, ts, instrument: instrumentId(t.exchange ?? exchange, t.code), price,
    size: wireShares(t.volume, lotSize, odd), side: SIDE[t.tick_type] ?? 'unknown', cumVolume: wireShares(t.total_volume, lotSize, odd),
  };
  if (odd) trade.session = 'oddlot';
  if (t.simtrade) trade.trial = true;
  const total = t.total_amount === undefined ? undefined : Number(t.total_amount);
  if (total !== undefined && Number.isFinite(total) && total > 0) trade.cumTurnover = Math.round(total);
  return trade;
}

export function toBook(b: WireBidAsk, exchange: WireExchange, lotSize: number, rule: string, warnings: Warning[]): Book | undefined {
  const ts = wireTime(`${b.date} ${b.time}`);
  if (ts === undefined) { warnings.push({ code: 'time.invalid', message: '五檔的時間格式不對' }); return undefined; }
  const odd = b.intraday_odd === true;
  const side = (prices: string[], volumes: number[]): BookLevel[] => {
    const levels: BookLevel[] = [];
    for (let i = 0; i < Math.min(prices.length, volumes.length); i++) {
      const volume = volumes[i]!;
      if (!(volume > 0)) continue;
      const price = wirePrice(prices[i], rule, warnings);
      // 試撮時市價單那一檔沒有價格（草案 7.10）：價格是 0、量不是 0。
      levels.push(price === undefined ? { size: wireShares(volume, lotSize, odd) } : { price, size: wireShares(volume, lotSize, odd) });
    }
    return levels;
  };
  const book: Book = { type: 'book', v: 0, source: SOURCE, ts, instrument: instrumentId(b.exchange ?? exchange, b.code), bids: side(b.bid_price, b.bid_volume), asks: side(b.ask_price, b.ask_volume) };
  if (odd) book.session = 'oddlot';
  if (b.simtrade) book.trial = true;
  return book;
}

export const toUsage = (u: WireUsage): SourceUsage => ({ connections: u.connections, bytes: u.bytes, limitBytes: u.limit_bytes, remainingBytes: u.remaining_bytes });
