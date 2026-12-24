// 市場規則寫得對不對（docs/plans/core-formats.md 4.1）：說明書的檢查（manifest.ts）用，在 CI 擋下寫錯的，伺服器與裝置不再查。
// 欄位的種類由 manifest.ts 的 Zod 定義擋；這裡查的是欄位之間對不對得上：時刻的先後、時段不重疊、時差和時區相符、名稱對得到。
import { MAX_GAP_DAYS, openByRules } from './market-days.ts';
import { compileMarket, offsetMinutes, zoneOffset } from './market.ts';
import type { MarketRules, SessionTimes } from './market.ts';
import { addDays, isTradingDayText, weekday } from './time.ts';
import type { TradingDay } from './types.ts';

export interface MarketProblem { path: (string | number)[]; message: string }

const duplicate = (list: readonly (string | number)[]) => list.find((v, i) => list.indexOf(v) !== i);

/** 一段時段裡時刻的先後；previous 的可以跨過午夜。 */
function sessionProblem(s: SessionTimes): string | undefined {
  if (s.open >= 1440) return 'open 要是開盤那一天的時刻（24:00 以前）；開在前一晚的寫 on: previous 或 dayBefore';
  if (s.close <= s.open) return 'close 要在 open 之後（隔天的寫 24:00 以上）';
  if (s.lateUntil < s.close) return 'lateUntil 不能早於 close';
  if (s.lateUntil > s.open + 1440) return '一段不能超過一天';
  const before = [s.preopen, s.openingAuction, s.open].filter((v) => v !== undefined);
  if (before.some((v, i) => i > 0 && v <= before[i - 1]!)) return 'preopen、openingAuction、open 要照先後';
  if (s.closingAuction !== undefined && (s.closingAuction <= s.open || s.closingAuction >= s.close)) return 'closingAuction 要在 open 與 close 中間';
  return undefined;
}

interface Span { start: number; end: number }

/** 一段從開盤前到 lateUntil；base 是開盤那一天的 00:00。 */
const spanOf = (s: SessionTimes, base: number): Span => ({ start: base + (s.preopen ?? s.openingAuction ?? s.open), end: base + s.lateUntil });
const overlaps = (spans: readonly Span[]) => spans.some((s, i) => i > 0 && s.start < spans[i - 1]!.end);

export function marketProblems(rules: MarketRules): MarketProblem[] {
  const problems: MarketProblem[] = [];
  const add = (path: (string | number)[], message: string) => problems.push({ path, message });

  const venue = duplicate(rules.venues);
  if (venue !== undefined) add(['venues'], `重複：${venue}`);
  // 時差寫固定的，就要和時區一整年都一樣（有日光節約時間的時區不能寫固定的）。
  let zone: ((ts: number) => number) | undefined;
  try { zone = zoneOffset(rules.timeZone); } catch { add(['timeZone'], `不認得的時區：${rules.timeZone}`); }
  if (rules.displayTimeZone !== undefined) try { zoneOffset(rules.displayTimeZone); } catch { add(['displayTimeZone'], `不認得的時區：${rules.displayTimeZone}`); }
  if (zone && rules.utcOffset !== undefined) {
    const fixed = offsetMinutes(rules.utcOffset);
    const exceptionYears = (rules.holidays?.exceptions ?? []).map((e) => Number(e.day.slice(0, 4)));
    // 每一天都看：有的時區一年只有一個月不同（齋戒月）。
    const days = [...new Set([2026, 2027, ...(rules.holidays?.years ?? []), ...exceptionYears])].flatMap((year) => Array.from({ length: 366 }, (_, i) => Date.UTC(year, 0, 1 + i, 12) * 1000));
    if (days.some((ts) => zone(ts) !== fixed)) add(['utcOffset'], `和 ${rules.timeZone} 的時差不同（有日光節約時間的時區不寫 utcOffset）`);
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

  if (rules.listing === 'search' && !rules.kinds.stock) add(['listing'], '清單留在伺服器的市場要有 stock：還沒查過商品資料的先照它的規則');

  const tickRules = new Set((rules.tickRules ?? []).map((t) => t.name));
  if (tickRules.size !== (rules.tickRules ?? []).length) add(['tickRules'], `名稱重複：${duplicate((rules.tickRules ?? []).map((t) => t.name))}`);
  rules.tickRules?.forEach((t, i) => {
    if (t.bands[0]!.from !== 0 || t.bands.some((b, j) => j > 0 && b.from <= t.bands[j - 1]!.from)) add(['tickRules', i, 'bands'], 'from 要從 0 開始、由小到大');
    // 分界要是兩邊都走得到的價格，不然往上一檔會落在不合法的價位。
    else if (t.bands.some((b, j) => b.from % b.tick !== 0 || (j > 0 && b.from % t.bands[j - 1]!.tick !== 0))) add(['tickRules', i, 'bands'], 'from 要是這一段與前一段 tick 的倍數');
  });
  // 時刻與名稱都對了，才看得出每一段的先後（下面會真的算一次）。
  if (problems.length) return problems;

  const market = compileMarket(rules);
  const check = (path: (string | number)[], list: readonly SessionTimes[], everyDay = false) => {
    const wrong = list.map(sessionProblem).find((p) => p !== undefined);
    if (wrong) { add(path, wrong); return; }
    if (list.at(-1)?.previous) add(path, '最後一段要在交易日當天（交易日用它的日期）');
    if (list.every((s) => s.extended)) add(path, '至少要有一段不是盤外（extended）：日 K 只算那幾段');
    // 平常的：前一個交易日最近是昨天，照昨天算不重疊，隔著週末也不會重疊。例外的那一天，前一個交易日是哪一天已經知道，下面照真的日期算。
    if (!everyDay) return;
    const spans = list.map((s) => spanOf(s, s.previous ? 0 : 1440));
    if (overlaps(spans)) add(path, '時段要照時間排、不重疊（從 preopen 算到 lateUntil）');
    else if (spans.at(-1)!.end > spans[0]!.start + 1440) add(path, '最後一段收盤之後才能換到下一個交易日（第一段的 preopen 或 open）');
  };
  check(['sessions'], market.sessions, true);
  let i = 0;
  for (const list of market.exceptions.values()) check(['holidays', 'exceptions', i++, 'sessions'], list);
  if (problems.length) return problems;

  // 和平常不一樣的那一天，放回前後兩個交易日中間再看一次（提早開的夜盤會疊到前一天的日盤）。
  const isOpen = openByRules(market);
  const step = (day: TradingDay, by: 1 | -1) => { let d = addDays(day, by); for (let n = 1; n < MAX_GAP_DAYS && !isOpen(d); n++) d = addDays(d, by); return d; };
  const minutesTo = (day: TradingDay) => Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8))) / 60_000;
  const spansOf = (day: TradingDay) => (market.exceptions.get(day) ?? market.sessions).map((s) => spanOf(s, minutesTo(s.dayBefore ? addDays(day, -1) : s.previous ? step(day, -1) : day)));
  holidays?.exceptions?.forEach(({ day }, n) => {
    if (overlaps([step(day, -1), day, step(day, 1)].flatMap(spansOf))) add(['holidays', 'exceptions', n, 'sessions'], '時段要照時間排，和前一個、下一個交易日也不重疊（從 preopen 算到 lateUntil）');
  });
  return problems;
}
