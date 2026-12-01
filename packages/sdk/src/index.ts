// 模組唯一可以引用的介面（D-004 第 8 點、docs/plans/core-formats.md 6.2），第 0 版。
// 模組要用的標準資料型別與純計算（價格、時間、K 棒、二進位）由這裡轉出，模組不直接引用 @istock/model。
// 草案期間（版本 0）可以直接改；定案後改介面要加版本，核心在過渡期同時提供新舊兩版。
import type { Bar, Book, InstrumentDay, Instrument, InstrumentId, MarketData, MarketPhase, Micros, Snapshot, Trade, TradingDay } from '@istock/model';

export * from '@istock/model';

export const SDK_VERSION = 0;

// ── 轉接器（伺服器端）────────────────────────────────────────────────

/** 行情時鐘（docs/tasks/skeleton.md〈共同規則〉）：決定交易日、K 棒怎麼切、盤中的階段。 */
export interface MarketClock {
  readonly kind: 'live' | 'session' | 'fast' | 'manual';
  now(): Micros;
}

export type AdapterErrorCode =
  | 'quotaExceeded' // 訂閱超過額度
  | 'rateLimited' // 來源回「超過限制」
  | 'rangeTooLong' // 一次查的範圍太長
  | 'invalidRequest'
  | 'unknownInstrument'
  | 'notSupported'
  | 'disconnected';

export interface AdapterError { code: AdapterErrorCode; message: string }

/** 轉接器的回應：成功帶值，失敗帶原因；不丟出例外，呼叫的人一定要處理失敗。 */
export type AdapterResult<T> = { ok: true; value: T } | { ok: false; error: AdapterError };

export type LiveKind = 'trade' | 'book';

export interface HistoryBarRequest {
  instrument: InstrumentId;
  interval: string;
  /** 只收日期（照永豐的方式），含頭含尾。 */
  start: TradingDay;
  end: TradingDay;
}

/** 和永豐的用量一樣的欄位（GET /api/v1/auth/usage：連線數、已用、每日上限、剩下多少）。 */
export interface SourceUsage {
  connections: number;
  bytes: number;
  limitBytes: number;
  remainingBytes: number;
}

/**
 * 轉接器（伺服器端）。向來源要東西的方法都是非同步的：真的來源要經過網路（永豐是本機的 shioaji 程式），
 * 模擬行情也照這個形狀，核心才不必分兩種寫法；算得久的（模擬行情的全市場快照）在中間讓出主執行緒（docs/tasks/skeleton.md 第 3 段）。
 */
export interface Adapter {
  readonly source: string;
  /**
   * 模擬的資料（不是真的行情）才寫 true。沒寫的一律當成真的來源：伺服器據此決定沒有 Tailscale 時要不要停、
   * 准不准只放在記憶體的保管處、准不准模擬行情的控制指令。
   */
  readonly simulated?: true;
  /** 只開模擬行情時，伺服器用轉接器自己的時鐘；真的來源沒有這個欄位（伺服器用 live）。 */
  readonly clock?: MarketClock;
  start(): void;
  stop(): void;
  /**
   * 開始推送一檔的即時資料；推送的資料經 AdapterContext.emit 交給核心。超過來源的額度時回 quotaExceeded。
   * 回應之前就開始推、退訂之後又推幾筆都可以：核心只把「訂到了」之後、退訂之前收到的成交合成 K 棒。
   */
  subscribe(instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>>;
  unsubscribe(instrument: InstrumentId, kind: LiveKind): Promise<void>;
  /** 商品清單與當日資料（instrument.list）。 */
  instruments(): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>>;
  /** 快照：不給代號就是全市場（snapshot.market）。 */
  snapshots(instruments?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>>;
  historyBars(request: HistoryBarRequest): Promise<AdapterResult<Bar[]>>;
  usage(): Promise<AdapterResult<SourceUsage>>;
}

export interface AdapterContext {
  /** 說明書 provides.settings 的值（使用者的設定，沒設的用預設值）。 */
  settings: Readonly<Record<string, unknown>>;
  /** 即時資料（trade、book、sourceStatus）交給核心；核心編流水號、分送。 */
  emit(data: Trade | Book | MarketData): void;
}

export interface AdapterFactory {
  create(context: AdapterContext): Adapter;
}

// ── 運算模組：指標與條件（伺服器與裝置共用同一份程式）───────────────────

/** 一段 K 棒，每個欄位一條 Float64Array；價格已經換成實際價格（小數，草案第 4 節）。 */
export interface SeriesInput {
  start: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
}

export type ParamValues = Readonly<Record<string, number | string | boolean>>;

/** 回傳每條輸出一條和輸入一樣長的 Float64Array，還算不出來的前幾根填 NaN。 */
export type IndicatorFunction = (input: SeriesInput, params: ParamValues) => Record<string, Float64Array>;

/** 回傳每根 K 棒一個真假（1 或 0）。 */
export type ConditionFunction = (input: SeriesInput, params: ParamValues) => Uint8Array;

// ── 畫面模組（裝置）────────────────────────────────────────────────

/** 主程式交給面板的東西。介面不綁框架：主程式給一塊畫面，模組自己畫（D-004 第 3 點）。 */
export interface PanelContext {
  /** 裝置上是一個 HTMLElement；型別在第 5 段接上網頁 App 時定。 */
  readonly element: object;
  readonly phase: () => MarketPhase | undefined;
}

export interface Panel {
  /** 換成這一檔（連動群組切換時呼叫）。 */
  setInstrument(instrument: InstrumentId): void;
  /** 關掉：放掉訂閱與畫面。 */
  dispose(): void;
}

export type PanelFactory = (context: PanelContext) => Panel;
