// 永豐（shioaji）證券帳戶的回應讀成共用的形狀，給 derive.ts 算整理層。別家券商加一個同樣形狀的檔，在 derive.ts 的 READERS 登記。
// 看不懂的（少了欄位、認不得的種類、日期或數字讀不出來）丟出 Unreadable：整次不採用、列給使用者看，不猜、不默默略過。
import { greater, isZero, negate, subtract, toDecimal, toScaled } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import { isDay } from './raw.ts';
import type { FetchRow, Kind, Direction, LotRow, PositionRow, RealizedRow, SourceReader } from './reader.ts';
import { Unreadable } from './reader.ts';

type Raw = Readonly<Record<string, unknown>>;

/** cond 欄 → 種類與方向。興櫃（Emerging）與餘額交割（Netting）都是用現金買的，算現股。 */
const CONDS: Readonly<Record<string, readonly [Kind, Direction]>> = {
  Cash: ['cash', 'long'], Emerging: ['cash', 'long'], Netting: ['cash', 'long'], MarginTrading: ['margin', 'long'],
  ShortSelling: ['short', 'short'], SBLShort: ['sbl_short', 'short'], SBLShortPriceExempt: ['sbl_short', 'short'],
};

function condOf(row: Raw): readonly [Kind, Direction] {
  const found = typeof row.cond === 'string' && Object.hasOwn(CONDS, row.cond) ? CONDS[row.cond] : undefined;
  if (!found) throw new Unreadable('cond');
  return found;
}
/** 庫存與它的每一批自己寫著方向（Buy、Sell）；和種類對不起來的（例如現股先賣）以它寫的為準。 */
function directionOf(row: Raw): Direction {
  if (row.direction === 'Buy') return 'long';
  if (row.direction === 'Sell') return 'short';
  throw new Unreadable('direction');
}
function symbolOf(row: Raw): string {
  if (typeof row.code !== 'string' || !/^[A-Za-z0-9]{1,16}$/.test(row.code)) throw new Unreadable('code');
  return row.code;
}
function dayOf(value: unknown): string {
  const m = typeof value === 'string' ? /^(\d{4})-?(\d{2})-?(\d{2})(?:[ T].*)?$/.exec(value.trim()) : null;
  const day = m ? `${m[1]}-${m[2]}-${m[3]}` : '';
  if (!isDay(day)) throw new Unreadable('date');
  return day;
}
/** 大得離譜的數字：不擋的話，整理層換成整數時放不下，一筆壞資料就讓整份都算不出來。 */
const LIMIT: Decimal = { n: 1_000_000_000_000n, s: 0 };
const PRICE_LIMIT: Decimal = { n: 10_000_000n, s: 0 };
function optional(row: Raw, field: string, limit = LIMIT): Decimal | undefined {
  const value = toDecimal(row[field]);
  if (value && (greater(value, limit) || greater(negate(limit), value))) throw new Unreadable('range');
  return value;
}
function numberOf(row: Raw, field: string, limit = LIMIT): Decimal {
  const value = optional(row, field, limit);
  if (!value) throw new Unreadable(field);
  return value;
}
/** 股數。當天賣光的可能還列著、寫 0 股：庫存與每一批准許 0，整理層略過；平倉不會是 0。 */
function sharesOf(row: Raw, least = 0): number {
  const shares = toScaled(numberOf(row, 'quantity'), 0);
  if (shares === undefined || shares < least || !isZero(subtract(numberOf(row, 'quantity'), { n: BigInt(shares), s: 0 }))) throw new Unreadable('quantity');
  return shares;
}
function priceOf(row: Raw): Decimal {
  const value = numberOf(row, 'price', PRICE_LIMIT);
  if (value.n < 0n) throw new Unreadable('price');
  return value;
}
const orderNo = (row: Raw): string | undefined => (typeof row.dseq === 'string' && row.dseq !== '' ? row.dseq : undefined);

/** 已實現的清單裡，晚上會換的書號、流水號與暫時的編號：比對內容有沒有變時不看（結果檔〈第 0 段〉第 2 點）。 */
const VOLATILE = new Set(['id', 'dseq', 'seqno']);

export const sinopac: SourceReader = {
  currency: 'TWD',
  // 💡 台股：手續費 0.1425%（最低 20 元）加證交稅 0.3%，留一倍多的餘裕；多出來的多半是損益裡有明細沒寫的東西。
  closeCostLimit: { percent: 1, plus: 100 },
  positions: (rows) => rows.map((row): PositionRow => {
    const [kind] = condOf(row);
    return { symbol: symbolOf(row), kind, direction: directionOf(row), quantity: sharesOf(row), avgPrice: priceOf(row), lastPrice: optional(row, 'last_price', PRICE_LIMIT), unrealized: optional(row, 'pnl') };
  }),
  positionLots: (rows) => rows.map((row): LotRow => ({
    symbol: symbolOf(row), kind: condOf(row)[0], direction: directionOf(row), openDay: dayOf(row.date), price: priceOf(row), quantity: sharesOf(row),
    fee: optional(row, 'fee'), orderNo: orderNo(row),
  })),
  realized: (rows) => rows.map((row): RealizedRow => {
    const [kind, direction] = condOf(row);
    // pr_ratio 是比例、pnl_pct 是百分比。
    const ratio = toDecimal(row.pr_ratio);
    const percent = toDecimal(row.pnl_pct);
    return {
      symbol: symbolOf(row), kind, direction, closeDay: dayOf(row.date), price: priceOf(row), quantity: sharesOf(row, 1), pnl: numberOf(row, 'pnl'),
      returnRatio: ratio ? Number(ratio.n) / 10 ** ratio.s : percent ? Number(percent.n) / 10 ** (percent.s + 2) : undefined, orderNo: orderNo(row),
    };
  }),
  realizedLots: (rows) => rows.map((row): LotRow => {
    const [kind, direction] = condOf(row);
    return {
      symbol: symbolOf(row), kind, direction, openDay: dayOf(row.date), price: priceOf(row), quantity: sharesOf(row), orderNo: orderNo(row),
      fee: optional(row, 'fee'), tax: optional(row, 'tax'), cost: optional(row, 'cost'), interest: optional(row, 'interest'), borrowFee: optional(row, 'shortselling_fee'),
      exDividend: optional(row, 'ex_dividend_amt'),
    };
  }),
  stable: (row: FetchRow) => JSON.stringify(Object.entries(row).filter(([key]) => !VOLATILE.has(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
};
