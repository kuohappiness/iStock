// 期貨連續月的換月調平（docs/tasks/taifex-futures.md 第 5 段、D-010 第 3 點），伺服器與裝置共用。
//
// - 存的 K 棒是每個月份真的成交價；每次換月另外記一筆價差（新的月份減舊的月份）。只在畫圖時調：最新的月份不動，
//   以前的開高低收加上在它之後的每次換月的價差。量與成交金額不調。價差是整數，調完的價格也是。
// - 換月點剛好是交易日的分界（結算日收盤後，下一個交易日的第一段就是新的月份），所以一個交易日整天只屬於一個月份，照 tradingDay 套就好。
// - 沒有價差的那一次（spread 是 null）不調、其他的照調；圖上標出來。
// - 還沒到的換月（tradingDay 在今天之後）不能算進來：currentRolls 先拿掉。
import type { SettlementRule } from './market.ts';
import { addDays, weekday } from './time.ts';
import type { Bar, TradingDay } from './types.ts';

/** 一次換月。 */
export interface ContinuousRoll {
  /** 新的月份的第一個交易日（舊的月份結算日的下一個交易日）。 */
  tradingDay: TradingDay;
  /** 換月當下新的月份減舊的月份（整數價格，單位和 K 棒一樣）；null 是還沒有、或算不出來。 */
  spread: number | null;
}

/** 結算日遇到休市往後找，最多找幾天。 */
const MAX_POSTPONE_DAYS = 31;

/** 這個月（YYYY-MM）的結算日：第 week 個星期 weekday，那天沒開就順延到下一個有開的日子；找不到是 undefined。 */
export function settlementDay(rule: SettlementRule, month: string, isOpen: (day: TradingDay) => boolean): TradingDay | undefined {
  let day = plannedSettlement(rule, month);
  for (let i = 0; i < MAX_POSTPONE_DAYS; i++, day = addDays(day, 1)) if (isOpen(day)) return day;
  return undefined;
}

/** 不看休市，這個月的第 week 個星期 weekday。 */
export function plannedSettlement(rule: SettlementRule, month: string): TradingDay {
  const first = `${month}-01`;
  return addDays(first, ((rule.weekday - weekday(first) + 7) % 7) + (rule.week - 1) * 7);
}

/** 到 today 為止已經換過的（還沒到的換月不調）。 */
export const currentRolls = (rolls: readonly ContinuousRoll[], today: TradingDay): ContinuousRoll[] => rolls.filter((r) => r.tradingDay <= today);

export interface RollTable {
  /** 有價差、會讓調整改變的換月，由新到舊。 */
  readonly days: readonly TradingDay[];
  /** 這個交易日的真價要加多少，才是調平後的價格（最新的月份是 0）。 */
  offsetFor(day: TradingDay): number;
}

export function rollTable(rolls: readonly ContinuousRoll[]): RollTable {
  const known = rolls.filter((r) => r.spread !== null && Number.isFinite(r.spread)).sort((a, b) => (a.tradingDay < b.tradingDay ? 1 : -1));
  const days = known.map((r) => r.tradingDay);
  // sums[k]：最新的 k 次換月的價差加起來
  const sums = [0];
  for (const r of known) sums.push(sums.at(-1)! + r.spread!);
  return {
    days,
    offsetFor(day) {
      let k = 0;
      while (k < days.length && days[k]! > day) k++;
      return sums[k]!;
    },
  };
}

/** 一根 K 棒加上調整；0 就是原本那一根。 */
export const levelBar = (bar: Bar, table: RollTable): Bar => {
  const offset = table.offsetFor(bar.tradingDay);
  return offset === 0 ? bar : { ...bar, open: bar.open + offset, high: bar.high + offset, low: bar.low + offset, close: bar.close + offset };
};

/** 分 K 或日 K 照換月調平（週 K、月 K 先調再合：換月在星期三的那一週，前後幾天的調整不同）。 */
export function levelBars(bars: readonly Bar[], rolls: readonly ContinuousRoll[]): Bar[] {
  const table = rollTable(rolls);
  return table.days.length ? bars.map((b) => levelBar(b, table)) : bars.slice();
}
