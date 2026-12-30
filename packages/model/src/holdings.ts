// 庫存與損益（docs/plans/core-formats.md 2.8、docs/tasks/accounting.md 3.6 與第 3 段 3a）：伺服器送每一列的基準，
// 隨價格跳動的部分由裝置上的核心用這裡的算法算，模組拿現成的結果。純計算、不碰 DOM。
import type { InstrumentId, Micros, TradingDay } from './types.ts';

/** 現股、融資、融券、借券賣出。 */
export type HoldingKind = 'cash' | 'margin' | 'short' | 'sblShort';
/**
 * 這一列為什麼不能算損益：corporateAction 查詢之後有除權息、分割、減資這類，還沒重查；actionsUnknown 查詢之後有一天還沒看過有沒有；
 * venue 找不到是哪個市場；price 券商沒給現價，或現在沒有報價也沒有參考價。
 */
export type HoldingBlock = 'corporateAction' | 'actionsUnknown' | 'venue' | 'price';

/** 一個帳戶、一檔、一種部位一列（不合併）。價格是乘上 10^priceDecimals 的整數；均價的小數比成交價多，位數和那一檔的報價不一樣。 */
export interface Position {
  /** 帳戶的代稱，沒有真的帳號。 */
  accountRef: string;
  /** 找不到市場的是 null：列出代號與股數，不算損益。 */
  instrument: InstrumentId | null;
  symbol: string;
  name: string;
  kind: HoldingKind;
  side: 'long' | 'short';
  currency: string;
  multiplier: number;
  priceDecimals: number;
  /** 一律是正數，方向看 side。 */
  quantity: number;
  avgPrice: number;
  /** 券商那次用的現價，與它算的未實現損益（元）：盤中的從這兩個往後加減。 */
  lastPrice: number | null;
  unrealizedPnl: number | null;
  /** 伺服器照哪一個交易日算 blocked 與「今天」的；報價是別天的，就先不算（那一天有沒有公司行動還不知道）。 */
  day: TradingDay | null;
  /** 「今天」用的：day 的前一個交易日收盤後有多少；那天沒存到是 null。 */
  prevQuantity: number | null;
  /** 那是哪一天：伺服器的行事曆有使用者標的臨時休市，裝置沒有。 */
  prevDay?: TradingDay;
  /** day 那一天有公司行動，或還沒看過有沒有：「今天」一律算不出來（分不出股數有沒有變）。 */
  dayBlocked: boolean;
  blocked: HoldingBlock | null;
}

/** day 的前一個交易日收盤後還有、day 開盤以後查到已經沒有了的（賣光、回補完）。只給個股那一行寫「目前 0 股」；不是庫存，不進清單與合計。 */
export interface ClosedPosition extends Pick<Position, 'accountRef' | 'kind' | 'side' | 'dayBlocked' | 'prevDay'> {
  instrument: InstrumentId;
  day: TradingDay;
  prevQuantity: number;
}

export interface HoldingAccount {
  accountRef: string;
  /** 上面那幾列是什麼時候查的；還沒有查成過任何一次是 null。 */
  at: Micros | null;
  /** 之後查到空的、還沒確認；查到看不懂的。都留著上一次的。 */
  emptyAt: Micros | null;
  unreadableAt: Micros | null;
}

export interface HoldingsState {
  accounts: HoldingAccount[];
  positions: Position[];
  /** 今天賣光的；沒有就不送。 */
  closed?: ClosedPosition[];
  /** 還沒算進來的帳戶是哪幾種。 */
  notCovered: ('futures' | 'foreign')[];
  /** 每天的收集打開了沒。 */
  collecting: boolean;
  /** 為什麼看不到以前的資料：database 伺服器打不開帳務資料庫（原因看伺服器的 accounting-status）。不能當成沒有庫存。 */
  problem?: 'database';
  refresh: HoldingsRefresh;
}

/** 為什麼現在不能按「更新」，或上一次為什麼沒查成（代碼，畫面寫成一句話）。 */
export type RefreshReason =
  | 'recent' | 'daily' | 'connections' | 'market' | 'limited' | 'dropped' | 'confirm' | 'noKey' | 'unsupported' | 'busy' | 'timeout' | 'cancelled' | 'failed';
export interface HoldingsRefresh {
  /** idle 沒在查；queued 收集正在跑、排著；running 查詢中。 */
  state: 'idle' | 'queued' | 'running';
  /** 上一次什麼時候查完、有沒有查成；伺服器開了之後還沒按過是 null。 */
  last: { at: Micros; ok: boolean; reason?: RefreshReason } | null;
  /** 現在按不動的原因；until 是到幾點（知道的話）。 */
  blocked: { reason: RefreshReason; until?: Micros } | null;
}

