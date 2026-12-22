// 市場規則寫得對不對（docs/plans/core-formats.md 4.1）：說明書的檢查（manifest.ts）用，在 CI 擋下寫錯的，伺服器與裝置不再查。
// 欄位的種類由 manifest.ts 的 Zod 定義擋；這裡查的是欄位之間對不對得上：時刻的先後、時段不重疊、時差和時區相符、名稱對得到。
import { compileMarket, offsetMinutes, zoneOffset } from './market.ts';
import type { MarketRules, SessionTimes } from './market.ts';
import { isTradingDayText, weekday } from './time.ts';

export interface MarketProblem { path: (string | number)[]; message: string }

const duplicate = (list: readonly (string | number)[]) => list.find((v, i) => list.indexOf(v) !== i);

/** 一段時段裡時刻的先後；previous 的可以跨過午夜。 */
function sessionProblem(s: SessionTimes): string | undefined {
  if (s.open >= 1440) return 'open 要是開盤那一天的時刻（24:00 以前）；開在前一晚的寫 on: previous';
  if (s.close <= s.open) return 'close 要在 open 之後（隔天的寫 24:00 以上）';
  if (s.lateUntil < s.close) return 'lateUntil 不能早於 close';
  if (s.lateUntil > s.open + 1440) return '一段不能超過一天';
  const before = [s.preopen, s.openingAuction, s.open].filter((v) => v !== undefined);
  if (before.some((v, i) => i > 0 && v <= before[i - 1]!)) return 'preopen、openingAuction、open 要照先後';
  if (s.closingAuction !== undefined && (s.closingAuction <= s.open || s.closingAuction >= s.close)) return 'closingAuction 要在 open 與 close 中間';
  return undefined;
}

export function marketProblems(rules: MarketRules): MarketProblem[] {
  const problems: MarketProblem[] = [];
  const add = (path: (string | number)[], message: string) => problems.push({ path, message });

  const venue = duplicate(rules.venues);
  if (venue !== undefined) add(['venues'], `重複：${venue}`);
  // 時差寫固定的，就要和時區一整年都一樣（有日光節約時間的時區不能寫固定的）。
  let zone: ((ts: number) => number) | undefined;
  try { zone = zoneOffset(rules.timeZone); } catch { add(['timeZone'], `不認得的時區：${rules.timeZone}`); }
  if (zone && rules.utcOffset !== undefined) {
    const fixed = offsetMinutes(rules.utcOffset);
    if ([0, 3, 6, 9].some((month) => zone(Date.UTC(2026, month, 1) * 1000) !== fixed)) add(['utcOffset'], `和 ${rules.timeZone} 的時差不同（有日光節約時間的時區不寫 utcOffset）`);
  }

  const sessionIds = rules.sessions.map((s) => s.id);
  const session = duplicate(sessionIds);
  if (session !== undefined) add(['sessions'], `id 重複：${session}`);

  const { holidays } = rules;
  holidays?.closed.forEach(({ day }, i) => {
    const at = ['holidays', 'closed', i, 'day'];
    if (!isTradingDayText(day)) add(at, `沒有這一天：${day}`);
    else if ([0, 6].includes(weekday(day))) add(at, `${day} 是週末，不用寫`);
    else if (!holidays.years.includes(Number(day.slice(0, 4)))) add(at, `years 沒有 ${day.slice(0, 4)} 年`);
  });
  const closed = new Set(holidays?.closed.map((c) => c.day));
  if (holidays && closed.size !== holidays.closed.length) add(['holidays', 'closed'], `重複：${duplicate(holidays.closed.map((c) => c.day))}`);
  const exceptional = duplicate((holidays?.exceptions ?? []).map((e) => e.day));
  if (exceptional !== undefined) add(['holidays', 'exceptions'], `重複：${exceptional}`);
  holidays?.exceptions?.forEach((e, i) => {
    const at = ['holidays', 'exceptions', i];
    if (!isTradingDayText(e.day)) add([...at, 'day'], `沒有這一天：${e.day}`);
    else if (closed.has(e.day) || [0, 6].includes(weekday(e.day))) add([...at, 'day'], `${e.day} 不是交易日`);
    for (const s of e.sessions) if (!sessionIds.includes(s.id)) add([...at, 'sessions'], `sessions 沒有 ${s.id}`);
    const id = duplicate(e.sessions.map((s) => s.id));
    if (id !== undefined) add([...at, 'sessions'], `id 重複：${id}`);
  });

  const tickRules = new Set((rules.tickRules ?? []).map((t) => t.name));
  if (tickRules.size !== (rules.tickRules ?? []).length) add(['tickRules'], `名稱重複：${duplicate((rules.tickRules ?? []).map((t) => t.name))}`);
  rules.tickRules?.forEach((t, i) => {
    if (t.bands[0]!.from !== 0 || t.bands.some((b, j) => j > 0 && b.from <= t.bands[j - 1]!.from)) add(['tickRules', i, 'bands'], 'from 要從 0 開始、由小到大');
  });
  // 時刻與名稱都對了，才看得出每一段的先後（下面會真的算一次）。
  if (problems.length) return problems;

  const market = compileMarket(rules);
  const check = (path: (string | number)[], list: readonly SessionTimes[]) => {
    const wrong = list.map(sessionProblem).find((p) => p !== undefined);
    if (wrong) { add(path, wrong); return; }
    if (list.at(-1)?.previous) add(path, '最後一段要在交易日當天（交易日用它的日期）');
    // 前一個交易日最近是昨天：照昨天算不重疊，隔著週末也不會重疊。
    const spans = list.map((s) => { const base = s.previous ? 0 : 1440; return { start: base + (s.preopen ?? s.openingAuction ?? s.open), open: base + s.open, end: base + s.lateUntil }; });
    if (spans.some((s, i) => i > 0 && s.open < spans[i - 1]!.end)) add(path, '時段要照時間排、不重疊（算到 lateUntil）');
    else if (spans.length && spans.at(-1)!.end > spans[0]!.start + 1440) add(path, '最後一段收盤之後才能換到下一個交易日（第一段的 preopen 或 open）');
  };
  check(['sessions'], market.sessions);
  let i = 0;
  for (const list of market.exceptions.values()) check(['holidays', 'exceptions', i++, 'sessions'], list);
  return problems;
}
