// 永豐（shioaji）證券帳戶的回應讀成共用的形狀，給 derive.ts 算整理層。別家券商加一個同樣形狀的檔，在 derive.ts 的 READERS 登記。
// 看不懂的（少了欄位、認不得的種類、日期或數字讀不出來）丟出 Unreadable：整次不採用、列給使用者看，不猜、不默默略過。
import { greater, isNegative, isZero, negate, subtract, times, toDecimal, toScaled } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import { isDay } from './raw.ts';
import type { FetchRow, HeldLotRow, Kind, Direction, LotRow, PositionRow, RealizedRow, SourceReader } from './reader.ts';
import { Unreadable } from './reader.ts';

type Raw = Readonly<Record<string, unknown>>;

/** cond 欄 → 種類與方向。興櫃（Emerging）與餘額交割（Netting）都是用現金買的，算現股。 */
const CONDS: Readonly<Record<string, readonly [Kind, Direction]>> = {
  Cash: ['cash', 'long'], Emerging: ['cash', 'long'], Netting: ['cash', 'long'], MarginTrading: ['margin', 'long'],
  ShortSelling: ['short', 'short'], SBLShort: ['sbl_short', 'short'], SBLShortPriceExempt: ['sbl_short', 'short'],
};

/** cond 欄是現股、融資、融券還是借券賣出；看不懂的是 undefined。 */
export const sinopacKind = (cond: unknown): Kind | undefined => (typeof cond === 'string' && Object.hasOwn(CONDS, cond) ? CONDS[cond]![0] : undefined);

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
  // 有寫、但讀不懂的不能當成沒給。
  if (!value && row[field] !== undefined && row[field] !== null && row[field] !== '') throw new Unreadable(field);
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
function priceOf(row: Raw, limit = PRICE_LIMIT): Decimal {
  const value = numberOf(row, 'price', limit);
  if (value.n < 0n) throw new Unreadable('price');
  return value;
}
/** 整批的付出成本與股數；除出來的單價和別的價格一樣有上限。 */
function paidOf(row: Raw): { paid: Decimal; quantity: number } {
  const [paid, quantity] = [priceOf(row, LIMIT), sharesOf(row)];
  if (quantity && greater(paid, times(PRICE_LIMIT, quantity))) throw new Unreadable('range');
  return { paid, quantity };
}
const orderNo = (row: Raw): string | undefined => (typeof row.dseq === 'string' && row.dseq !== '' ? row.dseq : undefined);

/** 已實現的清單裡，晚上會換的書號、流水號與暫時的編號：比對內容有沒有變時不看（結果檔〈第 0 段〉第 2 點）。 */
const VOLATILE = new Set(['id', 'dseq', 'seqno']);

/** 台北比 UTC 早幾毫秒，沒有日光節約。 */
const TAIPEI = 8 * 3_600_000;

/** 台股的升降單位（分）：從幾元起是多少。和 modules/market-tw 的表一樣（證交所營業細則第 62 條）；這個套件不引用別的套件，由伺服器的測試核對；權證與可轉債沒列。 */
export const TW_TICKS: Readonly<Record<string, readonly (readonly [bigint, number])[]>> = {
  symbol_stock: [[0n, 1], [10n, 5], [50n, 10], [100n, 50], [500n, 100], [1000n, 500]],
  symbol_etf: [[0n, 1], [50n, 5]],
};

