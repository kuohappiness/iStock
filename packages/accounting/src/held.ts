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
export interface Paid { average: Decimal; lots: readonly HeldLotRow[]; /** 庫存那一列寫的融資金額。 */ loan?: Decimal | undefined }
const shares = (list: readonly HeldLotRow[]) => list.reduce((n, lot) => n + lot.quantity, 0);
const paidOf = ({ lots }: Paid) => sum(lots.map((lot) => lot.paid));
/** 含手續費的話多了多少：先賣的是收進來的錢，扣掉手續費會變少。0 元的批是配股，沒有可以含的。 */
const feeIn = (lot: HeldLotRow): Decimal => (!lot.fee || isZero(lot.paid) ? ZERO : lot.direction === 'short' ? negate(lot.fee) : lot.fee);
/** 付出成本寫的是自備款的：加上融資金額才是整批的成本。 */
const withLoan = (lot: HeldLotRow): HeldLotRow => (lot.loan ? { ...lot, paid: add(lot.paid, lot.loan) } : lot);
const loaned = <T extends Paid>(h: T, loan: boolean): T => (loan ? { ...h, lots: h.lots.map(withLoan) } : h);
const withoutFee = (lot: HeldLotRow): HeldLotRow => ({ ...lot, paid: subtract(lot.paid, feeIn(lot)) });

/** 這一種部位（現股、融資…）的付出成本怎麼讀。 */
export interface PaidRule {
  /** 付出成本是自備款，沒有含融資金額。 */
  loan: boolean;
  /** 付出成本含手續費：單價要先扣掉。 */
  withFee: boolean;
  /** 付出成本加上幾倍的手續費，才等於均價乘股數。 */
  fees: -1 | 0 | 1;
  /** 均價扣掉了明細寫的除息金額，付出成本沒有。 */
  dividend: boolean;
  /** 怎麼讀都不像成交價：整種不採用。 */
  unsure: boolean;
  /** 含不含手續費是看什麼知道的：和均價差的錢、單價落不落在升降單位上、平倉明細寫過的單價；都看不出來是照官方的例子。 */
  by: 'average' | 'tick' | 'sale' | 'example';
  /** 一共幾份不同的明細、照這種讀法對得上均價的幾份。 */
  seen: number; matched: number;
}
/** 狀態要寫的：用哪一種讀法、看什麼知道的（clues.ts 的代碼），只有種類與份數。 */
export const ruleClues = (rule: PaidRule): [clue: string, count: number][] => [
  ...(rule.loan ? [['rule_loan', 1] as [string, number]] : []),
  [rule.fees === -1 ? 'rule_fee_in_paid' : rule.fees === 1 ? 'rule_fee_in_average' : rule.withFee ? 'rule_fee_in_both' : 'rule_fee_in_none', 1],
  ...(rule.dividend ? [['rule_dividend', 1] as [string, number]] : []),
  [rule.unsure ? 'rule_unsure' : `rule_by_${rule.by}`, 1], ['rule_seen', rule.seen], ['rule_matched', rule.matched],
];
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

const lotOf = (lot: HeldLotRow) => [lot.symbol, lot.openDay, lot.quantity, canonical(lot.paid), lot.fee && canonical(lot.fee), lot.loan && canonical(lot.loan)].join('|');
/** 一樣的只留一個：抱了幾天不影響判斷。 */
const distinct = <T>(list: readonly T[], keyOf: (item: T) => string): T[] => [...new Map(list.map((item) => [keyOf(item), item])).values()];

/**
 * 官方的例子不含手續費，同一個詞在已實現的明細卻含，均價含不含也沒寫：同一種部位只用一種讀法，看哪一種說得通的最多，一樣多的照官方的例子，不一批一批挑對得上的。
 * 成本和均價一起含、或一起不含，加起來都對得上，要看單價像不像成交價：大多數整張的落在升降單位上（onTick，看不出來的是 undefined）；分不出來，才看平倉明細寫過的（knownOf）。
 * 一點證據都沒有時照官方的例子，不會列出來：多了手續費的那一點點。
 * 融資的付出成本可能只寫自備款（官方沒寫）：加上融資金額說得通的檔數比較多，就整種都加。差的是好幾成，不會剛好對上，所以一檔就算數。
 */
