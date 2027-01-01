// 行情的底：交易日曆、每一檔每天的收盤（沒成交的沿用前一天）、公司行動、含息的大盤。
import type { AnalysisInput, ShareEvent } from './types.ts';

export interface Calendar {
  days: readonly string[];
  /** 剛好是這個交易日的位置；不是交易日回 -1。 */
  at(day: string): number;
  /** 這天或之後的第一個交易日；沒有回 days.length。 */
  onOrAfter(day: string): number;
  /** 這天或之前的最後一個交易日；沒有回 -1。 */
  onOrBefore(day: string): number;
}
export function calendar(days: readonly string[]): Calendar {
  const index = new Map(days.map((day, i) => [day, i]));
  if (index.size !== days.length || days.some((day, i) => i > 0 && day <= days[i - 1]!)) throw new RangeError('交易日曆要照先後、不重複');
  const onOrAfter = (day: string): number => {
    let lo = 0;
    let hi = days.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (days[mid]! < day) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return { days, at: (day) => index.get(day) ?? -1, onOrAfter, onOrBefore: (day) => (index.has(day) ? index.get(day)! : onOrAfter(day) - 1) };
}
export const calendarDays = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export interface Event { at: number; day: string; cash: number | null; stock: number | null; ratio: number | null; refund: number | null; rightsIssue: boolean; reference: number | undefined; payDay: string | null }
export interface Instrument {
  /** 每個交易日的收盤，沒成交的沿用前一天、遇到公司行動用參考價；還沒有任何收盤的那幾天是 NaN（只在這裡面用，不會流出去）。 */
  price: Float64Array;
  /** 那天真的有收盤。 */
  traded: Uint8Array;
  /** 那天的最高、最低；沒給的是 NaN。 */
  high: Float64Array;
  low: Float64Array;
  /** 日曆裡的全部，含 last 之後的：把後來的股數換回當時的要用。 */
  events: readonly Event[];
  /** 日曆開始以前的（at 是 -1）：只給成本殖利率用。 */
  earlier: readonly Event[];
  hasPrice: boolean;
}

/** 沒寫是沒有這回事；不合理的數字當成拿不到。 */
const amountOf = (value: number | null | undefined, none: number): number | null => (value === undefined ? none : value !== null && Number.isFinite(value) && value >= 0 ? value : null);
function eventsOf(list: readonly ShareEvent[], cal: Calendar): Event[] {
  const byDay = new Map<number | string, Event>();
  for (const e of list) {
    if (!cal.days.length) continue;
    const at = e.day < cal.days[0]! ? -1 : cal.onOrAfter(e.day);
    if (at >= cal.days.length) continue;
    const key = at < 0 ? e.day : at;
    const next: Event = { at, day: e.day, cash: amountOf(e.cash, 0), stock: amountOf(e.stock, 0), ratio: amountOf(e.ratio, 1) || null, refund: amountOf(e.refund, 0), rightsIssue: e.rightsIssue ?? false, reference: e.reference, payDay: e.payDay ?? null };
    const same = byDay.get(key);
    if (!same) { byDay.set(key, next); continue; }
    // 不同的兩種（例如休市順延到同一天）合在一起；同一天、一模一樣的當成一筆；其他寫兩次的分不出誰對，當成拿不到。
    const add = (a: number | null, b: number | null, none: number): number | null => (a === null || b === null ? null : a === none ? b : b === none || (a === b && e.day === same.day) ? a : null);
    byDay.set(key, { ...same, cash: add(same.cash, next.cash, 0), stock: add(same.stock, next.stock, 0), ratio: add(same.ratio, next.ratio, 1), refund: add(same.refund, next.refund, 0), rightsIssue: same.rightsIssue || next.rightsIssue, reference: next.reference ?? same.reference, payDay: same.payDay ?? next.payDay });
  }
  return [...byDay.values()].sort((a, b) => a.at - b.at || (a.day < b.day ? -1 : 1));
}

export interface Market {
  cal: Calendar;
  /** 算到哪一天。 */
  last: number;
  of(instrument: string): Instrument;
  /** 含息的大盤；第一筆以前、最後一筆以後是 NaN，中間缺的那天沿用前一天。 */
  index: Float64Array;
}
export function market(input: Pick<AnalysisInput, 'days' | 'through' | 'bars' | 'events' | 'index'>): Market {
  const cal = calendar(input.days);
  const last = cal.onOrBefore(input.through);
  const byInstrument = new Map<string, ShareEvent[]>();
  for (const e of input.events) { const list = byInstrument.get(e.instrument); if (list) list.push(e); else byInstrument.set(e.instrument, [e]); }
  const cache = new Map<string, Instrument>();
  const of = (instrument: string): Instrument => {
    const cached = cache.get(instrument);
    if (cached) return cached;
    const all = eventsOf(byInstrument.get(instrument) ?? [], cal);
    const events = all.filter((e) => e.at >= 0);
    const size = Math.max(0, last + 1);
    const [price, high, low] = [new Float64Array(size).fill(Number.NaN), new Float64Array(size).fill(Number.NaN), new Float64Array(size).fill(Number.NaN)];
    const traded = new Uint8Array(size);
    let before = Number.NaN;
    for (const b of input.bars.get(instrument) ?? []) {
      if (!(b.close > 0) || !Number.isFinite(b.close)) continue;
      const at = cal.at(b.day);
      if (at >= 0 && at <= last) { price[at] = b.close; high[at] = b.high ?? Number.NaN; low[at] = b.low ?? Number.NaN; traded[at] = 1; }
      else if (cal.days.length && b.day < cal.days[0]!) before = b.close;
    }
    const byAt = new Map(events.map((e) => [e.at, e]));
    let now = before;
    for (let i = 0; i < price.length; i++) {
      const e = byAt.get(i);
      if (traded[i]) now = price[i]!; else if (e?.reference !== undefined && e.reference > 0) now = e.reference;
      // 沒給參考價的自己算，不然股數變了、價格沒變，市值會多出好幾倍。數字拿不到的那幾批本來就移到只有總數的那一塊。
      else if (e && e.cash !== null && e.stock !== null && e.ratio !== null && e.refund !== null) now = Math.max(0, now - e.cash - e.refund) / (e.ratio + e.stock);
      price[i] = now;
    }
    const made: Instrument = { price, traded, high, low, events, earlier: all.filter((e) => e.at < 0), hasPrice: traded.includes(1) };
    cache.set(instrument, made);
    return made;
  };
  // 一次全部排好：之後不再讀 bars，給的人可以馬上放掉。
  for (const id of input.bars.keys()) of(id);
  const index = new Float64Array(Math.max(0, last + 1)).fill(Number.NaN);
  for (const p of input.index) { const at = cal.at(p.day); if (at >= 0 && at <= last && p.value > 0) index[at] = p.value; }
  const newest = index.findLastIndex((v) => !Number.isNaN(v));
  for (let i = 1; i < newest; i++) if (Number.isNaN(index[i]!)) index[i] = index[i - 1]!;
  return { cal, last, of, index };
}
