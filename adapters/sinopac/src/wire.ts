// `shioaji` 程式的 HTTP 與 SSE 格式，和換成標準格式的換算（docs/tasks/skeleton.md 6a 第 1～3 點；草案各欄的「永豐」）。
//
// HTTP 的格式照第 8 段握手時真的 `shioaji` 1.8.0 給的 /openapi.json 改過（商品清單、商品資料、快照、歷史 K、訂閱）。
// ⚠ SSE 推播的事件內容不在 OpenAPI 文件裡，還是照官方說明與程式裡的型別名稱寫（TickSTKv1、BidAskSTKv1）：盤中錄下來核對。
//   格式只寫在這一個檔：核對出不一樣時只改這裡與假的 shioaji（tests/support/fake-shioaji.ts），轉接器的其他部分不動。
//
// 換算（草案 1.2～1.5、2.3、2.4、2.6、7.11）：
// - 時間：不帶時區的台北時間文字（小數的位數不固定）→ epoch 微秒；SSE 的日期與時間分成兩欄。
// - 價格：SSE 是文字（"48.35" 逐字換成 4835，沒有誤差），快照與歷史 K 是數字（四捨五入到小數位數）；不在升降單位上的記警告。
// - 數量：整股的推播、快照、歷史 K 是張，乘上 lotSize 換成股；盤中零股（intraday_odd）本來就是股。
// - 歷史 K 標在 K 棒結束的時間，換成開始（減一根的長度）。
import { kindRules, localTextToMicros, MICROS_PER_MINUTE, normalizePrice, tickRule } from '@istock/sdk';
import type { Bar, Book, BookLevel, Instrument, InstrumentDay, InstrumentId, Micros, Snapshot, SourceUsage, Trade, TradingDay, Venue } from '@istock/sdk';

export const SOURCE = 'sinopac';

