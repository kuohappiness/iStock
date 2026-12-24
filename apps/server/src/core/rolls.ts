// 期貨連續合約的換月價差（docs/tasks/taifex-futures.md 第 5 段）：伺服器存的那一份，與交給裝置的清單。
// 只存在 market.sqlite 的進度表（D-005 第 1 點：刪掉行情就跟著不見、從來源重抓），不改原始的 K 棒；調平在裝置畫圖時算（@istock/model 的 rolls.ts）。
import { addDays, localParts, settlementDay } from '@istock/model';
import type { ContinuousRoll, InstrumentId, MarketDays, Micros, SettlementRule, TradingDay } from '@istock/model';

export const ROLLS_META = 'futures.rolls';

/** 一根 1 分 K 的內容（真價）。 */
export interface RollSample { start: Micros; open: number; high: number; low: number; close: number; volume: number }

/** 一次換月（key 是舊的月份的結算日）。 */
export interface StoredRoll {
  /** 新的月份的第一個交易日；只有休市日表沒有的年份才存（別的年份照行事曆算，臨時休市改了才會跟著變）。 */
  day?: TradingDay;
  /** 舊的月份收盤前最後幾根 1 分 K：和新的月份同一分鐘比。 */
  old?: RollSample[];
  /** 新的月份減舊的月份；還沒有、或比不出來時沒有。 */
  spread?: number;
  /** 查過幾個晚上還是比不出來、最後一次是哪個晚上。 */
  tries?: number;
  night?: string;
}
export type StoredRolls = Record<InstrumentId, Record<TradingDay, StoredRoll>>;

export function parseRolls(text: string | undefined): StoredRolls {
  try {
    const value = JSON.parse(text ?? '{}') as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as StoredRolls : {};
  } catch { return {}; }
}

/** 休市日表往前最多看幾個月（表只有幾年）。 */
const MAX_MONTHS = 120;

/**
 * 到現在為止的每一次換月，照日期排。休市日表有的年份照行事曆列（沒有價差的 spread 是 null，圖上標得出來）；表沒有的年份只列存著的。
 * 結算日當天收盤後就會列出隔一個交易日的那一次（價差先抓好了），裝置換日之前不用它。
 */
export function continuousRolls(stored: Readonly<Record<TradingDay, StoredRoll>>, rule: SettlementRule, market: MarketDays, covers: (year: number) => boolean, now: Micros): ContinuousRoll[] {
  const out = new Map<TradingDay, ContinuousRoll>();
  const today = localParts(now, market.venue).day;
  let month = today.slice(0, 7);
  for (let i = 0; i < MAX_MONTHS && covers(Number(month.slice(0, 4))); i++, month = addDays(`${month}-01`, -1).slice(0, 7)) {
    const settled = settlementDay(rule, month, market.isOpen);
    if (settled === undefined || settled > today) continue;
    const day = market.next(settled);
    out.set(day, { tradingDay: day, spread: stored[settled]?.spread ?? null });
  }
  for (const [settled, roll] of Object.entries(stored)) {
    if (covers(Number(settled.slice(0, 4))) || settled > today) continue;
    const day = roll.day ?? market.next(settled);
    if (!out.has(day)) out.set(day, { tradingDay: day, spread: roll.spread ?? null });
  }
  return [...out.values()].sort((a, b) => (a.tradingDay < b.tradingDay ? -1 : 1));
}
