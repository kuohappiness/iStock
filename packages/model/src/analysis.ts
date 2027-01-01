// 交易分析：裝置與伺服器之間送什麼（docs/tasks/trade-analysis.md 3.10、docs/plans/core-formats.md 6.6）。型別之外只有兩個上限。
// - 數字的樣子一律用 packages/trade-analysis 的，這裡只轉出型別、不另外抄一份；哪一個查詢回什麼，只看 AnalysisQueries。
// - 只走 WebSocket，和庫存一樣：沒有 HTTP 的路徑（瀏覽器會留快取）。裝置只放在記憶體；兩邊的 log 都不寫查了什麼。
// - 沒有答案的數字用 Figure 說為什麼；NaN、無限大不能送（JSON 會變成 null）。金額四捨五入到分，比率到小數第 6 位。
// - instrument 一律有值：找不到市場的寫 UNKNOWN:代號（和帳務的檢視表一樣），不是 null。
// - 主程式只從 context.account.analysis 交給說明書寫了 account.read 的模組。
import type { AfterPath, Analysis, Checks, FeePlan, Mark, Reason, Received, Report, Selection, StopLoss, Trip } from '@istock/trade-analysis';
import type { InstrumentId, Micros, TradingDay } from './types.ts';

export type {
  AfterPath, AfterSale, Basis, Checks, Coarse, Costs, DividendRow, Episode, FeePlan, Figure, LongRow, Mark, Month, Plan, Reason, Received, Report, Selection, StopLoss, Totals, Trip, Why, WinStats,
} from '@istock/trade-analysis';

/** 伺服器算好的那一份現在的樣子。連上時送一次、變了再送。 */
export interface AnalysisState {
  /** 算好的是哪一份：重算過就換一個，只比一不一樣；伺服器重開之後也不能和以前的重複（例如用亂數，不從 1 數起）。還沒有算好過任何一份是 null。 */
  revision: string | null;
  /** 正在算新的一份；上一份照樣查得到。 */
  computing: boolean;
  /** 帳務或行情有新的，還沒算：沒有人問，伺服器就不算。看得到那一頁時隨便問一則（revision 照上面的，null 也可以），它才開始算，算好換 revision。上一份還留著的照樣答；沒有、放掉了的等算好才回（stale，沒有東西可以算的是 notReady）。 */
  outdated?: true;
  /** 算到哪一天；最早從哪一天有部位（期間最早選到這裡）。 */
  through: TradingDay | null;
  since: TradingDay | null;
  /** 股利更新到哪一天（3.4 第 7 點）。 */
  dividendsThrough: TradingDay | null;
  /** 上一次沒算成：database 打不開帳務資料庫、failed 其他（原因看伺服器的 analysis-status）。不能當成沒有交易。 */
  problem?: 'database' | 'failed';
  /** 有算進來的帳戶：代稱與哪一家券商（設定頁照它分）；手續費折扣一個帳戶填一份。 */
  accounts: { accountRef: string; broker: string; /** 它的庫存與已實現最近一次查成的時間。 */ at: Micros | null }[];
  /** 使用者填的手續費折扣，照填的原樣：還沒算好、算失敗時也在（存的時候是整份換掉，畫面要先看得到以前的）。 */
  feePlans: FeePlan[];
}

/** 期間：含頭含尾；沒給 from 是從最早，沒給 to 是到 through。from 比 to 晚是 badQuery；裡面沒有交易日的回空的報表。 */
export interface AnalysisRange { from?: TradingDay; to?: TradingDay }

