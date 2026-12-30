// 對不上的是哪一種情況：只給形狀（種類、是不是當沖、怎麼算就合理、代號像哪一種），每一種各數幾件。
// 狀態會印給人看、再轉給 AI 判斷原因，所以這裡不回代號、日期、金額、股數，每一種形狀分開數、不組合起來。
// 只有 1 件時，列出來的都是同一件：看不出是哪一筆，但還是個人資料，不能貼到公開的地方。
// 代碼的意思寫在伺服器的 collect-report.ts；這裡的判斷只拿來猜原因，不影響整理層算出來的數字。
import { add, greater, isNegative, isZero, negate, subtract, sum, times, ZERO } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import type { Direction, Kind, LotRow, RealizedRow, UsualCost } from './reader.ts';

/** 哪一種對不上（check_item 的 what 與 reason；找不到市場的是 venue、unknown）有哪個形狀的幾件。 */
export interface Clue { what: string; reason: string; clue: string; count: number }
interface Item { symbol: string; kind: Kind; direction: Direction; quantity: number }

const total = (parts: readonly (Decimal | undefined)[]): Decimal => parts.reduce<Decimal>((all, part) => (part ? add(all, part) : all), ZERO);
const share = (amount: Decimal, perTenThousand: number, plus = 0): Decimal => add({ n: amount.n * BigInt(perTenThousand), s: amount.s + 4 }, { n: BigInt(plus), s: 0 });
const sizeOf = (a: Decimal): Decimal => (isNegative(a) ? negate(a) : a);

/** 倒推的平倉稅費不合理的那一筆。usual 是平常的稅費從成交金額的萬分之幾到萬分之幾；dividendInPnl 是倒推時已經加過除權息。 */
export function costClues(c: RealizedRow, lots: readonly LotRow[], value: Decimal | undefined, usual: UsualCost, dividendInPnl: boolean): string[] {
  const out = [`kind_${c.kind}`];
  const sameDay = lots.filter((lot) => lot.openDay === c.closeDay).length;
  if (sameDay) out.push(sameDay === lots.length ? 'day_trade' : 'part_day_trade');
  if (lots.some((lot) => isZero(lot.price))) out.push('free_lot');
  const dividend = total(lots.map((lot) => lot.exDividend));
  const interest = total(lots.map((lot) => lot.interest));
  if (!isZero(dividend)) out.push(isNegative(dividend) ? 'dividend_negative' : 'dividend');
  if (!isZero(interest)) out.push('interest');
  if (value === undefined) return out;
  const closed = times(c.price, c.quantity);
  const size = sizeOf(value);
  out.push(!greater(size, { n: 5n, s: 0 }) ? 'size_tiny' : !greater(size, share(closed, 50)) ? 'size_fee' : !greater(size, share(closed, 500)) ? 'size_some' : 'size_big');
  // 換一種算法，稅費就落在平常的範圍：可能就是券商真正的算法。符合好幾種的，每一種都數。
  const fits = (v: Decimal) => !greater(share(closed, usual.from), v) && !greater(v, share(closed, usual.to, usual.plus));
  const gross = times(subtract(closed, sum(lots.map((lot) => times(lot.price, lot.quantity)))), c.direction === 'long' ? 1 : -1);
  const known = total(lots.flatMap((lot) => [lot.fee, lot.tax, lot.interest, lot.borrowFee]));
  const sign = c.direction === 'long' ? 1 : -1;
  const gap = lots.every((lot) => lot.cost) ? times(subtract(sum(lots.map((lot) => times(lot.price, lot.quantity))), total(lots.map((lot) => lot.cost))), sign) : undefined;
  // 成本和價格乘股數只差在費用的，不是另一種算法。
  const cost = gap && greater(sizeOf(gap), sizeOf(known)) ? gap : undefined;
  const ways: [string, Decimal | undefined][] = [
    ['fits_as_is', value],
    ['fits_dividend_added', dividendInPnl || isZero(dividend) ? undefined : add(value, dividend)],
    ['fits_dividend_removed', isZero(dividend) ? undefined : subtract(value, dividend)],
    ['fits_without_interest', isZero(interest) ? undefined : add(value, interest)],
    // 融券的利息可能是收入：明細當成費用扣掉的話，差兩倍。
    ['fits_interest_income', isZero(interest) || c.direction === 'long' ? undefined : add(value, times(interest, 2))],
    ['fits_reversed', c.kind === 'cash' && sameDay === lots.length ? subtract(value, times(gross, 2)) : undefined],
    ['fits_without_fees', isZero(known) ? undefined : add(value, known)],
    ['fits_lot_cost', cost && add(value, cost)],
    ['fits_lot_cost_without_fees', cost && !isZero(known) ? add(add(value, cost), known) : undefined],
  ];
  const found = ways.filter(([, v]) => v !== undefined && fits(v)).map(([name]) => name);
  return [...out, ...(found.length ? found : ['fits_none'])];
}

/** 明細和上一層不是同一種東西的那一筆。list 是同一次清單的每一筆；asked 是一共查過幾次明細；listed 是當成清單寫的那一種算，說不說得通。 */
export function strangerClues(parent: Item, lots: readonly LotRow[], list: readonly Item[], asked: number, listed: string | undefined): string[] {
  const same = (a: Item, b: Item) => a.symbol === b.symbol && a.kind === b.kind && a.direction === b.direction;
  const kept = lots.filter((lot) => lot.quantity > 0);
  const others = kept.filter((lot) => !same(lot, parent));
  const quantity = kept.reduce((n, lot) => n + lot.quantity, 0);
  const [first] = others;
  const whole = others.length === kept.length && kept.every((lot) => same(lot, first!));
  return [
    ...(others.some((lot) => lot.symbol !== parent.symbol) ? ['other_symbol'] : [...new Set(others.map((lot) => `as_${parent.kind}_${lot.kind}`))]),
    others.length === kept.length ? 'all_lots' : 'some_lots',
    quantity === parent.quantity ? 'quantity_same' : 'quantity_differs',
    // 掛錯的樣子：整份明細剛好是同一次清單裡的另一筆。
    ...(whole && list.some((row) => row.quantity === quantity && same(row, first!)) ? ['fits_other_row'] : []),
    ...(listed ? [listed] : []),
    asked > 1 ? 'asked_again' : 'asked_once',
  ];
}
