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
export interface PositionRow extends Item { avgPrice: Decimal; lastPrice?: Decimal | undefined; unrealized?: Decimal | undefined; /** 整檔的融資金額：只拿來猜對不上的原因。 */ loan?: Decimal | undefined }
export interface RealizedRow extends Item { closeDay: string; price: Decimal; pnl: Decimal; returnRatio?: number | undefined; orderNo?: string | undefined }
/** 一批：還沒平倉的，或一筆平倉配到的。price 是一股的價格。沒給的欄位是 undefined，不是 0。 */
export interface LotRow extends Item {
  openDay: string; price: Decimal; orderNo?: string | undefined;
  fee?: Decimal | undefined; tax?: Decimal | undefined; cost?: Decimal | undefined; interest?: Decimal | undefined; borrowFee?: Decimal | undefined; exDividend?: Decimal | undefined;
  /** 平倉時還了多少融資金額、多少融券的保證金與擔保品：看得出這一批真的是哪一種；沒寫或讀不懂是 undefined，不是 0。 */
  loanRepaid?: Decimal | undefined; marginRepaid?: Decimal | undefined; /** 這幾格有寫、但讀不懂。 */ repaidUnclear?: boolean | undefined;
}

/** 券商給的還沒平倉的一批：paid 是整批的付出成本，loan 是融資的這一批跟券商借的（融資金額）；單價由 held.ts 算。 */
export interface HeldLotRow extends Omit<LotRow, 'price' | 'cost'> { paid: Decimal; loan?: Decimal | undefined }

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
  /** 猜對不上的原因（clues.ts），也決定種類和清單不同的明細採不採用（derive.ts 的 sureSale，照清單與照明細兩邊都用它）：放寬它，掛錯的明細就比較容易混進來。 */
  usualCloseCost(direction: Direction, dayTrade: boolean): UsualCost;
  /** 融資買、融券賣的同日當沖（資券相抵），兩邊的稅費算在同一筆時是多少：usual 是平常的，stretch 是費用沒寫、或寫牌價卻照折扣算損益時最寬的（from 是負的那邊也加上 plus）。 */
  offsetCost: { usual: UsualCost; stretch: UsualCost };
  /** 這一種部位的損益有沒有把明細的除權息算進去；不確定的是 false：那一筆的平倉稅費不倒推。 */
  dividendInPnl(kind: Kind): boolean;
  /** 清單寫 listed、明細寫 detail，可能是同一筆的兩種寫法（不是掛錯）。 */
  sameThing(listed: Kind, detail: Kind): boolean;
  /** 代號看起來是哪一種商品：回固定的幾個代碼（clues.ts），不回代號。 */
  symbolShape(symbol: string): string;
  /** 這個價格落不落在那種商品的升降單位上：成交價會，平均出來的多半不會。不知道那種商品的規則、或升降單位小到平均出來的也會落在上面，是 undefined。只拿來猜原因（clues.ts）。 */
  onTick(symbol: string, price: Decimal): boolean | undefined;
  positions(rows: readonly FetchRow[]): PositionRow[];
  positionLots(rows: readonly FetchRow[]): HeldLotRow[];
  realized(rows: readonly FetchRow[]): RealizedRow[];
  realizedLots(rows: readonly FetchRow[]): LotRow[];
  /** 平倉的明細看不懂價格時，是哪一種情況：回固定的幾個代碼（clues.ts），不回內容。 */
  priceTrouble(rows: readonly FetchRow[], parent: RealizedRow): string[];
  /** 已實現的一筆換成比對用的文字：會自己換掉的欄位（書號這類）不算。 */
  stable(row: FetchRow): string;
}
