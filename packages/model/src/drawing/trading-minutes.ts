// 交易分鐘軸（D-014 第 3 點，docs/plans/drawing.md 4.3）：只數盤中的分鐘，晚上、週末、休市日都不算。
// 斜線的斜率用它算：1 分、5 分、日 K 的每一根都是一樣多的交易分鐘，所以同一條線在這幾種圖上都是直的；
// 伺服器不開圖也能算出線在任何時刻的價格（第 ③ 層的碰線提醒）。往未來延伸照市場給的休市日跳過假日。
// 也負責「一個週期的第幾根」：分 K 每段時段從開盤起切，日 K 一個交易日一根，週 K、月 K 一週、一個月一根（有交易日才有）；
// 圖上已載入的 K 棒以外（往前、往未來）照這個排，畫面外的錨點也有正確的位置（drawing/slots.ts）。
// 時段與休市日只從 TradingSchedule 拿，不認得任何一個市場。
import { periodKey } from '../adjust.ts';
import { minutesOf } from '../bars.ts';
import type { SessionSpan, TradingSchedule } from '../schedule.ts';
import { addDays, daysBetween, MICROS_PER_MINUTE } from '../time.ts';
import type { Micros, TradingDay } from '../types.ts';

/** 一個週期怎麼切：分 K 是 N 分鐘一根（每段時段從開盤起切，最後一根可以比較短）、日、週、月。 */
export type BucketUnit = { kind: 'm'; minutes: number } | { kind: 'd' } | { kind: 'w' } | { kind: 'mo' };

export function bucketUnit(interval: string): BucketUnit {
  const minutes = minutesOf(interval);
  if (minutes !== undefined) return { kind: 'm', minutes };
  if (interval === '1d') return { kind: 'd' };
  if (interval === '1w') return { kind: 'w' };
  if (interval === '1mo') return { kind: 'mo' };
  throw new Error(`不認得的週期：${interval}`);
}

/** 一根（或還沒有資料的一個位置）涵蓋的交易分鐘：[start, end)。index 是從軸的起點算的第幾根（只拿來相減）。 */
export interface Bucket { index: number; start: number; end: number }

export interface TradingDayInfo {
  /** 這一天第一段開盤時的累計分鐘；不是交易日的，是前一個交易日收盤時的。 */
  start: number;
  /** 這一天全部時段加起來幾分鐘；不是交易日是 0。 */
  total: number;
  sessions: readonly SessionSpan[];
}

export interface TradingMinuteAxis {
  readonly schedule: TradingSchedule;
  /** 時刻 → 累計交易分鐘（從這條軸自己的起點算，只拿來相減）。盤後、週末、休市日停在前一段收盤的值。 */
  minutesAt(t: Micros): number;
  /** 累計交易分鐘 → 盤中的那一刻（微秒取整數）。剛好是一段收盤的那一刻，回下一段開盤（兩個是同一個分鐘數）。 */
  timeAt(minutes: number): Micros;
  /** 時刻屬於哪一個交易日：那個交易日第一段開盤之後（含午休、夜盤與日盤之間）就是它（夜盤算下一天）；收盤之後到下一個交易日開盤之前，算剛收盤的那一天。 */
  tradingDayOf(t: Micros): TradingDay;
  day(day: TradingDay): TradingDayInfo;
  /** 時刻落在這個週期的哪一根。不在盤中的時刻（累計分鐘停在收盤），算收盤之後的下一根、從它的開頭（比例 0）。 */
  bucketOf(unit: BucketUnit, t: Micros): Bucket;
  /** 同上，用累計分鐘問（剛好在一根結尾的，算下一根）。 */
  bucketAtMinutes(unit: BucketUnit, minutes: number): Bucket;
  /** 第 index 根涵蓋的交易分鐘。 */
  bucketAt(unit: BucketUnit, index: number): Bucket;
}

interface Entry { day: TradingDay; sessions: readonly SessionSpan[]; start: number; total: number }
interface Prefix { lo: number; length: number; counts: number[]; before: number[] }