export function paidRule(all: readonly Paid[], knownOf: (lot: HeldLotRow) => readonly Decimal[], onTick: (lot: HeldLotRow, price: Decimal) => boolean | undefined): PaidRule {
  const rows = distinct(all, (h) => [canonical(h.average), ...h.lots.map(lotOf)].join(' '));
  const symbols = (list: readonly Paid[]) => new Set(list.map((h) => h.lots[0]!.symbol)).size;
  const lent = rows.every((h) => h.lots.some((lot) => lot.loan && !isZero(lot.loan)));
  const pick = (loan: boolean) => {
    const list = rows.map((h) => loaned(h, loan));
    const count = (reading: Reading) => list.filter((h) => fits(h, reading)).length;
    let best = READINGS.reduce((a, b) => (count(b) > count(a) ? b : a));
    // 只有一檔說要加減手續費的，可能是那一檔自己怪：不拿它改掉整種的讀法。
    const plain: Reading = { ...best, fees: 0 };
    // 融資只有一檔、剛好差融資金額與手續費、不算手續費就一份都對不上的，不是哪一檔怪：照它讀。
    const only = loan && lent && symbols(list) === 1 && count(plain) === 0;
    if (!only && symbols(list.filter((h) => fits(h, best) && !fits(h, plain))) < 2) best = plain;
    return { loan, list, best, count: symbols(list.filter((h) => fits(h, best))) };
  };
  const [written, added] = [pick(false), pick(true)];
  const { loan, list, best } = added.count > written.count ? added : written;
  const counted = { loan, seen: list.length, matched: list.filter((h) => fits(h, best)).length };
  if (best.fees) return { ...best, ...counted, withFee: best.fees === -1, unsure: false, by: 'average' };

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
  return { ...best, ...counted, withFee, unsure, by: most ? 'tick' : sold ? 'sale' : 'example' };
}

/** 整批的成本：加上融資金額（沒含的話）、扣掉手續費（含的話）；扣不了的是 undefined。 */
export function netPaid(written: HeldLotRow, rule: PaidRule): Decimal | undefined {
  const lot = rule.loan ? withLoan(written) : written;
  if (!rule.withFee || isZero(lot.paid)) return lot.paid;
  const { paid } = withoutFee(lot);
  return lot.fee && !isNegative(paid) && !isZero(paid) ? paid : undefined;
}

/** 付出成本和均價乘股數差在哪裡：代碼照先後，第一個說得通的就是它。 */
function paidClues(h: Paid, rule: PaidRule): string[] {
  const plain = loaned(h, rule.loan);
  const tries = (to: Paid, readings: readonly Reading[]) => readings.some((reading) => fits(to, reading));
  if (tries(plain, READINGS.filter((reading) => !reading.dividend))) return ['paid_fits_fee'];
  if (tries(plain, READINGS)) return ['paid_fits_dividend'];
  const other = loaned(h, !rule.loan);
  if (tries(other, READINGS)) return [rule.loan ? 'paid_fits_written' : 'paid_fits_loan', ...(tries(other, READINGS.filter((reading) => !reading.fees)) ? [] : ['paid_fits_fee'])];
  if (fits(h, rule, sum(h.lots.map((lot) => times(lot.paid, lot.quantity))))) return ['paid_fits_unit_price'];
  const whole = times(h.average, shares(h.lots));
  /** 和 whole 差不到 1%。 */
  const near = (total: Decimal) => greater({ n: whole.n, s: whole.s + 2 }, size(subtract(total, whole)));
  const paid = paidOf(plain);
  const tenths = isZero(whole) ? 10 : Number(divideRounded(paid.n * 10n ** BigInt(whole.s + 1), whole.n * 10n ** BigInt(paid.s)));
  return [
    'paid_fits_none',
    ...(h.lots[0]!.kind === 'margin' ? [
      ...(h.lots.every((lot) => !lot.loan || isZero(lot.loan)) ? ['paid_loan_empty'] : near(paidOf(loaned(h, true))) ? ['paid_loan_near'] : []),
      ...(h.loan && !isZero(h.loan) && near(add(paidOf(h), h.loan)) ? ['paid_list_loan_near'] : []),
    ] : []),
    ...(tenths < 10 ? [`paid_tenths_${tenths}`] : []),
  ];
}

/** 各批的付出成本加起來和均價對不上（欄位讀錯、券商換了算法，或這一種部位寫的是別的）：回應該多少、實際多少與差在哪裡的幾個代碼（clues.ts）。 */
export function paidTrouble(h: Paid, rule: PaidRule): { expected: Decimal; actual: Decimal; clues: string[] } | undefined {
  const missing = h.lots.some((lot) => !netPaid(lot, rule));
  const read = loaned(h, rule.loan);
  if (!missing && !rule.unsure && fits(read, rule)) return undefined;
  const actual = paidOf(read);
  const expected = subtract(times(h.average, shares(h.lots)), between(h, rule));
  const clues = missing ? ['paid_fee_missing'] : rule.unsure ? ['paid_off_tick'] : paidClues(h, rule);
  return { expected, actual, clues: [`kind_${h.lots[0]!.kind}`, greater(actual, expected) ? 'paid_more' : 'paid_less', ...clues] };
}