/** 一次給一頁要的全部數字，換分頁不再查。 */
export interface AnalysisReport {
  /** 每一段的中途加減碼在 episode 那個查詢，這裡只有次數與合計。 */
  report: Omit<Report, 'episodes'> & { episodes: Omit<Report['episodes'], 'list'> & { list: EpisodeRow[] } };
  /**
   * 期間裡抱著過、episodes.list 沒有的那幾段，照 selection：長期持有的、還抱著的、排不出每天部位的、零頭。
   * 和 list 合起來就是持股時間軸與交易明細要的，不重複列。明細不齊、連哪天買的都不知道的不在這裡，看 totals.coarse.items。
   */
  spans: AnalysisSpan[];
  /**
   * list 與 spans 合起來最多 ANALYSIS_MAX_EPISODES 段：再多，一則會大到把連線撐斷。多的只留最近結束的（還抱著的算最近），
   * 這裡寫少列幾段，畫面要寫出來；合計照全部的算。
   */
  omitted: number;
  /** 和 report.curve.days 同一排：那天比之前的最高點低多少（0 或負的）；還沒有買進的部位以前是 null。 */
  drawdown: (number | null)[];
  checks: Checks;
  /** 上面出現過的每一檔的股名；查不到的沒有，畫面寫代號。 */
  names: Record<InstrumentId, string>;
  /** 使用者標過的那幾檔。 */
  marks: Record<InstrumentId, Mark>;
}
export interface AnalysisSpan {
  id: number;
  account: string;
  instrument: InstrumentId;
  direction: 'long' | 'short' | 'both';
  dayTrade: boolean;
  mark: Mark;
  /** 只剩零頭（3.3）的那幾股。 */
  dust: boolean;
  /** 不在交易日曆上的是 null。 */
  open: TradingDay | null;
  /** 期間的最後一天還抱著的是 null，就算之後賣光了（和 report.episodes.open 算法一樣）。 */
  close: TradingDay | null;
  /** 整段的：從買進那天算到 close，還抱著的算到期間的最後一天；期間以前就買的也從買進算起，和 list 一樣。不知道的是 null。 */
  pnl: number | null;
  rate: number | null;
  /** 不是 null：排不出每天的部位，rate 是 null。 */
  reason: Reason | null;
}
export type EpisodeRow = Omit<Report['episodes']['list'][number], 'trips'> & { /** 中途加減碼有幾次。 */ trips: number };

/** 一段的明細：交易明細展開、加減碼用。trades、changes 的股數與價格照當時的，不換成現在的。 */
export interface EpisodeDetail {
  /** fee、tax 是扣掉折讓之後的，和 Episode.costs 一致。同一天同方向、不同價的不合併。 */
  trades: { day: TradingDay; side: 'buy' | 'sell'; quantity: number; price: number; fee: number; tax: number; /** 拆不出是稅還是手續費的，和利息、借券費。 */ other: number }[];
  dividends: { day: TradingDay; payDay: TradingDay | null; amount: number; received: boolean }[];
  /** 不是買賣、股數自己變的：配股、分割、減資。quantity 是增減幾股（減資是負的）；refund 是退還的股款。買賣、股利加上它，才湊得到這一段的損益。 */
  changes: { day: TradingDay; quantity: number; refund: number }[];
  /** from、to 是交易日，不是日曆上的位置。quantity 是換成這一段結束時的股數：中間分割過的，會和 trades 的不一樣，畫面要寫明。 */
  trips: (Omit<Trip, 'from' | 'to'> & { from: TradingDay; to: TradingDay })[];
}
export type AnalysisPriceChart = NonNullable<ReturnType<Analysis['priceChart']>>;

