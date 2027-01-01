// 對不上的是哪一種情況：只給形狀（種類、是不是當沖、怎麼算就合理、代號像哪一種），每一種各數幾件。
// 狀態會印給人看、再轉給 AI 判斷原因，所以這裡不回代號、日期、金額、股數，每一種形狀分開數、不組合起來。
// 只有 1 件時，列出來的都是同一件：看不出是哪一筆，但還是個人資料，不能貼到公開的地方。
// 代碼的意思寫在伺服器的 collect-report.ts；這裡的判斷只拿來猜原因，不影響整理層算出來的數字。
import { add, greater, isNegative, isZero, negate, subtract, sum, times, ZERO } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import type { Direction, Kind, LotRow, RealizedRow, UsualCost } from './reader.ts';

/** 哪一種對不上（check_item 的 what 與 reason；找不到市場的是 venue、unknown）有哪個形狀的幾件。paid_rule 不是對不上：每一種部位（reason）的付出成本怎麼讀（held.ts）。 */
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

/** 明細和上一層不是同一種東西的那一筆。list 是同一次清單的每一筆；asked 是一共查過幾次明細；reads 是照清單或照明細的種類算，說不說得通。 */
export function strangerClues(parent: Item, lots: readonly LotRow[], list: readonly Item[], asked: number, reads: readonly string[]): string[] {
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
    ...reads,
    asked > 1 ? 'asked_again' : 'asked_once',
  ];
}

/** 相差在萬分之幾以內（相等的呼叫前先分開）：多半不是另一筆成交，是兩邊的寫法（小數位數）不一樣。ETF 差一檔也可能在裡面，要和落不落在升降單位上一起看。 */
const NEAR = 5;
const apart = (a: Decimal, b: Decimal): Decimal => sizeOf(subtract(a, b));
export const isNear = (a: Decimal, b: Decimal): boolean => greater(share(a, NEAR), apart(a, b));

/** 前後兩次庫存之間，一批（同一檔、同一種、同一天、同一個價格）的變化。 */
export interface Moved {
  lot: LotRow;
  /** 不見了、又沒有平倉的股數。 */
  lost: number;
  /** 前一次庫存、後一次庫存各有幾股，這中間平掉幾股。 */
  before: number; held: number; closed: number;
  /** 前一次庫存那天就平掉幾股。 */
  closedThatDay: number;
}
export interface MovedAround {
  /** 還看得到不見的那幾批的庫存是哪一天。 */
  after: string;
  /** 這段時間同一檔有沒有平倉、明細齊不齊。 */
  sale: 'none' | 'known' | 'unclear';
  /** 前後兩次庫存，同一檔都有查到明細（別種的也算）：有缺的分不出是新冒出來的還是本來就在。 */
  sure: boolean;
  /** 價格落不落在升降單位上（均價多半不會）；看不出來的是 undefined。 */
  onTick: (price: Decimal) => boolean | undefined;
}

/**
 * 買進的批不見了、又沒有平倉（lot_changed）：可能變成了哪一批。all 是同一檔在同一段時間裡的每一批，不見的一起看：一批新冒出來的只當一次答案。
 * 前一次庫存那天平掉的股數和不見的一樣，是同一批算了兩次（庫存還沒更新）。
 * 變成 0 元的（配股）不在 all 裡，會是 moved_none。回每一批不見的各有哪幾種情況。
 */