/** 最多往前、往後幾天（約 220 年）：比這個遠的時間點不是合理的，丟出錯誤，不會一直長下去。 */
const MAX_SPAN_DAYS = 80_000;
/** 往前或往後找下一段時段時，最多看幾天（休市最長也不會連著好幾個月）。 */
const MAX_GAP_DAYS = 400;

/** 交易日的寫法；不合的（例如 NaN 的時間算出來的）在記成軸的起點之前擋掉，免得整條軸壞掉。 */
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const sessionMinutes = (s: SessionSpan): number => (s.end - s.start) / MICROS_PER_MINUTE;
const unitKey = (unit: BucketUnit): string => (unit.kind === 'm' ? `${unit.minutes}m` : unit.kind);

export function tradingMinuteAxis(schedule: TradingSchedule): TradingMinuteAxis {
  let baseDay: TradingDay | undefined;
  /** entries[i] 是 baseDay 加 (lo + i) 天。 */
  let entries: Entry[] = [];
  let lo = 0;
  const prefixes = new Map<string, Prefix>();

  const build = (day: TradingDay, start: number, forward: boolean): Entry => {
    const sessions = schedule.sessions(day);
    const total = sessions.reduce((sum, s) => sum + sessionMinutes(s), 0);
    return { day, sessions, start: forward ? start : start - total, total };
  };

  /** 確定 baseDay 加 index 天那一天在 entries 裡（一次多長一些，免得一天一天長）。 */
  const ensure = (index: number): void => {
    if (Math.abs(index) > MAX_SPAN_DAYS) throw new RangeError('時間離其他的錨點太遠');
    if (index < lo) {
      const want = Math.max(-MAX_SPAN_DAYS, Math.min(index, lo - Math.max(32, entries.length)));
      const added: Entry[] = [];
      let start = entries[0]!.start;
      for (let i = lo - 1; i >= want; i--) {
        const entry = build(addDays(baseDay!, i), start, false);
        added.push(entry);
        start = entry.start;
      }
      entries = added.reverse().concat(entries);
      lo = want;
    }
    const hi = lo + entries.length - 1;
    if (index > hi) {
      const want = Math.min(MAX_SPAN_DAYS, Math.max(index, hi + Math.max(32, entries.length)));
      for (let i = hi + 1; i <= want; i++) {
        const last = entries[entries.length - 1]!;
        entries.push(build(addDays(baseDay!, i), last.start + last.total, true));
      }
    }
  };

  const indexOf = (day: TradingDay): number => {
    if (!DAY.test(day)) throw new RangeError('日期要寫成 YYYY-MM-DD');
    if (baseDay === undefined) {
      baseDay = day;
      entries = [build(day, 0, true)];
      lo = 0;
    }
    return daysBetween(baseDay, day);
  };
  const entry = (day: TradingDay): Entry => {
    const index = indexOf(day);
    ensure(index);
    return entries[index - lo]!;
  };
  /** entries 裡的位置（ensure 之後才準；entries 往前長時位置會變，用完就丟）。 */
  const slot = (day: TradingDay): number => {
    const index = indexOf(day);
    ensure(index);
    return index - lo;
  };

  const minutesAt = (t: Micros): number => {
    if (!Number.isFinite(t)) throw new RangeError('時間要是有限的數字');
    // 從前一個日曆天看起：跨午夜的時段（屬於前一個交易日）也找得到；之後只往後長，位置不會變
    let i = slot(addDays(schedule.localDay(t), -1));
    for (let guard = 0; guard < MAX_GAP_DAYS; guard++, i++) {
      if (i >= entries.length) ensure(lo + i);
      const e = entries[i]!;
      let offset = e.start;
      for (const s of e.sessions) {
        if (t < s.start) return offset;
        if (t < s.end) return offset + (t - s.start) / MICROS_PER_MINUTE;
        offset += sessionMinutes(s);
      }
    }
    throw new RangeError('找不到下一段盤中時間');
  };

  /** 第一個「結束時的累計分鐘」大於 m 的交易日（m 剛好在收盤那一刻的，是下一個交易日）。 */
  const entryAfter = (m: number): Entry => {
    for (let guard = 0; guard < 64; guard++) {
      const last = entries[entries.length - 1]!;
      if (entries[0]!.start > m) { ensure(lo - 1); continue; }
      if (last.start + last.total <= m) { ensure(lo + entries.length); continue; }
      let a = 0;
      let b = entries.length - 1;
      while (a < b) {
        const mid = (a + b) >> 1;
        const e = entries[mid]!;
        if (e.start + e.total > m) b = mid;
        else a = mid + 1;
      }
      return entries[a]!;
    }
    throw new RangeError('分鐘數超出範圍');
  };

  const timeAt = (m: number): Micros => {
    if (!Number.isFinite(m)) throw new RangeError('分鐘數要是有限的數字');
    const e = entryAfter(m);
    let offset = m - e.start;
    for (const s of e.sessions) {
      const len = sessionMinutes(s);
      if (offset < len) return s.start + Math.round(Math.max(0, offset) * MICROS_PER_MINUTE);
      offset -= len;
    }
    return e.sessions[e.sessions.length - 1]!.end;
  };

  const tradingDayOf = (t: Micros): TradingDay => {
    // 第一個還沒收完的交易日（剛好收盤那一刻、收盤後到下一個交易日開盤前，是下一個交易日）
    const e = entryAfter(minutesAt(t));
    // 這個交易日已經開過盤（盤中、午休、夜盤收了日盤還沒開）：就是它
    if (t >= e.sessions[0]!.start) return e.day;
    // 還沒開盤（前一個交易日收盤之後、這一天第一段開盤之前）：前一個有時段的交易日
    let day = addDays(e.day, -1);
    for (let guard = 0; guard < MAX_GAP_DAYS; guard++, day = addDays(day, -1)) if (entry(day).sessions.length) return day;
    return schedule.localDay(t);
  };

  // ---- 第幾根：每個週期一份「每一天有幾根」的累計（和 entries 對齊；entries 長了就重算）----

  const isTrading = (e: Entry) => e.sessions.length > 0;
  /** 這個交易日是不是那一週、那個月的第一個交易日（週 K、月 K 的一根從它開始）。 */
  const firstOfPeriod = (i: number, unit: 'w' | 'mo'): boolean => {
    const e = entries[i]!;
    const key = periodKey(e.day, unit);
    for (let j = i - 1; j >= 0; j--) {
      const prev = entries[j]!;
      if (periodKey(prev.day, unit) !== key) return true;
      if (isTrading(prev)) return false;
    }
    // entries 的第一天之前：直接問 schedule（同一週、同一個月最多往前看 31 天）
    for (let day = addDays(entries[0]!.day, -1), guard = 0; guard < 31 && periodKey(day, unit) === key; day = addDays(day, -1), guard++) {
      if (schedule.isTradingDay(day) && schedule.sessions(day).length) return false;
    }
    return true;
  };
  const count = (unit: BucketUnit, i: number): number => {
    const e = entries[i]!;
    if (!isTrading(e)) return 0;
    switch (unit.kind) {
      case 'm': return e.sessions.reduce((sum, s) => sum + Math.ceil(sessionMinutes(s) / unit.minutes - 1e-9), 0);
      case 'd': return 1;
      default: return firstOfPeriod(i, unit.kind) ? 1 : 0;
    }
  };
  const prefix = (unit: BucketUnit): Prefix => {
    const key = unitKey(unit);
    const cached = prefixes.get(key);
    // entries 只會變長：lo 與長度都一樣就是同一份，長過就重算
    if (cached && cached.lo === lo && cached.length === entries.length) return cached;
    const counts = entries.map((_, i) => count(unit, i));
    const before: number[] = [];
    let sum = 0;
    for (const c of counts) { before.push(sum); sum += c; }
    // 從軸的起點（baseDay）算：baseDay 那一天之前有幾根就減掉，entries 往前長時 index 不變
    const shift = before[-lo]!;
    for (let i = 0; i < before.length; i++) before[i] = before[i]! - shift;
    const out = { lo, length: entries.length, counts, before };
    prefixes.set(key, out);
    return out;
  };

  /** 交易日 entries[i] 裡，從它的開頭算第 k 根分 K（每段時段從開盤起切）。 */
  const minuteBucket = (e: Entry, k: number, n: number): { start: number; end: number } => {
    let offset = e.start;
    for (const s of e.sessions) {
      const len = sessionMinutes(s);
      const c = Math.ceil(len / n - 1e-9);
      if (k < c) return { start: offset + k * n, end: Math.min(offset + (k + 1) * n, offset + len) };
      k -= c;
      offset += len;
    }
    throw new RangeError('那一天沒有這一根');
  };
  /** 週、月：從那一期第一個交易日 first 開盤，到同一期最後一個交易日收盤。 */
  const periodBucket = (first: TradingDay, unit: 'w' | 'mo'): { start: number; end: number } => {
    const key = periodKey(first, unit);
    slot(addDays(first, 31)); // 確定這一期的最後一天在 entries 裡（只往後長，位置不變）
    const i = slot(first);
    let end = entries[i]!.start + entries[i]!.total;
    for (let j = i + 1; periodKey(entries[j]!.day, unit) === key; j++) {
      if (isTrading(entries[j]!)) end = entries[j]!.start + entries[j]!.total;
    }
    return { start: entries[i]!.start, end };
  };

  const bucketAtMinutes = (unit: BucketUnit, m: number): Bucket => {
    if (!Number.isFinite(m)) throw new RangeError('分鐘數要是有限的數字');
    const e = entryAfter(m);
    const i = slot(e.day);
    const p = prefix(unit);
    switch (unit.kind) {
      case 'd': return { index: p.before[i]!, start: e.start, end: e.start + e.total };
      case 'm': {
        let offset = e.start;
        let k = 0;
        for (const s of e.sessions) {
          const len = sessionMinutes(s);
          if (m < offset + len) {
            const j = Math.floor(Math.max(0, m - offset) / unit.minutes);
            const start = offset + j * unit.minutes;
            return { index: p.before[i]! + k + j, start, end: Math.min(start + unit.minutes, offset + len) };
          }
          k += Math.ceil(len / unit.minutes - 1e-9);
          offset += len;
        }
        throw new RangeError('那一天沒有這一刻');
      }
      default: {
        // 往前找這一期的第一個交易日（count 是 1 的那一天）
        // （先 slot 再 prefix：slot 可能讓 entries 往前長，prefix 要照長過的算）
        const counted = (day: TradingDay) => { const k = slot(day); return prefix(unit).counts[k]! > 0; };
        let day = e.day;
        for (let guard = 0; guard < 32 && !counted(day); guard++) day = addDays(day, -1);
        const span = periodBucket(day, unit.kind);
        const k = slot(day);
        return { index: prefix(unit).before[k]!, ...span };
      }
    }
  };

  const bucketOf = (unit: BucketUnit, t: Micros): Bucket => bucketAtMinutes(unit, minutesAt(t));

  const bucketAt = (unit: BucketUnit, index: number): Bucket => {
    if (!Number.isInteger(index)) throw new RangeError('第幾根要是整數');
    for (let guard = 0; guard < 64; guard++) {
      const p = prefix(unit);
      const n = entries.length;
      if (p.before[0]! > index) { ensure(lo - Math.max(32, n)); continue; }
      if (p.before[n - 1]! + p.counts[n - 1]! <= index) { ensure(lo + n - 1 + Math.max(32, n)); continue; }
      let a = 0;
      let b = n - 1;
      while (a < b) {
        const mid = (a + b) >> 1;
        if (p.before[mid]! + p.counts[mid]! > index) b = mid;
        else a = mid + 1;
      }
      const e = entries[a]!;
      if (unit.kind === 'd') return { index, start: e.start, end: e.start + e.total };
      if (unit.kind === 'm') return { index, ...minuteBucket(e, index - p.before[a]!, unit.minutes) };
      return { index, ...periodBucket(e.day, unit.kind) };
    }
    throw new RangeError('第幾根超出範圍');
  };

  return {
    schedule,
    minutesAt,
    timeAt,
    tradingDayOf,
    day(day) {
      const e = entry(day);
      return { start: e.start, total: e.total, sessions: e.sessions };
    },
    bucketOf,
    bucketAtMinutes,
    bucketAt,
  };
}