/** 那一檔現在的報價，價格是乘上 10^priceDecimals 的整數。last 沒有是今天還沒成交。 */
export interface HoldingQuote { tradingDay: TradingDay; priceDecimals: number; last?: number | undefined; referencePrice?: number | undefined }

export interface HoldingValue {
  /** 不能算的原因；下面的數字這時候都是 undefined。 */
  blocked: HoldingBlock | null;
  /** 用來算的現價，小數位數照報價的。 */
  price?: number;
  /** 元，四捨五入。cost 是均價 × 股數、market 是現價 × 股數。 */
  cost?: number; market?: number; unrealized?: number;
  /** 未實現除以 cost，1 是 100%；cost 是 0（配股）沒有。 */
  ratio?: number;
  /** 昨天就有、現在還在的那些今天的損益；算不出來是 undefined。 */
  today?: number;
}

const amount = (price: number, quantity: number, p: Pick<Position, 'multiplier' | 'priceDecimals'>): number => (price * quantity * p.multiplier) / 10 ** p.priceDecimals;
/** 四捨五入到元，不會出現 -0。 */
const round = (n: number): number => (n < 0 ? -Math.round(-n) : Math.round(n)) || 0;

export function holdingValue(p: Position, quote: HoldingQuote | undefined): HoldingValue {
  if (p.blocked) return { blocked: p.blocked };
  if (p.instrument === null) return { blocked: 'venue' };
  // 今天還沒成交的用參考價（剛換日、冷門股）
  const price = quote?.last ?? quote?.referencePrice;
  if (!quote || price === undefined || !(price > 0) || p.lastPrice === null || p.unrealizedPnl === null) return { blocked: 'price' };
  // 報價換日了、伺服器還沒看過那一天有沒有公司行動：先不算，不然會把除息顯示成虧損
  if (p.day !== quote.tradingDay) return { blocked: 'actionsUnknown' };
  const scale = 10 ** (p.priceDecimals - quote.priceDecimals);
  const sign = p.side === 'short' ? -1 : 1;
  const cost = amount(p.avgPrice, p.quantity, p);
  const unrealized = round(p.unrealizedPnl + sign * amount(price * scale - p.lastPrice, p.quantity, p));
  const out: HoldingValue = { blocked: null, price, cost: round(cost), market: round(amount(price * scale, p.quantity, p)), unrealized, ...(cost > 0 ? { ratio: unrealized / cost } : {}) };
  if (!p.dayBlocked && p.prevQuantity !== null && quote.referencePrice !== undefined && quote.referencePrice > 0) {
    out.today = round(sign * amount((price - quote.referencePrice) * scale, Math.min(p.prevQuantity, p.quantity), p));
  }
  return out;
}

export interface HoldingTotal {
  currency: string;
  /** 算得出來的有幾列；excluded 是沒算進去的（含別的幣別）。 */
  counted: number; excluded: number;
  unrealized: number; cost: number; market: number;
  ratio?: number;
  /** 一列都算不出來是 undefined；todayMissing 是未實現算得出來、「今天」算不出來的有幾列。 */
  today?: number; todayRatio?: number; todayMissing: number;
}

/** 合計：只加算得出來的、同一種幣別的（列數最多的那一種）。沒有庫存是 undefined。 */
export function holdingTotal(rows: readonly { position: Position; value: HoldingValue }[]): HoldingTotal | undefined {
  if (!rows.length) return undefined;
  const counts = new Map<string, number>();
  for (const { position } of rows) counts.set(position.currency, (counts.get(position.currency) ?? 0) + 1);
  const currency = [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1))[0]![0];
  const t: HoldingTotal = { currency, counted: 0, excluded: 0, unrealized: 0, cost: 0, market: 0, todayMissing: 0 };
  /** 「今天」的百分比：和昨天就有、現在還在的那些股票昨天收盤的市值比；今天加碼的不算在分母，不然百分比會偏小。 */
  let before = 0;
  for (const { position, value } of rows) {
    if (value.blocked || position.currency !== currency) { t.excluded++; continue; }
    t.counted++;
    t.unrealized += value.unrealized!;
    t.cost += value.cost!;
    t.market += value.market!;
    if (value.today === undefined) { t.todayMissing++; continue; }
    t.today = (t.today ?? 0) + value.today;
    const kept = (value.market! * Math.min(position.prevQuantity!, position.quantity)) / position.quantity;
    before += kept - (position.side === 'short' ? -value.today : value.today);
  }
  if (t.cost > 0) t.ratio = t.unrealized / t.cost;
  if (t.today !== undefined && before > 0) t.todayRatio = t.today / before;
  return t;
}
