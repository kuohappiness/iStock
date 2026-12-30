// 交易分析：裝置與伺服器之間送什麼（docs/tasks/trade-analysis.md 3.10、docs/plans/core-formats.md 6.6）。只有型別，沒有程式。
// - 數字的樣子一律用 packages/trade-analysis 的，這裡只轉出型別、不另外抄一份；哪一個查詢回什麼，只看 AnalysisQueries。
// - 只走 WebSocket，和庫存一樣：沒有 HTTP 的路徑（瀏覽器會留快取）。裝置只放在記憶體；兩邊的 log 都不寫查了什麼。
// - 主程式只從 context.account.analysis 交給說明書寫了 account.read 的模組。
import type { Analysis, Checks, FeePlan, Mark, Received, Report, Selection, StopLoss, Trip } from '@istock/trade-analysis';
import type { InstrumentId, Micros, TradingDay } from './types.ts';

export type {
  AfterSale, Basis, Checks, Coarse, Costs, DividendRow, Episode, FeePlan, Figure, LongRow, Mark, Month, Plan, Reason, Received, Report, Selection, StopLoss, Totals, Trip, Why, WinStats,
} from '@istock/trade-analysis';

/** 伺服器算好的那一份現在的樣子。連上時送一次、變了再送。 */
export interface AnalysisState {
  /** 算好的是哪一份：重算過就換一個，只比一不一樣。還沒有算好過任何一份是 null，這時查詢一律回 notReady。 */
  revision: string | null;
  /** 正在算新的一份；上一份照樣查得到。 */
  computing: boolean;
  /** 算到哪一天；最早從哪一天有部位（期間最早選到這裡）。 */
  through: TradingDay | null;
  since: TradingDay | null;
  /** 股利更新到哪一天（3.4 第 7 點）。 */
  dividendsThrough: TradingDay | null;
  /** 上一次沒算成：database 打不開帳務資料庫、failed 其他（原因看伺服器的 analysis-status）。不能當成沒有交易。 */
  problem?: 'database' | 'failed';
  /** 有算進來的帳戶：代稱與哪一家券商（設定頁照它分）；手續費折扣一個帳戶填一份。 */
  accounts: { accountRef: string; broker: string; at: Micros | null }[];
}

/** 期間：含頭含尾；沒給 from 是從最早，沒給 to 是到 through。 */
export interface AnalysisRange { from?: TradingDay; to?: TradingDay }

/** 一次給一頁要的全部數字，換分頁不再查。 */
export interface AnalysisReport {
  /** 每一段的中途加減碼在 episode 那個查詢，這裡只有合計。 */
  report: Omit<Report, 'episodes'> & { episodes: Omit<Report['episodes'], 'list'> & { list: EpisodeRow[] } };
  checks: Checks;
  /** 上面出現過的每一檔的股名；查不到的沒有，畫面寫代號。 */
  names: Record<InstrumentId, string>;
  /** 使用者標過的那幾檔。 */
  marks: Record<InstrumentId, Mark>;
}
export type EpisodeRow = Omit<Report['episodes']['list'][number], 'trips'>;

/** 一段的明細：交易明細展開、加減碼用。股數與價格照當時的，不換成現在的。 */
export interface EpisodeDetail {
  /** fee、tax 是扣掉折讓之後的，和 Episode.costs 一致。同一天同方向、不同價的不合併。 */
  trades: { day: TradingDay; side: 'buy' | 'sell'; quantity: number; price: number; fee: number; tax: number; /** 拆不出是稅還是手續費的，和利息、借券費。 */ other: number }[];
  dividends: { day: TradingDay; payDay: TradingDay | null; amount: number; received: boolean }[];
  /** 不是買賣、股數自己變的：配股、分割、減資。quantity 是增減幾股（減資是負的）；refund 是退還的股款。買賣、股利加上它，才湊得到這一段的損益。 */
  changes: { day: TradingDay; quantity: number; refund: number }[];
  /** from、to 是交易日，不是日曆上的位置。 */
  trips: (Omit<Trip, 'from' | 'to'> & { from: TradingDay; to: TradingDay })[];
}
export type AnalysisPriceChart = NonNullable<ReturnType<Analysis['priceChart']>>;

/** 每一種查詢要給什麼、回什麼。找不到那一段、那一檔的回 null。 */
export interface AnalysisQueries {
  report: { ask: AnalysisRange & { selection: Selection }; value: AnalysisReport };
  episode: { ask: { id: number }; value: EpisodeDetail | null };
  /** 從進場起每天收盤的累計報酬率；鍵是段的 id。和 report.episodes.list 同一批：只有「交易」、已經結束、算得出勝負的，不看 selection。 */
  paths: { ask: AnalysisRange; value: Record<number, number[]> };
  /** 都換成最後一天的股數，和 analyze().priceChart 一樣。 */
  priceChart: { ask: { instrument: InstrumentId }; value: AnalysisPriceChart | null };
  /** limit：0.1 是賠 10% 就賣；大於 0、不超過 1。拉桿一直動時等上一個回來再問，中間的不問，不然會收到 busy。 */
  stopLoss: { ask: AnalysisRange & { limit: number }; value: StopLoss };
}
export type AnalysisKind = keyof AnalysisQueries;
export type AnalysisQuery = { [K in AnalysisKind]: { kind: K } & AnalysisQueries[K]['ask'] }[AnalysisKind];

/**
 * 查不到的原因：notReady 還沒算好、stale 帶的 revision 已經換了（段的 id 只在同一份裡有效；照新的 state 再查）、
 * badQuery 寫法不對（日期、limit、不認得的 kind）、busy 同一台裝置排太多、failed 算的時候出錯。
 * 裝置自己另外會用到 disconnected：等的時候斷線了。
 */
export type AnalysisQueryReject = 'notReady' | 'stale' | 'badQuery' | 'busy' | 'failed' | 'disconnected';
export type AnalysisReply<K extends AnalysisKind = AnalysisKind> = { ok: true; value: AnalysisQueries[K]['value'] } | { ok: false; code: AnalysisQueryReject };

/**
 * 使用者自己寫的三種（3.7）。後到伺服器的算數，不帶看到的版本；存好就重算，新的一份從 analysis 推給每一台。
 * 晚上收集時資料庫在用，要排隊，回答可能等很久：畫面寫「存檔中」。斷線時不知道存了沒有；三種都是整個蓋掉，連上後再送一次結果一樣。
 */
export type AnalysisCommand =
  /** null 是拿掉標記，等於「交易」，系統會再建議。 */
  | { op: 'mark'; instrument: InstrumentId; mark: Mark | null }
  /** amount 是 null：拿掉實收，回到估算；checks.unmatchedReceived 裡對不到股利的也這樣拿掉。填數字的，除息日要過了、對得到股利，不然回 unknownDividend。 */
  | { op: 'received'; received: Omit<Received, 'amount'> & { amount: number | null } }
  /** 一個帳戶的整份換掉，照 from 先後；空的是拿掉。同一個 from 出現兩次回 badCommand。 */
  | { op: 'feePlans'; account: string; plans: Omit<FeePlan, 'account'>[] };
export type AnalysisCommandReject = 'badOpId' | 'badCommand' | 'unknownInstrument' | 'unknownAccount' | 'unknownDividend' | 'internal';
export type AnalysisCommandResult = { ok: true } | { ok: false; code: AnalysisCommandReject };
