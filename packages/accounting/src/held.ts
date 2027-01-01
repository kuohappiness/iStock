// 還沒平倉的一批，券商給的是整批的付出成本，不是一股的價格：這裡換成單價，也核對成本加起來對不對得上庫存的均價；對不上的不寫出價格。
import { add, canonical, divideRounded, greater, isNegative, isZero, negate, subtract, sum, times, trim, ZERO } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import type { HeldLotRow } from './reader.ts';

const size = (a: Decimal): Decimal => (isNegative(a) ? negate(a) : a);
/** 成交價最多幾位小數（分好幾個價位成交的，券商會平均）。 */
const MOST = 8;

/** 這個單價乘上股數，和付出成本差多少；差到最後一位的 1（多半是 1 元）以上就不是它：回 undefined。 */
function off(price: Decimal, { paid, quantity }: Pick<HeldLotRow, 'paid' | 'quantity'>): Decimal | undefined {
  const gap = size(subtract(times(price, quantity), paid));
  return greater({ n: 1n, s: trim(paid).s }, gap) ? gap : undefined;
}
/** 位數最少、又說得通的單價。 */
function simplest(lot: Pick<HeldLotRow, 'paid' | 'quantity'>): Decimal {
  for (let s = 0; ; s++) {
    const price = trim({ n: divideRounded(lot.paid.n * 10n ** BigInt(s), BigInt(lot.quantity) * 10n ** BigInt(lot.paid.s)), s });
    if (s === MOST || off(price, lot)) return price;
  }
}

/** average 是那一檔只有這一批時的均價，不含手續費的才給。 */
export interface Lot { paid: Decimal; quantity: number; average?: Decimal | undefined }
/** 均價寫到分：和單價最多差 1 分。 */
const CENT: Decimal = { n: 1n, s: 2 };
/** 均價剛好是付出成本除以股數的，沒有多說什麼，不算另一個證據；比分還細的也是除出來的。 */
const own = ({ average, paid, quantity }: Lot): Decimal | undefined =>
  average && trim(average).s <= 2 && !isZero(subtract(average, { n: divideRounded(paid.n * 100n, BigInt(quantity) * 10n ** BigInt(paid.s)), s: 2 })) ? average : undefined;
/**
 * 同一檔、同一種、同一天建立的每一批的單價。付出成本四捨五入到元，賣掉一部分之後會除不準，同一批每天算出來的就不一樣：
 * 依序拿平倉明細寫的成交單價（known）、自己的均價、股數比較多的那天算出來的去對，乘回去差不到 1 元的才算；都不合才自己除。
 */
export function unitPrices(lots: readonly Lot[], known: readonly Decimal[]): Decimal[] {
  const earlier: Decimal[] = [];
  const out = new Map<string, Decimal>();
  const keyOf = (lot: Lot) => [lot.quantity, canonical(lot.paid), lot.average && canonical(lot.average)].join('|');
  for (const lot of [...lots].sort((a, b) => b.quantity - a.quantity)) {
    const average = own(lot);
    /** 有均價的挑最接近均價的，沒有的挑乘回去最接近的。 */
    const nearest = (prices: readonly Decimal[]) => prices
      .map((price) => ({ price, total: off(price, lot), gap: average && size(subtract(price, average)) }))
      .filter(({ total, gap }) => total && !(gap && greater(gap, CENT)))
      .reduce<{ price: Decimal; far: Decimal } | undefined>((best, { price, total, gap }) => (best && !greater(best.far, gap ?? total!) ? best : { price, far: gap ?? total! }), undefined)?.price;
    const price = out.get(keyOf(lot)) ?? nearest(known) ?? (average && nearest([average])) ?? nearest(earlier) ?? simplest(lot);
    earlier.push(price);
    out.set(keyOf(lot), price);
  }
  return lots.map((lot) => out.get(keyOf(lot))!);
}

