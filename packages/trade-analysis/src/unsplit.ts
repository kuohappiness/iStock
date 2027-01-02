// 拆不出稅與手續費的平倉各是哪一種：只數筆數與比例，用來看是折扣填得不對，還是費率、稅率有沒想到的。
import type { Basis } from './fees.ts';

/** 一筆拆不出來的。 */
export interface Unsplit {
  /** 那天用的折扣：券商給的打過折了沒。none 是沒填，或在生效日以前。 */
  basis: Basis | 'none';
  year: string;
  /** 扣掉稅以後剩的是公定手續費的幾倍；帳務倒推不出稅費、或不知道是哪一種商品的是 null。 */
  share: number | null;
  /** 照費率算，公定的手續費不到最低的 20 元。 */
  small: boolean;
  /** 有當天買的。 */
  dayTrade: 'cash' | 'margin' | null;
}
export interface UnsplitGroup {
  basis: Unsplit['basis'];
  count: number;
  from: string;
  to: string;
  /** 不是小額的，剩下的大約是公定手續費的百分之幾（最近的 5%），各幾筆；比稅還少的是 -5，三倍以上的是 300。 */
  percents: [percent: number, count: number][];
  /** 不是小額、算不出剩多少的。 */
  unknown: number;
  small: number;
  cashDayTrade: number;
  marginDayTrade: number;
}

/** 用最近的，不往下切：券商的手續費去掉了尾數，往下切時六折的會寫成不到六折。 */
const percentOf = (share: number): number => Math.max(-5, Math.min(300, Math.round(share * 20) * 5)) + 0;

/** 照那天用的折扣分開數，多的在前。 */
export function groupUnsplit(items: readonly Unsplit[]): UnsplitGroup[] {
  return [...Map.groupBy(items, (i) => i.basis)].map(([basis, list]): UnsplitGroup => {
    const years = list.map((i) => i.year).sort();
    const percents = Map.groupBy(list.flatMap((i) => (i.small || i.share === null ? [] : [percentOf(i.share)])), (n) => n);
    const count = (of: (i: Unsplit) => boolean): number => list.filter(of).length;
    return {
      basis, count: list.length, from: years[0]!, to: years.at(-1)!, percents: [...percents].map(([n, all]): [number, number] => [n, all.length]).sort((a, b) => a[0] - b[0]), unknown: count((i) => !i.small && i.share === null),
      small: count((i) => i.small), cashDayTrade: count((i) => i.dayTrade === 'cash'), marginDayTrade: count((i) => i.dayTrade === 'margin'),
    };
  }).sort((a, b) => b.count - a.count);
}