export function movedClues(all: readonly Moved[], { after, sale, sure, onTick }: MovedAround): Map<LotRow, string[]> {
  const out = new Map<LotRow, string[]>();
  const kindOf = (m: Moved) => `${m.lot.kind}|${m.lot.direction}`;
  const tick = (side: string, price: Decimal) => { const on = onTick(price); return on === undefined ? [] : [`${side}_${on ? 'on' : 'off'}_tick`]; };
  const put = (m: Moved, where: string, more: readonly string[] = []) => { out.set(m.lot, [where, ...tick('old', m.lot.price), ...more, m.closedThatDay === m.lost ? 'sale_that_day' : `sale_${sale}`]); };
  const left = () => all.filter((m) => m.lost > 0 && !out.has(m.lot));
  if (!sure) { for (const m of left()) put(m, 'moved_unsure'); return out; }

  const arrived = (m: Moved) => (m.before ? 0 : m.held + m.closed);
  /** 前一次就有的，剩的加平掉的卻變多了：平倉的明細配到它，庫存少掉的是別批。 */
  const over = (m: Moved) => (m.before ? Math.max(0, m.held + m.closed - m.before) : 0);
  const used = new Set<Moved>();
  const total = (list: readonly Moved[], of: (m: Moved) => number) => list.reduce((n, m) => n + of(m), 0);
  const settle = (where: string, lost: readonly Moved[], found: readonly Moved[], amount: (m: Moved) => number) => {
    const [first, ...rest] = found.filter((m) => amount(m) > 0 && !used.has(m));
    if (!first) return;
    found = [first, ...rest];
    // 股數兩邊整組比：同一天的好幾批可能合成一批。
    const quantity = total(lost, (m) => m.lost) === total(found, amount) ? 'quantity_same' : 'quantity_differs';
    for (const m of lost) {
      const far = (to: Moved) => apart(to.lot.price, m.lot.price);
      const to = rest.reduce((a, b) => (greater(far(a), far(b)) ? b : a), first); // 價格最接近的那一批
      put(m, where === 'moved_price' ? (isNear(to.lot.price, m.lot.price) ? 'moved_price_near' : 'moved_price_far') : where, [
        ...tick('new', to.lot.price),
        ...(where === 'moved_price' || where === 'moved_kind' ? [] : [kindOf(to) === kindOf(m) ? 'same_kind' : 'other_kind']),
        ...(where === 'moved_matched' ? [] : [to.closed ? (to.held ? 'moved_both' : 'moved_closed') : 'moved_held']),
        quantity,
      ]);
    }
    for (const m of found) used.add(m);
  };
  /** 股數剛好一樣的，一件配一批。 */
  const pairs = (where: string, amount: (m: Moved) => number, fits: (to: Moved, m: Moved) => boolean = () => true) => {
    for (const m of left()) settle(where, [m], all.filter((to) => amount(to) === m.lost && !used.has(to) && fits(to, m)).slice(0, 1), amount);
  };
  // 越像的越先配；配掉的不再拿去當別件的答案。
  for (const [where, key] of [['moved_price', (m: Moved) => `${kindOf(m)}|${m.lot.openDay}`], ['moved_kind', (m: Moved) => m.lot.openDay]] as const) {
    for (const [group, lost] of Map.groupBy(left(), key)) settle(where, lost, all.filter((m) => key(m) === group), arrived);
  }
  const older = (m: Moved) => (m.lot.openDay <= after ? arrived(m) : 0);
  pairs('moved_day', older, (to, m) => kindOf(to) === kindOf(m) && isZero(apart(to.lot.price, m.lot.price)));
  // 平倉配錯批：配到前一次就有的，或之後才買、又平掉又留著的（後面這種也可能只是平常的當沖，股數對得上才算）。
  const today = (m: Moved) => (!m.before && m.lot.openDay > after && m.held > 0 ? m.closed : 0);
  const wrong = (m: Moved) => over(m) + today(m);
  pairs('moved_matched', wrong);
  const lost = total(left(), (m) => m.lost);
  if (lost === total(all.filter((m) => !used.has(m)), wrong)) settle('moved_matched', left(), all, wrong);
  settle('moved_matched', left(), all, over);
  pairs('moved_day', older);
  settle('moved_day', left(), all, older);
  // 之後才買的本來就會多出來：股數剛好一樣才當成可能是它。
  pairs('moved_later', (m) => (today(m) ? 0 : arrived(m)));
  for (const m of left()) put(m, 'moved_none');
  return out;
}
