// 交易分析的輸入（docs/tasks/trade-analysis.md 3.2～3.9）。欄位跟著帳務的檢視表（packages/accounting/FORMAT.md）走，由呼叫的人換過來。
// - 日子一律是 YYYY-MM-DD 的交易日，金額是一般的小數（新台幣到元），股數是正的。
// - 沒有資料寫 null，不寫 0：null 的會移到「只有總數的那一塊」或標待確認，不會被當成 0。

export type Kind = 'cash' | 'margin' | 'short' | 'sbl_short';
export type Direction = 'long' | 'short';
/** 長期持有或交易；沒標的算交易。 */
export type Mark = 'long' | 'trade';
export type Selection = 'all' | Mark;

/** 一筆平倉配到的一批（`v_closed_lot`）。 */
export interface ClosedLot {
  tradeId?: string | null;
  openDay: string;
  /** 券商給的建立價格；配股是 0。 */
  openPrice: number;
  /** 平倉那天的股數（分割、減資之後的）。 */
  quantity: number;
  fee: number | null;
  tax: number | null;
  interest: number;
  borrowFee: number;
  /** 這一批的 `pnl` 裡含多少除權息；不知道是 null。 */
  dividendInPnl: number | null;
}
/** 一筆平倉（`v_realized`）。 */
export interface Realized {
  id: string;
  account: string;
  instrument: string;
  kind: Kind;
  direction: Direction;
  closeDay: string;
  price: number;
  quantity: number;
  /** 券商算的損益：已經扣掉費用、含除權息。 */
  pnl: number;
  /** 倒推的平倉稅費；算不出合理的是 null。這裡會用同一批數字再倒推一次，差超過 1 元的不用。 */
  closeCost: number | null;
  /** 明細沒齊是 null；股數加起來要等於 quantity。 */
  lots: readonly ClosedLot[] | null;
}
/** 還沒平倉的一批（`v_open_lot`）。 */
export interface OpenLot {
  account: string;
  instrument: string;
  kind: Kind;
  direction: Direction;
  tradeId?: string | null;
  openDay: string;
  openPrice: number;
  quantity: number;
  /** 是哪一天的庫存：股數是那一天的。不能早於 through。 */
  asOf: string;
  fee: number | null;
  /** 先賣的那一邊的證交稅；沒給就照稅率估。 */
  tax?: number | null;
}
/** 帳務存下的每日庫存（`v_position_day`）：只拿來核對推出來的股數。 */
export interface PositionDay { account: string; instrument: string; kind: Kind; day: string; quantity: number }
/** 還抱著、但沒有每一批明細的一檔：算到的那天的庫存。unrealized 是券商算的未實現損益。 */
export interface Holding { account: string; instrument: string; kind: Kind; direction: Direction; quantity: number; averagePrice: number | null; unrealized: number | null }
export interface CoveredDay { account: string; what: 'positions' | 'realized'; day: string; state: string }

/** 一天的收盤（原始價）；有最高最低時，認得出券商給的是分割前還是分割後的價格。 */
export interface Bar { day: string; close: number; high?: number; low?: number }
/** 一檔的一次公司行動：同一天除權又除息寫在同一筆。沒有的那幾格不寫；有這回事、但數字拿不到寫 null。 */
export interface ShareEvent {
  instrument: string;
  /** 除權息日，或恢復買賣日。 */
  day: string;
  /** 每股現金股利（元）。 */
  cash?: number | null;
  /** 每股配幾股（每千股配 200 股是 0.2）。 */
  stock?: number | null;
  /** 換發率：之前的 1 股變成幾股（分割成四股是 4，減資剩八成是 0.8）。 */
  ratio?: number | null;
  /** 減資每股（之前的）退還的現金（元）。 */
  refund?: number | null;
  /** 現金增資除權：算不出來，那幾批標待確認。 */
  rightsIssue?: boolean;
  /** 交易所的參考價：那天沒成交時當收盤價用。 */
  reference?: number;
  /** 發放日：只拿來顯示，不影響任何數字。 */
  payDay?: string | null;
}
/** 使用者改成實收的股利：掛在帳戶、哪一檔、除息日上。 */
export interface Received { account: string; instrument: string; day: string; amount: number }

