// 手機 K 線上「觸發過的提醒」的小鈴鐺（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的 K 線圖）：
// 最近 7 天的紀錄裡，這一檔「觸發」的那幾則，照觸發那一筆成交的時間找到它落在哪一根 K 棒，一根最多一個鈴鐺。
// 純函式（不碰畫面），畫在哪裡由 tags.ts 決定。
import type { AlertEvent, Bar, InstrumentId } from '@istock/sdk';

/** 有觸發過提醒的 K 棒（在 bars 裡的位置，由小到大、不重複）。bars 照時間排好；比第一根還早的不算，最後一根之後的算最後一根。 */
export function bellBars(events: readonly AlertEvent[], instrument: InstrumentId, bars: readonly Pick<Bar, 'start'>[]): number[] {
  const out = new Set<number>();
  if (!bars.length) return [];
  for (const e of events) {
    if (e.kind !== 'trigger' || e.instrument !== instrument) continue;
    const ts = e.tradeTs ?? e.recvTs;
    if (ts < bars[0]!.start) continue;
    // 最後一根 start ≤ ts 的
    let lo = 0, hi = bars.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid]!.start <= ts) lo = mid;
      else hi = mid - 1;
    }
    out.add(lo);
  }
  return [...out].sort((a, b) => a - b);
}