/** 每一種查詢要給什麼、回什麼。找不到那一段、那一檔的回 null。 */
export interface AnalysisQueries {
  report: { ask: AnalysisRange & { selection: Selection }; value: AnalysisReport };
  episode: { ask: { id: number }; value: EpisodeDetail | null };
  /**
   * 從進場起每天收盤的累計報酬率；鍵是段的 id。和 report.episodes.list 同一批：只有「交易」、已經結束、算得出勝負的，不看 selection。
   * 一次最多 ANALYSIS_MAX_PATHS 段（多的回 badQuery），多的分好幾次問、上一次回來再問；四捨五入到小數第 4 位。找不到的段不在裡面。
   */
  paths: { ask: { ids: number[] }; value: Record<number, number[]> };
  /** 整段賣光之後 60 個交易日以內每天的含息漲跌，和同一段日子的大盤；鍵、一次最多幾段、四捨五入都和 paths 一樣。先賣後買的沒有，不在裡面。 */
  afterPaths: { ask: { ids: number[] }; value: Record<number, AfterPath> };
  /** 都換成最後一天的股數，和 analyze().priceChart 一樣。 */
  priceChart: { ask: { instrument: InstrumentId }; value: AnalysisPriceChart | null };
  /** limit：0.1 是賠 10% 就賣；大於 0、不超過 1。拉桿一直動時等上一個回來再問，中間的不問，不然會收到 busy。 */
  stopLoss: { ask: AnalysisRange & { limit: number }; value: StopLoss };
}
/** paths、afterPaths 一次最多問幾段。伺服器一條連線排不下太大的一則（會把連線撐斷，報價跟著斷）。 */
export const ANALYSIS_MAX_PATHS = 1000;
/** 一份報表最多列幾段。 */
export const ANALYSIS_MAX_EPISODES = 8000;
export type AnalysisKind = keyof AnalysisQueries;
export type AnalysisQuery = { [K in AnalysisKind]: { kind: K } & AnalysisQueries[K]['ask'] }[AnalysisKind];

/**
 * 查不到的原因：notReady 還沒算好、stale 帶的 revision 已經換了（段的 id 只在同一份裡有效；照新的 state 再查）、
 * badQuery 寫法不對（日期、limit、不認得的 kind）、busy 同一台裝置排太多、failed 算的時候出錯。
 * 伺服器換了新的一份時先送 analysis、之後才回 stale，裝置重查時才拿得到新的 revision。
 * 裝置自己另外會用到 disconnected（斷線了）、timeout（等超過 1 分鐘：連線可能已經斷了、瀏覽器還不知道）。
 */
export type AnalysisQueryReject = 'notReady' | 'stale' | 'badQuery' | 'busy' | 'failed' | 'disconnected' | 'timeout';
export type AnalysisReply<K extends AnalysisKind = AnalysisKind> = { ok: true; value: AnalysisQueries[K]['value'] } | { ok: false; code: AnalysisQueryReject };

/**
 * 使用者自己寫的三種設定（3.7）。後到伺服器的算數，不帶看到的版本；存好就重算，新的一份從 analysis 推給每一台。
 * 存好先送帶著新設定的 analysis（computing 是 true、revision 不變），再回 ok：不然使用者接著存第二次，會用舊的折扣蓋掉剛存的。
 * 晚上收集時資料庫在用，要排隊，回答可能等很久：畫面寫「存檔中」。斷線時不知道存了沒有；三種都是整個蓋掉，連上後再送一次結果一樣。
 */
export type AnalysisCommand =
  /** null 是拿掉標記，等於「交易」，系統會再建議。 */
  | { op: 'mark'; instrument: InstrumentId; mark: Mark | null }
  /** 除息日要過了、對得到股利，不然回 unknownDividend；金額是 0 以上的數字，不然回 badCommand。 */
  | { op: 'received'; received: Received }
  /** 拿掉實收，回到估算；checks.unmatchedReceived 裡對不到股利的也這樣拿掉。另外一種指令：填錯的數字才不會變成拿掉。 */
  | { op: 'removeReceived'; received: Omit<Received, 'amount'> }
  /** 一個帳戶的整份換掉，照 from 先後；空的是拿掉。discount 大於 0、不超過 1（六折是 0.6），minFee 是 0 以上；不合的、同一個 from 出現兩次的回 badCommand。 */
  | { op: 'feePlans'; account: string; plans: Omit<FeePlan, 'account'>[] };
/** disconnected 是裝置自己回的：斷線了。notReady：這台伺服器還沒有這個功能，或還沒算好（存實收時，要先看得到有哪些股利）。 */
export type AnalysisCommandReject = 'notReady' | 'disconnected' | 'badOpId' | 'badCommand' | 'unknownInstrument' | 'unknownAccount' | 'unknownDividend' | 'internal';
export type AnalysisCommandResult = { ok: true } | { ok: false; code: AnalysisCommandReject };
