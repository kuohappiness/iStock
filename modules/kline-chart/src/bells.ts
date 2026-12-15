// 手機 K 線上「觸發過的提醒」的小鈴鐺（docs/plans/ui-design.md〈手機版（談定的樣子）〉個股頁的 K 線圖）：
// 這一檔「今天（伺服器現在的交易日）觸發」的那幾則，照觸發那一筆成交的時間找到它落在哪一根 K 棒，一根最多一個鈴鐺。
// 只畫今天的：換到下一個交易日（開盤前）就不畫了，每天重新啟用的提醒不會在每一根日 K 都留一個鈴鐺（使用者 2026-12-16）。
// 純函式（不碰畫面），畫在哪裡由 tags.ts 決定。
import type { AlertEvent, Bar, InstrumentId, TradingDay } from '@istock/sdk';

/**
 * 今天觸發過提醒的 K 棒（在 bars 裡的位置，由小到大、不重複）。bars 照時間排好；比第一根還早的不算，最後一根之後的算最後一根。
 * day 是伺服器現在的交易日；還不知道時不畫。
 */
export function bellBars(events: readonly AlertEvent[], instrument: InstrumentId, bars: readonly Pick<Bar, 'start'>[], day: TradingDay | undefined): number[] {
  const out = new Set<number>();
  if (!bars.length || day === undefined) return [];
  for (const e of events) {
    if (e.kind !== 'trigger' || e.instrument !== instrument || e.tradingDay !== day) continue;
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
