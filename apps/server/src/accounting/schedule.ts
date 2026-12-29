// 帳務每天的收集：現在該查什麼（docs/tasks/accounting.md 3.4）。只有判斷，沒有計時器、不碰檔案：同樣的時間、同樣的資料庫，答案一樣。
// - 時段：close 期貨帳戶收盤後 14:45～14:57（15:00 開夜盤）；daily 交易日 20:00 到午夜；late 午夜到下一個交易日 08:45（只補得回庫存、每一批與已實現）。
// - 該查的由「資料庫裡缺什麼」算（packages/accounting 的 readProgress）：斷電、重開機、當晚失敗，之後都從同一個算法補，不靠記得做到哪。
import type { AccountProgress } from '@istock/accounting';
import type { MarketDays } from '@istock/model';
import type { AccountType } from './shape.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TAIPEI = 8 * HOUR;
export type Days = Pick<MarketDays, 'isOpen' | 'next' | 'previous' | 'regular'>;

const stamp = (ms: number) => new Date(ms + TAIPEI).toISOString();
/** 台北的日期、時刻（HH:MM）。 */
export const dayOf = (ms: number): string => stamp(ms).slice(0, 10);
export const timeOf = (ms: number): string => stamp(ms).slice(11, 16);
/** 台北某一天幾點幾分是 epoch 毫秒多少。 */
export const at = (day: string, time: string): number => Date.parse(`${day}T${time}:00Z`) - TAIPEI;
export const addDays = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** 💡 每一段的時間（台北）。 */
const CLOSE_FROM = '14:45';
const CLOSE_START_BY = '14:57';
const NIGHT_OPEN = '15:00';
export const DAILY_FROM = '20:00';
const LATE_START_BY = '08:45';
export const MARKET_OPEN = '09:00';
/** 隔天早上的第 2、3 次最早幾點：半夜失敗的，開盤前再試。 */
const LATE_RETRY_FROM = '07:00';
/** 已實現那天的帳幾點起算數（packages/accounting 的 finalAt 同一個時間）。 */
const FINAL_FROM = '17:00';

export type SlotKind = 'close' | 'daily' | 'late';
export interface Slot {
  kind: SlotKind;
  /** 哪一個交易日收盤後的。 */
  day: string;
  /** 失敗幾次照這個記（同一天的三種分開算）。 */
  id: string;
  /** 這一天的帳從什麼時候開始查。 */
  from: number;
  /** 過了這個時間查到的庫存就不是那一天的了。 */
  until: number;
}

/** 現在在哪一段；都不在是 undefined。證券照台股的交易日，期貨帳戶照期貨的。 */
export function slotAt(now: number, tw: Days, futures: Days | undefined): Slot | undefined {
  const [today, time] = [dayOf(now), timeOf(now)];
  if (futures?.isOpen(today) && time >= CLOSE_FROM && time < CLOSE_START_BY) return { kind: 'close', day: today, id: `${today}/close`, from: at(today, CLOSE_FROM), until: at(today, NIGHT_OPEN) };
  const day = tw.isOpen(today) && time >= DAILY_FROM ? today : tw.previous(today);
  const next = tw.next(day);
  const slot = { day, from: at(day, DAILY_FROM), until: at(next, MARKET_OPEN) };
  if (day === today) return { ...slot, kind: 'daily', id: `${day}/daily` };
  return now < at(next, LATE_START_BY) ? { ...slot, kind: 'late', id: `${day}/late` } : undefined;
}

/** 💡 看盤那支沒連上時最晚等到什麼時候：再等下去，這一段的帳就存不到了。 */
export const marketBy = (slot: Slot): number => (slot.kind === 'close' ? slot.from + 5 * MINUTE : slot.kind === 'daily' ? at(slot.day, '23:00') : at(dayOf(slot.until), '08:00'));

/** 這一段失敗過幾次、什麼時候可以再試。 */
export interface Attempts { n: number; nextAt: number; reason: string; rechecks?: number }
/** 💡 失敗之後隔幾分鐘再試；一段最多幾次。 */
const RETRY: Readonly<Record<SlotKind, { max: number; waits: readonly number[] }>> = {
  close: { max: 3, waits: [3] }, daily: { max: 6, waits: [5, 10, 20, 40, 60] }, late: { max: 3, waits: [30] },
};
export const retryAt = (kind: SlotKind, n: number, now: number): number => now + (RETRY[kind].waits[n - 1] ?? RETRY[kind].waits.at(-1)!) * MINUTE;
/** 這一段下一次最早什麼時候可以試；次數用完是 undefined。 */
export function nextTry(slot: Slot, attempts: Attempts | undefined): number | undefined {
  if (!attempts) return slot.from;
  if (attempts.n >= RETRY[slot.kind].max) return undefined;
  return slot.kind === 'late' && attempts.n > 0 ? Math.max(attempts.nextAt, at(dayOf(slot.until), LATE_RETRY_FROM)) : attempts.nextAt;
}