/** 一檔庫存，明細也查到了。 */
export interface Paid { average: Decimal; lots: readonly HeldLotRow[] }
const shares = (list: readonly HeldLotRow[]) => list.reduce((n, lot) => n + lot.quantity, 0);
const paidOf = ({ lots }: Paid) => sum(lots.map((lot) => lot.paid));
/** 含手續費的話多了多少：先賣的是收進來的錢，扣掉手續費會變少。0 元的批是配股，沒有可以含的。 */
const feeIn = (lot: HeldLotRow): Decimal => (!lot.fee || isZero(lot.paid) ? ZERO : lot.direction === 'short' ? negate(lot.fee) : lot.fee);
const withoutFee = (lot: HeldLotRow): HeldLotRow => ({ ...lot, paid: subtract(lot.paid, feeIn(lot)) });

/** 這一種部位（現股、融資…）的付出成本怎麼讀。 */
export interface PaidRule {
  /** 付出成本含手續費：單價要先扣掉。 */
  withFee: boolean;
  /** 付出成本加上幾倍的手續費，才等於均價乘股數。 */
  fees: -1 | 0 | 1;
  /** 均價扣掉了明細寫的除息金額，付出成本沒有。 */
  dividend: boolean;
  /** 怎麼讀都不像成交價：整種不採用。 */
  unsure: boolean;
}
type Reading = Pick<PaidRule, 'fees' | 'dividend'>;
/** 照這種讀法，付出成本要加多少才等於均價乘股數。 */
const between = ({ lots }: Paid, { fees, dividend }: Reading): Decimal =>
  subtract(times(sum(lots.map(feeIn)), fees), dividend ? sum(lots.map((lot) => lot.exDividend ?? ZERO)) : ZERO);
/** 對不對得上均價。均價常常只寫到分（四捨五入或捨去），每一批的成本常常只寫到元；配股有沒有攤進均價官方沒寫，兩種都算對。 */
function fits(h: Paid, reading: Reading, total = paidOf(h)): boolean {
  const s = Math.max(2, h.average.s);
  return [shares(h.lots), shares(h.lots.filter((lot) => !isZero(lot.paid)))].some((count) => {
    if (!count) return false;
    const gap = subtract(add(total, between(h, reading)), times(h.average, count));
    const most = add({ n: BigInt(count) * (isNegative(gap) ? 5n : 10n), s: s + 1 }, { n: BigInt(h.lots.length), s: 0 });
    return !greater(size(gap), most);
  });
}
/** 先寫的先選：照官方的例子，手續費另外寫、沒有除息。 */
const READINGS: readonly Reading[] = [false, true].flatMap((dividend) => ([0, -1, 1] as const).map((fees) => ({ fees, dividend })));

const lotOf = (lot: HeldLotRow) => [lot.symbol, lot.openDay, lot.quantity, canonical(lot.paid), lot.fee && canonical(lot.fee)].join('|');
/** 一樣的只留一個：抱了幾天不影響判斷。 */
const distinct = <T>(list: readonly T[], keyOf: (item: T) => string): T[] => [...new Map(list.map((item) => [keyOf(item), item])).values()];

/**
 * 官方的例子不含手續費，同一個詞在已實現的明細卻含，均價含不含也沒寫：同一種部位只用一種讀法，看哪一種說得通的最多，一樣多的照官方的例子，不一批一批挑對得上的。
 * 成本和均價一起含、或一起不含，加起來都對得上，要看單價像不像成交價：大多數整張的落在升降單位上（onTick，看不出來的是 undefined）；分不出來，才看平倉明細寫過的（knownOf）。
 * 一點證據都沒有時照官方的例子，不會列出來：多了手續費的那一點點。
 */
