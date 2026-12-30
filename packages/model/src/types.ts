// 標準資料模型的型別（docs/plans/core-formats.md 1.6、2.1～2.7）。草案期間每種資料的格式版本 v 都是 0。
// 價格是整數（實際價格 × 10^priceDecimals）、數量是股、金額是元、時間點是 epoch 微秒（草案 1.2～1.5）。
// 沒有值的欄位就不放（例如還沒成交的 last），不用 0 代替。

/** 時間點：從 Unix epoch 起算的微秒數（草案 1.5）。 */
export type Micros = number;
/** 交易所時區的日期，寫成 YYYY-MM-DD。 */
export type TradingDay = string;
/** 商品代碼，寫成「市場:代號」，例如 SIM:A001（草案 1.1）。 */
export type InstrumentId = string;

/** 市場代碼：哪幾個認得，看裝了哪些市場模組（market.ts）。 */
export type Venue = string;
export type Session = 'regular' | 'oddlot' | 'fixed';

/** 每一筆標準資料都有的欄位（草案 1.6）。 */
export interface Common {
  /** 這個類型的格式版本；草案期間是 0。 */
  v: 0;
  /** 產生它的轉接器，核心算出來的寫 core。 */
  source: string;
  /** 在來源端發生的時間點；不是事件的，是資料的更新時間。 */
  ts: Micros;
  /** 伺服器收到的時間點。 */
  recvTs?: Micros;
  /** 核心替每條資料流編的流水號（推播的資料才有）。 */
  seq?: number;
}

export interface Instrument extends Common {
  type: 'instrument';
  instrument: InstrumentId;
  symbol: string;
  venue: Venue;
  name: string;
  kind: 'stock' | 'etf' | 'warrant' | 'index' | 'future' | 'option' | 'other';
  currency: string;
  priceDecimals: number;
  lotSize: number;
  tickRule: string;
  industry?: string;
}

export interface InstrumentDay extends Common {
  type: 'instrumentDay';
  instrument: InstrumentId;
  tradingDay: TradingDay;
  referencePrice: number;
  limitUp?: number;
  limitDown?: number;
  dayTrade?: 'both' | 'buyFirst' | 'none';
  attention?: boolean;
  disposition?: boolean;
  matchIntervalMin?: number;
  suspended?: boolean;
}

export interface Trade extends Common {
  type: 'trade';
  instrument: InstrumentId;
  price: number;
  size: number;
  side: 'buy' | 'sell' | 'unknown';
  /** 不寫就是 regular。 */
  session?: Session;
  /**
   * 來源標的交易時段：市場規則裡那一段的 id（美股的 overnight、pre、regular、post）。有寫就照它分，不只看時間：正規盤收盤那一筆
   * 在 16:00 整之後才到。和 session（整股、零股、盤後定價）是兩回事；來源沒標時段的不寫。
   */
  marketSession?: string;
  cumVolume?: number;
  cumTurnover?: number;
  cumBuyVolume?: number;
  cumSellVolume?: number;
  trial?: boolean;
  srcSeq?: string;
}

/**
 * 五檔的一檔。💡 試撮時的市價單那一檔沒有價格：不放 price（草案 7.10 待實測，骨架的模擬行情先這樣表示）。
 */
export interface BookLevel {
  price?: number;
  size: number;
}

export interface Book extends Common {
  type: 'book';
  instrument: InstrumentId;
  /** 買方，價格最高的在第一個；沒有掛單就比較短或是空的。 */
  bids: BookLevel[];
  /** 賣方，價格最低的在第一個。 */
  asks: BookLevel[];
  session?: Session;
  trial?: boolean;
}

export interface Bar extends Common {
  type: 'bar';
  instrument: InstrumentId;
  /** 週期：數字加單位（m、d、w、mo），例如 1m、5m、1d。 */
  interval: string;
  /** 這一根的開始時間。 */
  start: Micros;
  tradingDay: TradingDay;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover?: number;
  /** true 是已經收完的一根。 */
  final: boolean;
  /**
   * 只有後半段的成交（伺服器盤中才開始收、斷線後重連的那一分鐘，叫「交接分鐘」）：之後會被歷史 K 的那一根換掉
   * （docs/tasks/skeleton.md 3a 第 3 點）。完整的不放這個欄位。
   */
  incomplete?: boolean;
  adjusted?: boolean;
  session?: Session;
}

export interface Snapshot extends Common {
  type: 'snapshot';
  instrument: InstrumentId;
  tradingDay: TradingDay;
  referencePrice: number;
  /** 最新價；有盤外時段的市場，盤外的成交也算。 */
  last?: number;
  /**
   * 正規盤的最新價（只有盤外時段的市場才有，美股）：正規盤開盤以前沒有，盤中等於 last，盤後停在當天的收盤價。
   * 盤後的漲跌是 last 和它比，正規盤當天的漲跌是它和 referencePrice 比。
   */
  regularLast?: number;
  /** 開高低只算正規盤；還沒開盤的不放。 */
  open?: number;
  high?: number;
  low?: number;
  volume: number;
  turnover?: number;
  bidPrice?: number;
  bidSize?: number;
  askPrice?: number;
  askSize?: number;
  /**
   * 最近一次的試撮價（開盤、收盤前的集合競價，或盤中暫緩撮合）：試撮不算成交，`last`、開高低與量都不含它（草案 1.8）。
   * 只在試撮之後、下一筆真的成交之前有；不是試撮的時候不放。
   */
  trialPrice?: number;
}

export type MarketPhase = 'preopen' | 'openingAuction' | 'continuous' | 'closingAuction' | 'closed';

export interface SourceStatus extends Common {
  type: 'sourceStatus';
  venue: Venue;
  state: 'connected' | 'reconnecting' | 'down';
  phase?: MarketPhase;
  usage?: Record<string, number>;
}

/**
 * 除權息與其他價格調整（草案 2.10）：某一檔某一天的參考價不等於前一個有成交的交易日的收盤價。
 * 還原因子 = referencePrice ÷ prevClose，用的時候才除；存的是兩個整數。
 */
export interface CorporateAction extends Common {
  type: 'corporateAction';
  instrument: InstrumentId;
  /** 事件那一天：除權息交易日，或減資、變更面額之後恢復買賣的第一天。 */
  tradingDay: TradingDay;
  /** 前一個有成交的交易日的收盤價。 */
  prevClose: number;
  /** 那一天的參考價。 */
  referencePrice: number;
  /** 只從參考價看出來、不知道原因的不寫。 */
  kind?: 'dividend' | 'capitalReduction' | 'parValue' | 'split';
}

/** 即時推播的資料（經過匯流排）。除權息（CorporateAction）不在這裡：它跟著日 K 一起查，換日看出來的用控制訊息送。 */
export type MarketData = Instrument | InstrumentDay | Trade | Book | Bar | Snapshot | SourceStatus;

/** 換算時遇到的問題：交給呼叫的人決定要不要記下來（第 3 段的 log 模組之前，model 不寫 log）。 */
export interface Warning {
  code: string;
  message: string;
}