// ── 允許清單（6-2）：只呼叫這幾個「方法加路徑」；下單、上傳應用程式、AI 代理之類的路徑一律不呼叫。──────────
export const ALLOWED: readonly (readonly [method: 'GET' | 'POST', path: string])[] = [
  ['GET', '/api/v1/health'],
  ['GET', '/api/v1/info'],
  ['GET', '/api/v1/auth/usage'],
  ['GET', '/api/v1/data/contracts'],
  // 商品清單沒有名稱與參考價：一檔一檔查這一條（{code} 只能是英數字）。
  ['GET', '/api/v1/data/contracts/{code}/info'],
  ['POST', '/api/v1/data/snapshots'],
  ['POST', '/api/v1/data/kbars'],
  ['POST', '/api/v1/stream/subscribe'],
  ['POST', '/api/v1/stream/unsubscribe'],
  ['GET', '/api/v1/stream/data'],
  // 握手時存下它的介面說明（第 8 段）。
  ['GET', '/openapi.json'],
  // 8-1：check-source 看有沒有上傳的網頁程式（只列出，不上傳、不刪）。
  ['GET', '/api/v1/apps'],
  // 自選股第 5 段：讀永豐 App 的雲端自選股（只讀；新增、改、刪的路徑不加）。
  ['GET', '/api/v1/watchlist'],
];
const pattern = (template: string) => new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[a-z_]+\\?\}/g, '[A-Za-z0-9]+')}$`);
const PATTERNS = ALLOWED.map(([m, p]) => [m, pattern(p)] as const);
export const isAllowed = (method: string, path: string): boolean => PATTERNS.some(([m, p]) => m === method && p.test(path));

// ── 形狀 ─────────────────────────────────────────────────────────────

export type WireExchange = 'TSE' | 'OTC';
/** 商品種類：股票（含 ETF）與指數（大盤指數第 1 段）；期貨等台指期接上時再加。 */
export type WireSecurityType = 'STK' | 'IND';

/** agent_harness：官方的下單鎖（AGENT_HARNESS.md〈Execution procedure〉第 1 點列的欄位；只讀這三個）。 */
export interface WireInfo { version?: string; simulation: boolean; agent_harness?: { enabled?: boolean; mode?: string; bootstrap?: string | null } | null }
export interface WireUsage { connections: number; bytes: number; limit_bytes: number; remaining_bytes: number }

/** 商品清單的一筆（只有代號與市場；名稱、參考價在 /contracts/{code}/info）。exchange 也可能是興櫃（OES）等，轉接器只留 TSE、OTC。 */
export interface WireContractBase { code: string; exchange: string; region?: string; security_type?: string; target_code?: string | null }
export interface WireContractsPage { contracts: WireContractBase[]; total: number; page?: number | null; page_size?: number | null; max_page?: number | null }

/** 一檔的商品資料（股票是 dataset "TW/STK"；可以是 null 的照實寫）。 */
export interface WireContractInfo {
  code: string;
  exchange: string;
  dataset?: string;
  name?: string | null;
  category?: string | null;
  unit?: number | null;
  reference?: number | null;
  limit_up?: number | null;
  limit_down?: number | null;
  update_date?: string | null;
  day_trade?: string | null;
}

export interface WireContractRef { security_type: WireSecurityType; exchange: WireExchange; code: string; region?: 'TW' }

/** 快照（數字的價格；量是張）。回應是這個的陣列；region 沒有或是 TW 的是台股。 */
export interface WireSnapshot {
  datetime: string;
  region?: string;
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
export interface WireKBarsRequest { contract: WireContractRef; start: TradingDay; end: TradingDay }
/** 歷史 K：一欄一個陣列，欄位名稱首字大寫，datetime 是 K 棒結束的台北時間文字；量是張。 */
export interface WireKBars { datetime: string[]; Open: number[]; High: number[]; Low: number[]; Close: number[]; Volume: number[]; Amount: number[] }

/** 訂閱與退訂：一次一檔一種；quote_type 是官方的列舉（Tick、BidAsk…）。 */
export interface WireSubscribe { security_type: WireSecurityType; exchange: WireExchange; code: string; quote_type: 'Tick' | 'BidAsk' | 'Quote'; intraday_odd: boolean }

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

// ── 指數（大盤指數第 1 段，docs/tasks/market-index.md、D-011）────────────────────
// 第 0 段在盤中試過（docs/tasks/results/market-index.md）：
// - 永豐的代號和標準代號的 IX 那一套一樣（加權 IX0001／TSE、櫃買 IX0043／OTC），轉接器不另外對照；舊的 001、101 不用。
// - 商品資料查得到、reference 是昨收；快照收指數，欄位和股票一樣；歷史 1 分 K 照股票的格式。
// - 推播要訂 quote_type Quote（不是 Tick），事件是 quote_idx，欄位名稱大寫開頭、價格是文字，大約 5 秒一筆；沒有 simtrade。
// - quote_idx 的量與成交金額（第 3 段 2026-12-17 盤中 index-check 核對，docs/tasks/results/market-index.md）：VolSum、AmountSum 是累計，
//   Volume、Amount 是這一筆和上一筆累計的差；量的單位是張、成交金額是元，和快照的 total_volume、total_amount、歷史 1 分 K 的 Volume、Amount 一樣。

export interface IndexEntry {
  /** 標準代號（核心格式 1.1）；冒號後面就是永豐的代號。 */
  instrument: InstrumentId;
  /** 給人看的代號（使用者 2026-12-16 選的：畫面與搜尋用通用的英文代號，標準代號不變）。 */
  symbol: string;
  /** 給人看的名稱：固定用這個（來源的全名太長；搜尋打「加權」「櫃買」找得到）。 */
  name: string;
  exchange: WireExchange;
}

export const INDEXES: readonly IndexEntry[] = [
  { instrument: 'TWSE:IX0001', symbol: 'TAIEX', name: '加權指', exchange: 'TSE' },
  { instrument: 'TPEX:IX0043', symbol: 'TPEX', name: '櫃買指', exchange: 'OTC' },
];
const indexRules = () => kindRules('TWSE', 'index')!;
/** 指數的推播事件（官方套件的 QuoteIdxV1，topic QUO/v1/IND）。 */
export const SSE_INDEX = 'quote_idx';

/** 指數的推播：只列轉接器讀的欄位（其他還有漲跌家數與分類統計）。量是數字、金額是文字（第 0 段），兩種都收。 */
export interface WireQuoteIdx {
  code: string;
  exchange?: WireExchange;
  Date: string;
  Time: string;
  Close: string;
  /** 這一筆的量（張），VolSum 是累計（第 3 段核對）。 */
  Volume?: number | string;
  VolSum?: number | string;
  /** 這一筆的成交金額（元），AmountSum 是累計（第 3 段核對）。 */
  Amount?: number | string;
  AmountSum?: number | string;
}

/**
 * 指數推播的量與成交金額換成標準單位的倍數：量是 1（來源的張數照用；指數的 lotSize 是 1，和快照、歷史 K 照 wireShares
 * 換出來的一樣），成交金額是 1（元）。沒填的不帶（量 0、沒有累計量與成交金額）。
 * 核心合成指數的 1 分 K 時，量與成交金額用累計的差（core/bars.ts），不是「價格 × 量」，訂上時補送的舊推播也不會多加。
 */
export interface IndexUnits { volume?: number; amount?: number }
export const INDEX_UNITS: IndexUnits = { volume: 1, amount: 1 };

/** 指數的商品資料：代號與名稱用 INDEXES 的、沒有漲跌停與當沖；昨收是 reference，沒有就沒有當日資料（不能訂）。 */
export function toIndexInstrument(c: WireContractInfo, entry: IndexEntry, ts: Micros): { instrument: Instrument; day: InstrumentDay | undefined; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const instrument: Instrument = {
    type: 'instrument', v: 0, source: SOURCE, ts, instrument: entry.instrument, symbol: entry.symbol, venue: splitId(entry.instrument).venue, name: entry.name,
    kind: 'index', currency: 'TWD', priceDecimals: 2, lotSize: indexRules().lotSize, tickRule: indexRules().tickRule,
  };
  const tradingDay = (c.update_date ?? '').slice(0, 10).replaceAll('/', '-');
  const reference = wirePrice(c.reference ?? undefined, instrument.tickRule, warnings);
  if (reference === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(tradingDay)) {
    warnings.push({ code: 'index.invalid', message: '指數的商品資料沒有昨收或日期' });
    return { instrument, day: undefined, warnings };
  }
  return { instrument, day: { type: 'instrumentDay', v: 0, source: SOURCE, ts, instrument: entry.instrument, tradingDay, referencePrice: reference }, warnings };
}

/** 文字或數字的量、金額：不是 0 以上的有限數字是 undefined。 */
const wireAmount = (input: unknown): number | undefined => {
  const n = typeof input === 'number' ? input : typeof input === 'string' && input.trim() !== '' ? Number(input) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/**
 * 指數的推播換成一筆成交：價格是 Close。量與成交金額照 units 的倍數換（見 INDEX_UNITS），沒填的不帶：
 * 量是 Volume（這一筆）與 VolSum（累計）兩個都看得懂才帶，成交金額帶 AmountSum（累計）；看不懂的那一組不帶、記警告，價格照送。
 */
export function toIndexTrade(q: WireQuoteIdx, id: InstrumentId, warnings: Warning[], units: IndexUnits = INDEX_UNITS): Trade | undefined {
  const ts = typeof q.Date === 'string' && typeof q.Time === 'string' ? wireTime(`${q.Date.replaceAll('/', '-')} ${q.Time}`) : undefined;
  if (ts === undefined) { warnings.push({ code: 'time.invalid', message: '指數推播的時間格式不對' }); return undefined; }
  const price = wirePrice(q.Close, indexRules().tickRule, warnings);
  if (price === undefined) return undefined;
  const trade: Trade = { type: 'trade', v: 0, source: SOURCE, ts, instrument: id, price, size: 0, side: 'unknown' };
  if (units.volume !== undefined) {
    const size = wireAmount(q.Volume);
    const cum = wireAmount(q.VolSum);
    if (size === undefined || cum === undefined) warnings.push({ code: 'index.volume-invalid', message: '指數推播的量看不懂' });
    else { trade.size = Math.round(size * units.volume); trade.cumVolume = Math.round(cum * units.volume); }
  }
  if (units.amount !== undefined) {
    const cum = wireAmount(q.AmountSum);
    if (cum === undefined) warnings.push({ code: 'index.amount-invalid', message: '指數推播的成交金額看不懂' });
    else trade.cumTurnover = Math.round(cum * units.amount);
  }
  return trade;
}

/** 永豐的代號：標準代號冒號後面那段。 */
export const indexCode = (entry: IndexEntry): string => splitId(entry.instrument).symbol;

const splitId = (id: InstrumentId): { venue: Venue; symbol: string } => {
  const at = id.indexOf(':');
  return { venue: id.slice(0, at) as Venue, symbol: id.slice(at + 1) };
};

// ── 換算 ─────────────────────────────────────────────────────────────

export interface Warning { code: string; message: string }

/** 台北時間文字 → epoch 微秒；帶時區（Z 或 +08:00）的照它的時區。格式不對時回 undefined（記警告由呼叫的人決定）。 */
export function wireTime(text: string): Micros | undefined {
  const zone = /^(.*?)(Z|[+-]\d{2}:?\d{2})$/.exec(text.trim());
  try {
    if (!zone) return localTextToMicros(text, 'TWSE');
    const local = localTextToMicros(zone[1]!, 'TWSE');
    if (zone[2] === 'Z') return local + 8 * 3_600_000_000;
    const sign = zone[2]!.startsWith('-') ? -1 : 1;
    const digits = zone[2]!.slice(1).replace(':', '');
    const offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    // 台北是 +08:00：時區不是 +08:00 的，差多少調多少。
    return local - (offsetMinutes - 480) * 60_000_000;
  } catch { return undefined; }
}

/** 台股的 ETF 代號是 00 開頭（骨架只分這兩種；其他種類之後照商品資料的 category 再分）。 */
const kindFor = (code: string) => (code.startsWith('00') ? 'etf' : 'stock');

/** 價格換成整數：文字逐字換算、數字四捨五入；不在升降單位上（rule 是那一檔的升降單位）的記警告（價格照樣回傳）。 */
export function wirePrice(input: string | number | undefined, rule: string, warnings: Warning[]): number | undefined {
  const result = normalizePrice(input, tickRule(rule));
  warnings.push(...result.warnings);
  return result.value;
}

/** 張 → 股（盤中零股本來就是股）。 */
export const wireShares = (volume: number, lotSize: number, oddLot = false): number => (oddLot ? volume : volume * lotSize);

/** 商品名稱與產業別最多幾個字（💡 台股的名稱十幾個字以內；骨架回顧 W4）。 */
export const CONTRACT_TEXT_MAX = 40;

/**
 * 商品資料裡給人看的字（名稱、產業別）：拿掉 Unicode 的「其他」類（控制、格式：改變文字方向與零寬的字元、落單的代理字元、私用、未指定）
 * 與行、段落分隔字元，去掉前後空白，超過 CONTRACT_TEXT_MAX 個字就截斷並記警告。
 * 不是文字或清完是空的：undefined。終點都是純文字與參數化的 SQL，這裡只防一份壞掉或被換掉的資料把畫面與儲存撐大（骨架回顧 W4）。
 */
export function contractText(input: unknown, field: string, warnings: Warning[]): string | undefined {
  if (typeof input !== 'string') return undefined;
  const chars = [...input.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()];
  if (!chars.length) return undefined;
  if (chars.length <= CONTRACT_TEXT_MAX) return chars.join('');
  warnings.push({ code: 'contract.text-long', message: `商品資料的${field}超過 ${CONTRACT_TEXT_MAX} 個字，截斷` });
  return chars.slice(0, CONTRACT_TEXT_MAX).join('').trimEnd();
}

export function toInstrument(c: WireContractInfo, exchange: WireExchange, ts: Micros): { instrument: Instrument; day: InstrumentDay | undefined; warnings: Warning[] } {
  const warnings: Warning[] = [];
  const id = instrumentId(exchange, c.code);
  const kind = kindFor(c.code);
  const { tickRule: rule, lotSize } = kindRules(venueOf(exchange), kind)!;
  const unit = c.unit ?? 0;
  const instrument: Instrument = {
    type: 'instrument', v: 0, source: SOURCE, ts, instrument: id, symbol: c.code, venue: venueOf(exchange), name: contractText(c.name, '名稱', warnings) ?? c.code,
    kind, currency: 'TWD', priceDecimals: 2, lotSize: unit > 0 ? unit : lotSize, tickRule: rule,
  };
  const industry = contractText(c.category, '產業別', warnings);
  if (industry) instrument.industry = industry;
  const tradingDay = (c.update_date ?? '').slice(0, 10).replaceAll('/', '-');
  const reference = wirePrice(c.reference ?? undefined, rule, warnings);
  if (reference === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(tradingDay)) {
    warnings.push({ code: 'contract.invalid', message: '商品資料沒有參考價或日期' });
    return { instrument, day: undefined, warnings };
  }
  const day: InstrumentDay = { type: 'instrumentDay', v: 0, source: SOURCE, ts, instrument: id, tradingDay, referencePrice: reference };
  const up = wirePrice(c.limit_up ?? undefined, rule, warnings);
  const down = wirePrice(c.limit_down ?? undefined, rule, warnings);
  if (up !== undefined) day.limitUp = up;
  if (down !== undefined) day.limitDown = down;
  if (c.day_trade === 'Yes') day.dayTrade = 'both';
  else if (c.day_trade === 'OnlyBuy') day.dayTrade = 'buyFirst';
  else if (c.day_trade === 'No') day.dayTrade = 'none';
  return { instrument, day, warnings };
}

export function toSnapshot(s: WireSnapshot, tradingDay: TradingDay, referencePrice: number, lotSize: number, rule: string, warnings: Warning[]): Snapshot | undefined {
  const ts = wireTime(s.datetime);
  if (ts === undefined) { warnings.push({ code: 'time.invalid', message: '快照的時間格式不對' }); return undefined; }
  const exchange = s.exchange === 'OTC' ? 'OTC' : 'TSE';
  const snap: Snapshot = {
    type: 'snapshot', v: 0, source: SOURCE, ts, instrument: instrumentId(exchange, s.code), tradingDay, referencePrice,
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

/** 歷史 1 分 K：datetime 是結束的時間，換成開始（減一分鐘）。tradingDay 由呼叫的人照開始的時間算。 */
export function toBars(instrument: InstrumentId, rule: string, k: WireKBars, lotSize: number, dayOf: (ts: Micros) => TradingDay, warnings: Warning[]): Bar[] {
  const out: Bar[] = [];
  const n = k.datetime.length;
  for (const column of [k.Open, k.High, k.Low, k.Close, k.Volume]) {
    if (column.length !== n) { warnings.push({ code: 'kbars.shape', message: '歷史 K 各欄的長度不一樣' }); return []; }
  }
  for (let i = 0; i < n; i++) {
    const end = wireTime(k.datetime[i]!);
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
