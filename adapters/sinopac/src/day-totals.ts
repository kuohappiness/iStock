// 期貨一個交易日的累計（台指期第 3 段）：夜盤加日盤是同一天（D-010），來源的累計量、成交金額與開高低在日盤開盤時從 0 重新算
// （在真的行情上核對過，見 docs/tasks/results/taifex-futures.md〈3b 接上期貨〉）。每一段各記一份，前面幾段的加回去：
// 量與成交金額相加，開盤價用最前面那一段的，最高最低取極值。
// 前面那一段的從推播、快照記；日盤開了才啟動、夜盤收盤前就沒收到的，用歷史 1 分 K 補（needs、fill），每個交易日補一次。
// 都沒有就照來源給的。
import type { Bar, MarketDays, Micros, TradingDay } from '@istock/sdk';

export interface Totals {
  volume: number;
  turnover: number | undefined;
  open?: number | undefined;
  high?: number | undefined;
  low?: number | undefined;
}
export interface DayTotals {
  /** 來源那一段的累計換成整個交易日的；combined 是加了前面那一段的。 */
  add(ts: Micros, totals: Totals): Totals & { combined: boolean };
  /** 前面有收完的一段、還沒用歷史 K 補過：要補的交易日，與要查的日期（日曆日，頭尾都含）。 */
  needs(now: Micros): { day: TradingDay; start: string; end: string } | undefined;
  /** 用這一天的 1 分 K 補前面收完的那幾段；手上的比較多就留手上的。 */
  fill(day: TradingDay, now: Micros, bars: readonly Bar[]): void;
}

/** 💡 收完多久才用歷史 K 補：來源的歷史 K 可能晚幾分鐘才更新到最後一根，查到一半的會被當成補好了。 */
const SETTLE_MICROS = 10 * 60_000_000;

const pick = (of: (...values: number[]) => number, a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : of(a, b));
/** 前一段加後一段。 */
const plus = (a: Totals, b: Totals): Totals => ({
  volume: a.volume + b.volume,
  turnover: a.turnover === undefined && b.turnover === undefined ? undefined : (a.turnover ?? 0) + (b.turnover ?? 0),
  open: a.open, high: pick(Math.max, a.high, b.high), low: pick(Math.min, a.low, b.low),
});

export function createDayTotals(days: MarketDays): DayTotals {
  let day: TradingDay | undefined;
  /** 這一天每一段（照開盤的時間）最後的累計。 */
  const parts = new Map<Micros, Totals>();
  let filled: TradingDay | undefined;
  /** 這一天前面已經收完的幾段（最後一段來源自己會給）。 */
  const ended = (of: TradingDay, now: Micros) => days.sessions(of).slice(0, -1).filter((s) => s.end + SETTLE_MICROS <= now);

  const add: DayTotals['add'] = (ts, totals) => {
    const session = days.at(ts);
    if (!session || (day !== undefined && session.tradingDay < day)) return { ...totals, combined: false };
    if (session.tradingDay !== day) {
      day = session.tradingDay;
      parts.clear();
    }
    // 同一段裡變小的是晚到的舊資料。推播不一定帶開高低：有帶過的留著。
    const last = parts.get(session.start);
    if (!last || totals.volume >= last.volume) {
      parts.set(session.start, { ...totals, open: last?.open ?? totals.open, high: pick(Math.max, last?.high, totals.high), low: pick(Math.min, last?.low, totals.low) });
    }
    const before = [...parts].filter(([start]) => start < session.start).sort(([a], [b]) => a - b).map(([, part]) => part);
    return before.length ? { ...plus(before.reduce(plus), totals), combined: true } : { ...totals, combined: false };
  };

  return {
    add,
    needs(now) {
      const today = days.current(now);
      // 標了臨時休市又取消：手上記的是後面那一天的，清掉重來，不然今天的會被當成晚到的舊資料。
      if (day !== undefined && day > today) { day = undefined; filled = undefined; }
      const list = ended(today, now);
      if (filled === today || !list.length) return undefined;
      return { day: today, start: list[0]!.opensOn, end: list.at(-1)!.endsOn };
    },
    fill(of, now, bars) {
      const sums = ended(of, now).map(({ start, end }) => {
        const list = bars.filter((b) => b.start >= start && b.start < end).sort((a, b) => a.start - b.start);
        return list.length ? { start, totals: list.map((b): Totals => ({ volume: b.volume, turnover: b.turnover, open: b.open, high: b.high, low: b.low })).reduce(plus) } : undefined;
      });
      for (const sum of sums) if (sum) add(sum.start, sum.totals);
      if (sums.length && sums.every((s) => s)) filled = of;
    },
  };
}