export function paidRule(all: readonly Paid[], knownOf: (lot: HeldLotRow) => readonly Decimal[], onTick: (lot: HeldLotRow, price: Decimal) => boolean | undefined): PaidRule {
  const list = distinct(all, (h) => [canonical(h.average), ...h.lots.map(lotOf)].join(' '));
  const count = (reading: Reading) => list.filter((h) => fits(h, reading)).length;
  let best = READINGS.reduce((a, b) => (count(b) > count(a) ? b : a));
  // 只有一檔說要加減手續費的，可能是那一檔自己怪：不拿它改掉整種的讀法。
  const plain: Reading = { ...best, fees: 0 };
  if (new Set(list.filter((h) => fits(h, best) && !fits(h, plain)).map((h) => h.lots[0]!.symbol)).size < 2) best = plain;
  if (best.fees) return { ...best, withFee: best.fees === -1, unsure: false };

  const lots = distinct(list.flatMap((h) => h.lots), lotOf).filter((lot) => !isZero(feeIn(lot)));
  /** 每一批投一票：只有扣掉手續費才像的是 1，只有不扣才像的是 -1，兩種都像、都不像的是 0。 */
  const votes = (test: (lot: HeldLotRow) => boolean, from: readonly HeldLotRow[]) => from.reduce((n, lot) => n + Number(test(withoutFee(lot))) - Number(test(lot)), 0);
  // 零股四捨五入到元，怎麼算都像，不看。分好幾個價位成交的偶爾會剛好落上去，所以要一半以上。
  const tick = (lot: HeldLotRow) => onTick(lot, simplest(lot));
  const seen = lots.filter((lot) => lot.quantity >= 1000 && tick(lot) !== undefined && tick(withoutFee(lot)) !== undefined);
  const ticks = votes((lot) => tick(lot) === true, seen);
  const most = Math.abs(ticks) * 2 > seen.length;
  // 同一天平倉的單價不只一種時，分不出是哪一批的。
  const sold = votes((lot) => off(knownOf(lot)[0]!, lot) !== undefined, lots.filter((lot) => distinct(knownOf(lot), canonical).length === 1));
  const withFee = (most ? ticks : sold) > 0;
  // 先賣的，收進來的錢可能還扣了稅與借券費，官方沒寫：整張的大多不像成交價，就不採用。
  const unsure = list.some((h) => h.lots[0]!.direction === 'short') && seen.length > 0 && !most && !sold;
  return { ...best, withFee, unsure };
}

/** 扣掉手續費（含的話）之後的付出成本；扣不了的是 undefined。 */
export function netPaid(lot: HeldLotRow, rule: PaidRule): Decimal | undefined {
  if (!rule.withFee || isZero(lot.paid)) return lot.paid;
  const { paid } = withoutFee(lot);
  return lot.fee && !isNegative(paid) && !isZero(paid) ? paid : undefined;
}

/** 各批的付出成本加起來和均價對不上（欄位讀錯、券商換了算法，或這一種部位寫的是別的，例如自備款）：回應該多少、實際多少與差在哪裡的幾個代碼（clues.ts）。 */
export function paidTrouble(h: Paid, rule: PaidRule): { expected: Decimal; actual: Decimal; clues: string[] } | undefined {
  const missing = h.lots.some((lot) => !netPaid(lot, rule));
  if (!missing && !rule.unsure && fits(h, rule)) return undefined;
  const actual = paidOf(h);
  const expected = subtract(times(h.average, shares(h.lots)), between(h, rule));
  const clue = missing ? 'paid_fee_missing' : rule.unsure ? 'paid_off_tick'
    : READINGS.some((reading) => !reading.dividend && fits(h, reading)) ? 'paid_fits_fee' : READINGS.some((reading) => fits(h, reading)) ? 'paid_fits_dividend'
      : fits(h, rule, sum(h.lots.map((lot) => times(lot.paid, lot.quantity)))) ? 'paid_fits_unit_price' : 'paid_fits_none';
  return { expected, actual, clues: [`kind_${h.lots[0]!.kind}`, greater(actual, expected) ? 'paid_more' : 'paid_less', clue] };
}
