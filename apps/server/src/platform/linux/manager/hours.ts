// 真的市場的時間：現在有沒有在正規盤（docs/tasks/linux-host.md 3.3〈更新〉第 1 步：盤中先問）、哪幾天台股休市（diary.ts 的摘要）。
import '../../../markets.ts';
import type { Micros } from '@istock/model';
import { createCalendar, holidayTables } from '../../../core/calendar.ts';
import type { Holiday } from './diary.ts';

/** 台股平日的休市日；週末不算，表上還沒有的年份看不出來。 */
export function twHolidays(): Holiday {
  const days = new Set<string>(holidayTables().TWSE?.days);
  return (day) => days.has(day) && ![0, 6].includes(new Date(day).getUTCDay());
}

/** 模擬行情的市場不算：看的是真的市場。 */
export function marketOpen(nowMs: number): boolean {
  const now = nowMs * 1000 as Micros;
  const tables = holidayTables();
  const calendar = createCalendar(tables);
  return (Object.keys(tables) as (keyof typeof tables)[]).filter((venue) => venue !== 'SIM').some((venue) => {
    const days = calendar.days(venue);
    const day = days.tradingDayOf(now);
    return days.isOpen(day) && days.regular(day).some((session) => now >= session.start && now < session.end);
  });
}