export const sinopac: SourceReader = {
  currency: 'TWD',
  // 💡 台股：手續費 0.1425%（最低 20 元）加證交稅 0.3%，留一倍多的餘裕；多出來的多半是損益裡有明細沒寫的東西。
  // 現股當沖的稅減半，上限也緊一點：先賣後買的當沖券商沒有標，倒推會多出兩倍的價差，靠它認出來。
  closeCostLimit: { normal: { perTenThousand: 100, plus: 100 }, dayTrade: { perTenThousand: 50, plus: 50 } },
  // 賣出是手續費（打折後約 0.03%～0.1425%）加證交稅 0.3%（ETF 0.1%、現股當沖減半、債券類免稅）；買回只有手續費。
  usualCloseCost: (direction, dayTrade) => (direction === 'short' ? { from: 0, to: 15, plus: 20 } : dayTrade ? { from: 2, to: 30, plus: 20 } : { from: 2, to: 45, plus: 20 }),
  // 官方沒寫；融資與融券還不確定，不猜。
  dividendInPnl: (kind) => kind === 'cash',
  sameThing: (listed, detail) => listed === 'short' && detail === 'margin',
  // 💡 台股的編碼習慣：00 開頭是 ETF；6 碼的 03～08 開頭是上市權證，7 開頭是上櫃權證；5 碼數字是可轉債；4 碼數字是一般股票。
  symbolShape: (symbol) => (/^00/.test(symbol) ? 'symbol_etf' : /^(0[3-8]|7\d)[0-9A-Z]{4}$/i.test(symbol) ? 'symbol_warrant' : /^\d{4}$/.test(symbol) ? 'symbol_stock' : /^\d{5}$/.test(symbol) ? 'symbol_bond' : 'symbol_other'),
  onTick(symbol, price) {
    const bands = TW_TICKS[this.symbolShape(symbol)];
    if (!bands || isNegative(price) || isZero(price)) return undefined;
    const [, tick] = bands.findLast(([from]) => !greater({ n: from, s: 0 }, price))!;
    // 換成「分」再看除不除得盡；有比分更小的零頭就不是。
    const cents = toScaled(price, 2);
    if (cents === undefined || !isZero(subtract(price, { n: BigInt(cents), s: 2 }))) return false;
    return tick === 1 ? undefined : cents % tick === 0; // 券商的均價常常只寫到分
  },
  dayAt: (at) => new Date(at / 1000 + TAIPEI).toISOString().slice(0, 10),
  // 💡 傍晚五點起算數；更早有沒有齊還沒驗證。
  finalAt: (day) => (Date.parse(`${day}T17:00:00Z`) - TAIPEI) * 1000,
  positions: (rows) => rows.map((row): PositionRow => {
    const [kind] = condOf(row);
    return { symbol: symbolOf(row), kind, direction: directionOf(row), quantity: sharesOf(row), avgPrice: priceOf(row), lastPrice: optional(row, 'last_price', PRICE_LIMIT), unrealized: optional(row, 'pnl') };
  }),
  // 證券庫存明細的 price 是「付出成本」（整批的總額），已實現明細的 price 才是「成交單價」：https://sinotrade.github.io/zh/tutor/accounting/position/ 、…/profit_loss/（2027-01-01 讀）。
  positionLots: (rows) => rows.map((row): HeldLotRow => ({
    symbol: symbolOf(row), kind: condOf(row)[0], direction: directionOf(row), openDay: dayOf(row.date), ...paidOf(row),
    fee: optional(row, 'fee'), exDividend: optional(row, 'ex_dividends'), orderNo: orderNo(row),
  })),
  realized: (rows) => rows.map((row): RealizedRow => {
    const [kind, direction] = condOf(row);
    // pr_ratio 是比例、pnl_pct 是百分比。
    const ratio = optional(row, 'pr_ratio');
    const percent = optional(row, 'pnl_pct');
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
  priceTrouble: (rows) => {
    const shapes = rows.flatMap((row) => {
      const price = toDecimal(row.price);
      if (price && price.n >= 0n) return [];
      const cost = toDecimal(row.cost);
      const kind = sinopacKind(row.cond);
      return [[...(kind ? [`kind_${kind}`] : []), price ? 'price_negative' : 'price_empty', !cost ? 'cost_empty' : cost.n > 0n ? 'cost_given' : 'cost_not_positive']];
    });
    return shapes.length ? [...new Set(shapes.flat()), shapes.length === rows.length ? 'all_lots' : 'some_lots'] : [];
  },
  stable: (row: FetchRow) => JSON.stringify(Object.entries(row).filter(([key]) => !VOLATILE.has(key)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
};