export type DueKind = 'balance' | 'settlements' | 'margin' | 'positions' | 'realized';
/** 每一種帳戶在每一段查哪幾種，照這個順序（過了補不回來的先查）。股利不分日子，跟著複委託的已實現一起查。 */
const KINDS: Readonly<Record<SlotKind, Readonly<Record<AccountType, readonly DueKind[]>>>> = {
  close: { S: [], F: ['margin', 'positions'], H: [] },
  daily: { S: ['balance', 'settlements', 'positions', 'realized'], F: ['realized'], H: ['balance', 'settlements', 'positions', 'realized'] },
  late: { S: ['positions', 'realized'], F: ['realized'], H: ['realized'] },
};

/** 複委託的「那一天」：美股最近一個收盤了的交易日。又開盤了就分不清是哪一天的，回 undefined。 */
export function usDay(now: number, us: Days): string | undefined {
  const micros = now * 1000;
  let day = dayOf(now);
  if (!us.isOpen(day)) day = us.previous(day);
  while (us.regular(day).at(-1)!.end > micros) day = us.previous(day);
  return us.regular(us.next(day))[0]!.start > micros ? day : undefined;
}

/** 已實現要查到哪一天：當天的帳還沒算數就只到前一天。 */
export const realizedTo = (now: number): string => (timeOf(now) >= FINAL_FROM ? dayOf(now) : addDays(dayOf(now), -1));
/** 💡 每次都重查最近幾個交易日。 */
const RECENT_DAYS = 10;
/** 期間超過這麼多天就照月分開查（券商一次查太長會報錯）。 */
const LONG_DAYS = 31;

/** 已實現要查哪幾段：最近 10 個交易日，和「第一個沒查過的日子」比較早的那一天起，不留洞。照日子的先後排。 */
export function realizedRanges(now: number, tw: Days, next: string | undefined): { from: string; to: string }[] {
  const to = realizedTo(now);
  let from = tw.isOpen(to) ? to : tw.previous(to);
  for (let i = 1; i < RECENT_DAYS; i++) from = tw.previous(from);
  if (next !== undefined && next < from) from = next;
  if (addDays(from, LONG_DAYS - 1) >= to) return [{ from, to }];
  const out: { from: string; to: string }[] = [];
  for (let start = from; start <= to;) {
    const end = monthEnd(start);
    out.push({ from: start, to: end < to ? end : to });
    start = addDays(end, 1);
  }
  return out;
}
export const monthEnd = (day: string): string => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** 這個帳戶在這一段還缺哪幾種。progress 沒有就是都還沒查過。 */
export function dueKinds(slot: Slot, type: AccountType, progress: AccountProgress | undefined, now: number, us: Days | undefined): DueKind[] {
  const day = type === 'H' ? (us ? usDay(now, us) : undefined) : slot.day;
  return KINDS[slot.kind][type].filter((kind) => {
    // 只看到這個交易日為止：不然休市日每過一天就多查一次。
    if (kind === 'realized') return !progress?.realized || progress.realized.next <= slot.day;
    if (day === undefined) return false;
    // 可疑的不在這裡重查：它要等 10 分鐘、用同樣的條件（recheckDue）。
    if (kind === 'positions' && progress?.unsettled.some((u) => u.day === day && u.state === 'suspicious') && progress.recheck.some((r) => r.what === 'positions' && r.day === day)) return false;
    return !progress?.days[kind]?.includes(day);
  });
}

/** 💡 可疑的隔多久再查一次（packages/accounting 的 CONFIRM_AFTER 是 10 分鐘，多等一點）；一段最多幾次（晚上和隔天早上合起來算）。 */
const RECHECK_MS = 10 * MINUTE + 20_000;
const MAX_RECHECKS = 2;
export type Recheck = AccountProgress['recheck'][number];
/** 這一段裡查到、還沒有下文的可疑：什麼時候再查、查哪幾個。 */
export function recheckDue(slot: Slot, progress: AccountProgress | undefined, rechecks: number): { at: number; list: Recheck[] } | undefined {
  if (rechecks >= MAX_RECHECKS) return undefined;
  const list = (progress?.recheck ?? []).filter((r) => r.at / 1000 >= slot.from && (r.what === 'realized' || r.day === slot.day));
  return list.length ? { at: Math.max(...list.map((r) => r.at / 1000)) + RECHECK_MS, list } : undefined;
}

/** 💡 連續這麼多個月沒有資料就不再往回補；最多補到幾年前。 */
const EMPTY_MONTHS = 24;
const MAX_MONTHS = 180;
const months = (a: string, b: string): number => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
/** 往回補的下一個月；補完了是 undefined。照已經查過的算，斷在哪裡都接得上。 */
export function backfillNext(realized: AccountProgress['realized']): { from: string; to: string } | undefined {
  if (!realized) return undefined;
  const { from, start, firstRows } = realized;
  if (months(from, firstRows ?? start) >= EMPTY_MONTHS || months(from, start) >= MAX_MONTHS) return undefined;
  const to = addDays(from, -1);
  return { from: `${to.slice(0, 7)}-01`, to };
}