/** 哪一種商品，決定證交稅。不知道的不要給。 */
export type TaxClass = 'stock' | 'etf' | 'bondEtf' | 'activeBondEtf';
/** 一個帳戶從某一天起的手續費折扣。 */
export interface FeePlan {
  account: string;
  from: string;
  /** 打幾折：六折是 0.6。 */
  discount: number;
  /** 打折後一筆最少收多少。 */
  minFee: number;
  /** 券商給的手續費：list 還沒打折、net 已經打過折、auto 自動判斷。 */
  basis: 'list' | 'net' | 'auto';
}

export interface AnalysisInput {
  /** 交易日曆，照先後：從最早的買進以前，到帳務最新的那一天（可以比 through 晚）。 */
  days: readonly string[];
  /** 算到哪一天（throughDay 算的）。 */
  through: string;
  realized: readonly Realized[];
  openLots: readonly OpenLot[];
  positionDays?: readonly PositionDay[];
  /** 還抱著、沒有每一批明細的：只有總數。同一檔同一種在 openLots 裡有幾批的，以這裡為準。 */
  holdings?: readonly Holding[];
  /** 每一檔的日 K，照先後。只在一開始讀一次，算好之後不再用。 */
  bars: ReadonlyMap<string, Iterable<Bar>>;
  events: readonly ShareEvent[];
  /** 哪一檔的哪一段日子（含頭尾）還沒查到有沒有公司行動：那段時間抱著的標待確認，不當成沒有。比 through 晚的，只在股數和存下的庫存對不上時才標。 */
  unknown?: readonly { instrument: string; from: string; to: string }[];
  received?: readonly Received[];
  /** 含息的大盤。 */
  index: readonly { day: string; value: number }[];
  marks?: ReadonlyMap<string, Mark>;
  feePlans?: readonly FeePlan[];
  taxClass?: ReadonlyMap<string, TaxClass>;
  options?: Partial<Options>;
}
export interface Options {
  /** 無風險利率（一年）。 */
  riskFree: number;
  /** 一年幾個交易日。 */
  yearDays: number;
  /** 不到幾段不下勝率的結論。 */
  minEpisodes: number;
  /** 不到幾個交易日不寫年化的數字。 */
  minDays: number;
  /** 剩下的市值不到最多時的這個比例，當成零頭。 */
  dust: number;
  /** 新股最多幾天還沒進帳戶，仍當成應收。 */
  creditDays: number;
  /** 滾動波動率看幾個交易日。 */
  rollingDays: number;
  /** 沒有公司行動、一天的漲跌超過這個比例就列出來。 */
  jumpLimit: number;
}
export const DEFAULTS: Options = { riskFree: 0.015, yearDays: 245, minEpisodes: 10, minDays: 60, dust: 0.01, creditDays: 120, rollingDays: 60, jumpLimit: 0.105 };

/** 為什麼移到只有總數的那一塊。 */
export type Reason =
  | 'lotsMissing' // 明細不齊
  | 'holdingLots' // 還抱著的，買進的明細沒有或對不上
  | 'closeCost' // 平倉的稅費倒推不出合理的數字
  | 'noMarket' // 找不到那天是哪個市場
  | 'noPrice' // 沒有收盤價
  | 'badDay' // 日子不在交易日曆上、先後不對，或庫存比算到的那天舊
  | 'feeMissing' // 買進沒有手續費
  | 'dividendUnknown' // 有除權息、數字拿不到
  | 'dividendInPnl' // 不知道券商的損益含多少除權息
  | 'shortDividend' // 融券、借券遇到除權息
  | 'rightsIssue' // 現金增資除權
  | 'ratioUnknown' // 換發率或退還的股款拿不到
  | 'eventUnknown' // 抱著的期間有幾天還沒查到有沒有公司行動
  | 'priceFar' // 買進或平倉的價格和那天的最高最低差兩倍以上
  | 'priceBasis' // 分不出券商給的是換發前還是換發後的價格
  | 'stockDividend'; // 配股的股數對不上，或太久沒進帳戶

/** 一個可能沒有答案的數字：沒有時寫為什麼，不寫 0。 */
export type Figure = { value: number } | { value: null; why: Why };
export type Why = 'few' | 'none' | 'noLoss' | 'noWin' | 'flat' | 'noIndex' | 'noAnswer';
