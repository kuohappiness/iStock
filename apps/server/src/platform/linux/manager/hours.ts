// 現在有沒有市場在正規盤（docs/tasks/linux-host.md 3.3〈更新〉第 1 步：盤中先問）。
import '../../../markets.ts';
import type { Micros } from '@istock/model';
import { createCalendar, holidayTables } from '../../../core/calendar.ts';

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
