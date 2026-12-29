// 一家券商的回應怎麼讀：每家一個 SourceReader（永豐在 sinopac.ts），整理層只認得這裡的形狀。
import type { Decimal } from './decimal.ts';

/** 現股、融資、融券、借券賣出。 */
export type Kind = 'cash' | 'margin' | 'short' | 'sbl_short';
/** 先買後賣是 long，先賣後買是 short。 */
export type Direction = 'long' | 'short';
export type FetchRow = Readonly<Record<string, unknown>>;

/** 回應看不懂。code 是哪個欄位或哪一種問題，不帶內容。 */
export class Unreadable extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`看不懂：${code}`);
    this.name = 'Unreadable';
    this.code = code;
  }
}

interface Item { symbol: string; kind: Kind; direction: Direction; quantity: number }
export interface PositionRow extends Item { avgPrice: Decimal; lastPrice?: Decimal | undefined; unrealized?: Decimal | undefined }
export interface RealizedRow extends Item { closeDay: string; price: Decimal; pnl: Decimal; returnRatio?: number | undefined; orderNo?: string | undefined }
/** 一批：還沒平倉的，或一筆平倉配到的。沒給的欄位是 undefined，不是 0。 */
export interface LotRow extends Item {
  openDay: string; price: Decimal; orderNo?: string | undefined;
  fee?: Decimal | undefined; tax?: Decimal | undefined; cost?: Decimal | undefined; interest?: Decimal | undefined; borrowFee?: Decimal | undefined; exDividend?: Decimal | undefined;
}

export interface CostLimit { perTenThousand: number; plus: number }
/** 平常的平倉稅費：成交金額的萬分之 from 到萬分之 to、再加多少錢。 */
export interface UsualCost { from: number; to: number; plus: number }
export interface SourceReader {
  /** 證券帳戶的幣別。 */
  currency: string;
  /** 這個時間點（epoch 微秒）是交易所那邊的哪一天。 */
  dayAt(at: number): string;
  /** 那一天的帳務從什麼時候起算數（epoch 微秒）：更早查到的可能還會變。 */
  finalAt(day: string): number;
  /** 倒推的平倉稅費最多是成交金額的萬分之幾、再加多少錢；超過就不合理。每個市場的費率不一樣，加新的市場要各自定。dayTrade 是整筆都是現股當沖的。 */
  closeCostLimit: { normal: CostLimit; dayTrade: CostLimit };
  /** 只拿來猜對不上的原因（clues.ts），不影響採不採用。 */
  usualCloseCost(direction: Direction, dayTrade: boolean): UsualCost;
  /** 代號看起來是哪一種商品：回固定的幾個代碼（clues.ts），不回代號。 */
  symbolShape(symbol: string): string;
  positions(rows: readonly FetchRow[]): PositionRow[];
  positionLots(rows: readonly FetchRow[]): LotRow[];
  realized(rows: readonly FetchRow[]): RealizedRow[];
  realizedLots(rows: readonly FetchRow[]): LotRow[];
  /** 已實現的一筆換成比對用的文字：會自己換掉的欄位（書號這類）不算。 */
  stable(row: FetchRow): string;
}
