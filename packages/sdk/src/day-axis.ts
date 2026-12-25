// 一個交易日的盤中軸（docs/tasks/taifex-futures.md 第 4 段）：今日走勢、走勢簡圖、頂端指數、K 線旁邊今天那一塊共用。
// 時段照市場模組的說明書：好幾段的（期貨的夜盤、日盤）接成一條，中間沒開的時間不佔位置。
// 整點寫的是畫面用的時區（說明書的 displayTimeZone，美股寫台北時間）；位置照市場自己的時區排，只有整點落在哪裡跟著時差移。
// 只看當地的時刻、不看日期：臨時休市時夜盤會改算進別的交易日（標在伺服器上，裝置的規則表不知道），圖上的位置照樣對。
import { marketDays, marketOf, MICROS_PER_MINUTE, parseInstrumentId } from '@istock/model';
import type { InstrumentId, Market, Micros, SessionTimes, TradingDay } from '@istock/model';

/** 軸上的一段。 */
export interface AxisSession {
  readonly id: string;
  /** 畫面上的名稱（夜盤、日盤）；一天只有一段的市場沒有。 */
  readonly title: string | undefined;
  /** 盤外的那一段（美股的夜盤、盤前、盤後）；其他的沒有這一欄。 */
  readonly extended?: true;
  /** 從軸上第幾分鐘開始、多長。 */
  readonly offset: number;
  readonly length: number;
}

/** 軸上的一個整點：第幾分鐘、幾點（0～23，畫面用的時區）、在第幾段。 */
export interface AxisHour { readonly m: number; readonly hour: number; readonly session: number }

export interface DayAxis {
  /** 整天幾分鐘（台股 270，期貨 1140）。 */
  readonly total: number;
  readonly sessions: readonly AxisSession[];
  /** 每一段裡的整點。 */
  readonly hours: readonly AxisHour[];
  /**
   * 時間點 → 軸上第幾分鐘。收盤之後照樣往後數，畫不畫由用的人決定；不是最後一段的，收盤後才到的成交算在那一段的最後一分鐘。
   * 只有一段的市場開盤前是負的；有好幾段的，不在任何一段裡（開盤前、兩段中間）是 -1。
   */
  minuteOf(ts: Micros): number;
}

const DAY = 1440;

/** shifts：每一段畫面用的時區比市場的時區快幾分鐘（沒有 displayTimeZone 的都是 0）。 */
function build(rules: readonly SessionTimes[], shifts: readonly number[], offsetAt: (ts: Micros) => number): DayAxis {
  let total = 0;
  const parts = rules.map((s) => {
    const part = { id: s.id, title: s.title, ...(s.extended ? { extended: true as const } : {}), offset: total, length: s.close - s.open, open: s.open, late: s.lateUntil - s.open };
    total += part.length;
    return part;
  });
  const hours = parts.flatMap((p, session) => {
    const list: AxisHour[] = [];
    const open = p.open + shifts[session]!;
    for (let at = Math.ceil(open / 60) * 60; at < open + p.length; at += 60) list.push({ m: p.offset + at - open, hour: (((at / 60) % 24) + 24) % 24, session });
    return list;
  });
  const clock = (ts: Micros) => (((Math.floor(ts / MICROS_PER_MINUTE) + offsetAt(ts)) % DAY) + DAY) % DAY;
  const only = parts.length === 1 ? parts[0]! : undefined;
  return {
    total,
    sessions: parts.map(({ open: _open, late: _late, ...session }) => session),
    hours,
    minuteOf: only ? (ts) => clock(ts) - only.open : (ts) => {
      const at = clock(ts);
      for (const [i, p] of parts.entries()) {
        const m = (at - p.open + DAY) % DAY;
        if (m < p.length) return p.offset + m;
        if (m < p.late) return i < parts.length - 1 ? p.offset + p.length - 1 : p.offset + m;
      }
      return -1;
    },
  };
}

const known = new WeakMap<Market, Map<string, DayAxis>>();

/**
 * 每一段畫面用的時區比市場的時區快幾分鐘：照那一天那一段開盤時的時差（美股的台北整點冬天和夏天差一小時）。
 * 沒給是哪一天的照現在的時差：位置與總長不受影響，只有整點的字可能差一小時，知道是哪一天之後就對。
 */
function shiftsOf(market: Market, rules: readonly SessionTimes[], venue: string, day: TradingDay | undefined): readonly number[] {
  const shiftAt = (ts: Micros) => market.displayOffsetAt(ts) - market.offsetAt(ts);
  if (day !== undefined) return marketDays(venue).sessions(day).map((s) => shiftAt(s.start));
  const now = shiftAt(Date.now() * 1000);
  return rules.map(() => now);
}

/** 這一檔的盤中軸；day 是哪個交易日（說明書寫了那一天時段不一樣的照那一天，不給就照平常的）。一樣的軸回同一個物件。 */
export function dayAxis(instrument: InstrumentId, day?: TradingDay): DayAxis {
  const { venue } = parseInstrumentId(instrument);
  const market = marketOf(venue);
  let axes = known.get(market);
  if (!axes) known.set(market, (axes = new Map()));
  const special = day === undefined ? undefined : market.exceptions.get(day);
  const rules = special ?? market.sessions;
  const shifts = market.rules.displayTimeZone === undefined ? undefined : shiftsOf(market, rules, venue, day);
  const key = `${special ? day! : ''}${shifts ? `|${shifts.join()}` : ''}`;
  let axis = axes.get(key);
  if (!axis) axes.set(key, (axis = build(rules, shifts ?? rules.map(() => 0), (ts) => market.offsetAt(ts))));
  return axis;
}

/** 整點的字隔幾個小時寫一個（挑放得下的最小的）。 */
const STEPS = [1, 2, 3, 4, 6];

/**
 * 哪幾個整點寫字：字和字至少隔 gap 像素，每一段的第一個整點一定寫（各段各自從頭數）；
 * 前一段的最後一個太靠近下一段的第一個就不寫。都放不下時用最寬的間隔。steps 是可以選的間隔。
 */
export function hourLabels(axis: DayAxis, xOf: (minute: number) => number, gap: number, steps: readonly number[] = STEPS): ReadonlySet<AxisHour> {
  const step = steps.find((n) => xOf(60 * n) - xOf(0) >= gap) ?? steps.at(-1)!;
  const shown = new Set<AxisHour>();
  axis.sessions.forEach((_, session) => {
    const next = axis.hours.find((h) => h.session === session + 1);
    axis.hours.filter((h) => h.session === session).forEach((h, i) => {
      if (i % step === 0 && (i === 0 || !next || xOf(next.m) - xOf(h.m) >= gap)) shown.add(h);
    });
  });
  return shown;
}

/** 這個市場的一天有沒有盤外的時段。 */
export const hasOutside = (axis: DayAxis): boolean => axis.sessions.some((s) => s.extended);

/** 夜盤與日盤中間的分界（軸上第幾分鐘）；一天只有一段的沒有。 */
export const sessionBreaks = (axis: DayAxis): readonly number[] => axis.sessions.slice(1).map((s) => s.offset);

export const twoDigits = (hour: number): string => String(hour).padStart(2, '0');
