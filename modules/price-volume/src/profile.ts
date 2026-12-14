// 分價的計算（純計算，Node 的測試載得了）：今天每個價位成交了多少。
// 💡 資料（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的「分價」）：之後由伺服器用今天的逐筆成交累加；
// 現在先用 1 分 K 估：每一分鐘的量全部算在那一分鐘的收盤價上，畫面標出是估的。
import type { Bar } from '@istock/sdk';

export interface PriceRow { price: number; volume: number }

/** 每一分鐘（用分 K 的開始時間分）最新的那一根：同一分鐘推來好幾次的，後來的蓋掉前面的。 */
export function addMinute(minutes: Map<number, Bar>, bar: Bar): void {
  if (bar.interval !== '1m') return;
  minutes.set(bar.start, bar);
}

/** 照價位加總，由高到低排；量是 0 的價位不列。 */
export function profile(minutes: Iterable<Bar>): PriceRow[] {
  const byPrice = new Map<number, number>();
  for (const b of minutes) if (b.volume > 0) byPrice.set(b.close, (byPrice.get(b.close) ?? 0) + b.volume);
  return [...byPrice].map(([price, volume]) => ({ price, volume })).sort((a, b) => b.price - a.price);
}

/** 現在的成交價落在哪一列（沒有剛好那個價位時，取最接近的；沒有列時回 -1）。 */
export function nearestRow(rows: readonly PriceRow[], price: number | undefined): number {
  if (price === undefined || rows.length === 0) return -1;
  let best = 0;
  for (let i = 1; i < rows.length; i++) if (Math.abs(rows[i]!.price - price) < Math.abs(rows[best]!.price - price)) best = i;
  return best;
}

/**
 * 拿到的今天的分 K（fetched）和手上推播先到的（held）合起來（審查 1、2）：
 * - 手上的交易日比拿到的新（換日時拿到的還是前一天）：拿到的不要，留手上的。
 * - 不然以拿到的為準（重連後重拿時，斷線那一分鐘手上的是半根，伺服器的才完整），
 *   手上只留同一個交易日、比拿到的最後一根還晚的那幾分鐘。
 */
export function mergeMinutes(held: Iterable<Bar>, fetched: readonly Bar[]): { minutes: Map<number, Bar>; day: string | undefined } {
  const mine = [...held];
  const latest = fetched.at(-1)?.tradingDay;
  const heldDay = mine.reduce<string | undefined>((d, b) => (d === undefined || b.tradingDay > d ? b.tradingDay : d), undefined);
  const minutes = new Map<number, Bar>();
  if (latest === undefined || (heldDay !== undefined && heldDay > latest)) {
    for (const b of mine) if (b.tradingDay === heldDay) addMinute(minutes, b);
    return { minutes, day: heldDay };
  }
  let last = -Infinity;
  for (const b of fetched) if (b.tradingDay === latest) { addMinute(minutes, b); if (b.interval === '1m') last = Math.max(last, b.start); }
  for (const b of mine) if (b.tradingDay === latest && b.start > last) addMinute(minutes, b);
  return { minutes, day: latest };
}
