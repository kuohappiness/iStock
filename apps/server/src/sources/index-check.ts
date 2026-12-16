// 大盤指數第 3 段（docs/tasks/market-index.md）：盤中核對指數推播（quote_idx）。伺服器一直留著今天收到的指數推播（只留幾個欄位、有上限），
// 管理指令 index-check 拿它和來源的歷史 1 分 K、快照、核心即時合成的 1 分 K 比，只回個數、比例、時間與單位的判斷，不回點數、量與金額：
// - 每檔幾筆、各時段幾筆（08:30 前、08:30～09:00 試撮、盤中、13:30 後）、第一筆與最後一筆的時間、時間文字的寫法（數字換成 9）、
//   收到比來源晚多少、兩筆之間隔多久、比收到早 30 秒以上的（訂上時補送的舊的）幾筆、別天的幾筆。
// - 量與金額：哪個是累計（VolSum、AmountSum 一路不減的比例；這一筆的 Volume、Amount 等於累計的差的比例）、是 0 的比例；
//   最後一筆的累計是 10 的幾次方，照台股一天的量與成交金額的範圍猜單位（股、張、百萬股；元、千元、百萬元、億元）。
// - 和快照、歷史 1 分 K 的合計比：最後一筆的累計 ÷ 快照的累計、÷ 歷史 K 的合計，回 10 的幾次方（0 是同一個單位）與差不到 1% 沒有。
// - 每一分鐘：推播的開高低收和歷史 K 對得上幾根（照「歷史 K 標在結束」與「標在開始」兩種算，看哪種對）；那一分鐘累計的差和歷史 K 的量、
//   金額差不到 1% 的幾根、比值的中位數是 10 的幾次方。核心即時合成的 1 分 K 和歷史 K 的開高低收對得上幾根（量與金額是 0 的幾根）。
// - 歷史 K 有幾根、13:30 之後的幾根、量與金額是 0 的比例；快照的量與金額是不是 0。
import { localParts, localTextToMicros, MICROS_PER_MINUTE, MICROS_PER_SECOND } from '@istock/model';
import type { Bar, InstrumentId, Micros, Snapshot } from '@istock/model';

/** 一天最多留幾筆（兩檔大約 5 秒一筆，一天 7 千筆上下；一筆只留幾個短欄位，上限時約 2 MB）。 */
export const INDEX_CAPTURE_LIMIT = 20_000;
const EVENT = 'quote_idx';
/** 留下來的欄位：文字最多 40 個字，其他型別只留數字。 */
const KEEP = ['Date', 'Time', 'Open', 'High', 'Low', 'Close', 'Volume', 'VolSum', 'Amount', 'AmountSum'] as const;
type Kept = Partial<Record<typeof KEEP[number], string | number>>;
interface Captured { r: Micros; code: string; v: Kept }
const NAME = /^[A-Za-z][\w]{0,39}$/;

export interface IndexCapture {
  /** 轉接器收到的原始推播（不是 quote_idx、不是要的代號的不留）；received 是收到的時間。 */
  add(event: { event: string; data: string }, received: Micros): void;
  /** 今天留下來的。 */
  read(): CaptureState;
}
export interface CaptureState {
  day: string | undefined;
  /** 今天第一筆留下來的時間。 */
  since: Micros | undefined;
  events: readonly Captured[];
  /** 超過上限沒留的、看不懂的。 */
  dropped: number;
  bad: number;
  /** 欄位名稱 → 型別 → 筆數（名稱像識別字的才算；最多 80 種）。 */
  fields: Record<string, Record<string, number>>;
}

export function createIndexCapture(codes: readonly string[], limit = INDEX_CAPTURE_LIMIT): IndexCapture {
  const wanted = new Set(codes);
  let state: CaptureState & { events: Captured[] } = { day: undefined, since: undefined, events: [], dropped: 0, bad: 0, fields: {} };
  return {
    add(event, received) {
      if (event.event !== EVENT) return;
      const day = localParts(received, 'TWSE').day;
      if (day !== state.day) state = { day, since: undefined, events: [], dropped: 0, bad: 0, fields: {} };
      let value: unknown;
      try { value = JSON.parse(event.data); } catch { state.bad++; return; }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) { state.bad++; return; }
      const record = value as Record<string, unknown>;
      if (typeof record.code !== 'string' || !wanted.has(record.code)) return;
      for (const [name, v] of Object.entries(record)) {
        const key = NAME.test(name) ? name : '（名稱看不懂）';
        if (!(key in state.fields) && Object.keys(state.fields).length >= 80) continue;
        const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
        const types = (state.fields[key] ??= {});
        types[type] = (types[type] ?? 0) + 1;
      }
      if (state.events.length >= limit) { state.dropped++; return; }
      const kept: Kept = {};
      for (const name of KEEP) {
        const v = record[name];
        if (typeof v === 'number' && Number.isFinite(v)) kept[name] = v;
        else if (typeof v === 'string' && v.length <= 40) kept[name] = v;
      }
      state.since ??= received;
      state.events.push({ r: received, code: record.code, v: kept });
    },
    read: () => state,
  };
}

// ── 核對 ─────────────────────────────────────────────────────────────

export interface IndexCheckDeps {
  now: Micros;
  /** 要看的指數：永豐的代號與標準代號。 */
  indexes: readonly { code: string; instrument: InstrumentId }[];
  /** 轉接器現在訂著的指數（永豐的代號）。 */
  subscribed: ReadonlySet<string>;
  /** 來源今天的歷史 1 分 K（轉接器換好的）；查不到是 undefined。 */
  history(instrument: InstrumentId): Promise<readonly Bar[] | undefined>;
  /** 來源這幾檔的快照；查不到是 undefined。 */
  snapshots(instruments: readonly InstrumentId[]): Promise<readonly Snapshot[] | undefined>;
  /** 核心今天即時合成的 1 分 K。 */
  liveBars(instrument: InstrumentId): readonly Bar[];
}

/** 每一分鐘的比對：compared 是比了幾根，其他是對得上幾根。 */
export interface MinuteMatch {
  compared: number; open: number; high: number; low: number; close: number;
  /** 那一分鐘累計的差和歷史 K 差不到 1% 的根數（兩邊都是 0 也算）、比值的中位數是 10 的幾次方（四捨五入到 0.1）。 */
  volume: number; volumeRatioLog10: number | null;
  amount: number; amountRatioLog10: number | null;
}

export interface IndexCheckEntry {
  instrument: InstrumentId;
  subscribed: boolean;
  events: number;
  byPhase: { before0830: number; trial: number; session: number; after1330: number };
  first: string | null; last: string | null;
  timeShapes: Record<string, number>; dateShapes: Record<string, number>;
  /** 收到比來源的時間晚多少（毫秒）。 */
  delayMs: { median: number; p95: number } | null;
  /** 兩筆之間隔多久（秒，照來源的時間）。 */
  gapSec: { median: number; max: number } | null;
  /** 比收到早 30 秒以上的（訂上時補送的舊的）、別天的、時間看不懂的。 */
  oldOnArrival: number; otherDay: number; badTime: number;
  /** 欄位的型別（只看留下來的那幾個）。 */
  types: Record<string, Record<string, number>>;
  cumulative: {
    volSumNonDecreasing: number | null; volumeIsVolSumStep: number | null;
    amountSumNonDecreasing: number | null; amountIsAmountSumStep: number | null;
    zero: { Volume: number | null; VolSum: number | null; Amount: number | null; AmountSum: number | null };
  };
  /** 最後一筆的累計：10 的幾次方與猜的單位（可能不只一個）。 */
  scale: { volSumLog10: number | null; volumeUnits: string[]; amountSumLog10: number | null; amountUnits: string[] };
  snapshot: { ok: boolean; volumeZero?: boolean; hasTurnover?: boolean; volSumVsSnapshotLog10?: number | null; volSumWithin1pct?: boolean; amountSumVsSnapshotLog10?: number | null; amountSumWithin1pct?: boolean };
  history: {
    ok: boolean; bars?: number; first?: string; last?: string; after1330?: number; volumeZero?: number | null; turnoverMissing?: number | null;
    volSumVsSumLog10?: number | null; volSumWithin1pct?: boolean; amountSumVsSumLog10?: number | null; amountSumWithin1pct?: boolean;
    /** 照「歷史 K 標在結束（轉接器現在的算法）」與「標在開始」各比一次。 */
    stream?: { labelEnd: MinuteMatch; labelStart: MinuteMatch };
    /** 核心即時合成的 1 分 K 和歷史 K。 */
    live?: { bars: number; compared: number; open: number; high: number; low: number; close: number; volumeZero: number; turnoverZero: number };
  };
}

export interface IndexCheck {
  /** 今天第一筆留下來的時間（伺服器重開過的話是重開之後）。 */
  since: string | null;
  events: number; dropped: number; bad: number;
  /** 推播所有的欄位名稱與型別（第 0 段只讀過名稱）。 */
  fields: Record<string, Record<string, number>>;
  indexes: Record<string, IndexCheckEntry>;
}

const hhmmss = (ts: Micros): string => {
  const s = Math.floor(localParts(ts, 'TWSE').microsOfDay / MICROS_PER_SECOND);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const minuteOfDay = (ts: Micros) => Math.floor(localParts(ts, 'TWSE').microsOfDay / MICROS_PER_MINUTE);
const shape = (v: unknown) => (typeof v === 'string' ? v.replace(/\d/g, '9').slice(0, 30) : `（${typeof v}）`);
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
/** 指數的價格換成核心的整數（兩位小數）。 */
const price = (v: unknown): number | undefined => { const n = num(v); return n === undefined ? undefined : Math.round(n * 100); };
const quantile = (sorted: readonly number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
const ratio = (hit: number, n: number) => (n === 0 ? null : Math.round((hit / n) * 1000) / 1000);
const log10Of = (x: number | undefined) => (x === undefined || !(x > 0) ? null : Math.round(Math.log10(x)));
/** a ÷ b 是 10 的幾次方（四捨五入到 0.1）；有一邊不是正數是 null。 */
const ratioLog10 = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined || !(a > 0) || !(b > 0) ? null : Math.round(Math.log10(a / b) * 10) / 10);
const within1pct = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && (a === b || (b !== 0 && Math.abs(a / b - 1) < 0.01));

/**
 * 台股一天的量與成交金額大約的範圍（照市場的規模，寬鬆的）：最後一筆的累計換成股、元之後落在範圍裡的單位都列出來。
 * 盤中早一點跑的會偏小，收盤後跑最準。
 */
const RANGES: Record<string, { volume: [number, number]; amount: [number, number] }> = {
  IX0001: { volume: [1e9, 5e10], amount: [1e10, 5e12] },
  IX0043: { volume: [1e8, 1e10], amount: [1e9, 1e12] },
};
const VOLUME_UNITS: [string, number][] = [['股', 1], ['張', 1e3], ['百萬股', 1e6]];
const AMOUNT_UNITS: [string, number][] = [['元', 1], ['千元', 1e3], ['百萬元', 1e6], ['億元', 1e8]];
const unitsOf = (x: number | undefined, range: [number, number] | undefined, table: [string, number][]) =>
  x === undefined || !(x > 0) || !range ? [] : table.filter(([, k]) => x * k >= range[0] && x * k <= range[1]).map(([name]) => name);

interface Point { ts: Micros; r: Micros; v: Kept }

function minuteMatch(points: readonly Point[], bars: readonly Bar[], shift: number): MinuteMatch {
  const out: MinuteMatch = { compared: 0, open: 0, high: 0, low: 0, close: 0, volume: 0, volumeRatioLog10: null, amount: 0, amountRatioLog10: null };
  const volumeRatios: number[] = [];
  const amountRatios: number[] = [];
  let j = 0;
  for (const bar of bars) {
    const from = bar.start + shift;
    const to = from + MICROS_PER_MINUTE;
    while (j < points.length && points[j]!.ts < from) j++;
    const before = j > 0 ? points[j - 1] : undefined;
    let k = j;
    while (k < points.length && points[k]!.ts < to) k++;
    const inside = points.slice(j, k);
    if (inside.length === 0) continue;
    out.compared++;
    const prices = inside.map((p) => price(p.v.Close)).filter((p): p is number => p !== undefined);
    if (prices.length && prices[0] === bar.open) out.open++;
    if (prices.length && Math.max(...prices) === bar.high) out.high++;
    if (prices.length && Math.min(...prices) === bar.low) out.low++;
    if (prices.length && prices.at(-1) === bar.close) out.close++;
    if (before) {
      const last = inside.at(-1)!;
      const dv = (num(last.v.VolSum) ?? NaN) - (num(before.v.VolSum) ?? NaN);
      const da = (num(last.v.AmountSum) ?? NaN) - (num(before.v.AmountSum) ?? NaN);
      if (Number.isFinite(dv)) { if (within1pct(dv, bar.volume)) out.volume++; if (dv > 0 && bar.volume > 0) volumeRatios.push(Math.log10(dv / bar.volume)); }
      if (Number.isFinite(da)) {
        const turnover = bar.turnover ?? 0;
        if (within1pct(da, turnover)) out.amount++;
        if (da > 0 && turnover > 0) amountRatios.push(Math.log10(da / turnover));
      }
    }
  }
  const median = (xs: number[]) => (xs.length === 0 ? null : Math.round(quantile([...xs].sort((a, b) => a - b), 0.5) * 10) / 10);
  out.volumeRatioLog10 = median(volumeRatios);
  out.amountRatioLog10 = median(amountRatios);
  return out;
}

export async function checkIndexes(state: CaptureState, deps: IndexCheckDeps): Promise<IndexCheck> {
  const today = localParts(deps.now, 'TWSE').day;
  const fresh = state.day === today;
  const indexes: Record<string, IndexCheckEntry> = {};
  const snapshots = await deps.snapshots(deps.indexes.map((i) => i.instrument)).catch(() => undefined);
  for (const { code, instrument } of deps.indexes) {
    const own = fresh ? state.events.filter((e) => e.code === code) : [];
    const types: Record<string, Record<string, number>> = {};
    const timeShapes: Record<string, number> = {};
    const dateShapes: Record<string, number> = {};
    const byPhase = { before0830: 0, trial: 0, session: 0, after1330: 0 };
    let otherDay = 0;
    let badTime = 0;
    let oldOnArrival = 0;
    const delays: number[] = [];
    const points: Point[] = [];
    for (const e of own) {
      for (const [name, v] of Object.entries(e.v)) { const t = (types[name] ??= {}); t[typeof v] = (t[typeof v] ?? 0) + 1; }
      timeShapes[shape(e.v.Time)] = (timeShapes[shape(e.v.Time)] ?? 0) + 1;
      dateShapes[shape(e.v.Date)] = (dateShapes[shape(e.v.Date)] ?? 0) + 1;
      let ts: Micros | undefined;
      try { ts = typeof e.v.Date === 'string' && typeof e.v.Time === 'string' ? localTextToMicros(`${e.v.Date.replaceAll('/', '-')} ${e.v.Time}`, 'TWSE') : undefined; } catch { ts = undefined; }
      if (ts === undefined) { badTime++; continue; }
      if (localParts(ts, 'TWSE').day !== today) { otherDay++; continue; }
      const m = minuteOfDay(ts);
      if (m < 8 * 60 + 30) byPhase.before0830++; else if (m < 9 * 60) byPhase.trial++; else if (m < 13 * 60 + 30) byPhase.session++; else byPhase.after1330++;
      const delay = (e.r - ts) / 1000;
      if (delay > 30_000) oldOnArrival++;
      delays.push(delay);
      points.push({ ts, r: e.r, v: e.v });
    }
    points.sort((a, b) => a.ts - b.ts);
    const gaps = points.slice(1).map((p, i) => (p.ts - points[i]!.ts) / MICROS_PER_SECOND).sort((a, b) => a - b);
    const sortedDelays = [...delays].sort((a, b) => a - b);
    // 累計與這一筆：照來源的時間排好之後一筆一筆看
    let volMono = 0; let volStep = 0; let amtMono = 0; let amtStep = 0; let volPairs = 0; let amtPairs = 0;
    const zeros = { Volume: [0, 0], VolSum: [0, 0], Amount: [0, 0], AmountSum: [0, 0] } as Record<'Volume' | 'VolSum' | 'Amount' | 'AmountSum', [number, number]>;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!.v;
      for (const f of ['Volume', 'VolSum', 'Amount', 'AmountSum'] as const) { const n = num(p[f]); if (n !== undefined) { zeros[f][1]++; if (n === 0) zeros[f][0]++; } }
      if (i === 0) continue;
      const q = points[i - 1]!.v;
      const vs = num(p.VolSum); const vq = num(q.VolSum); const v = num(p.Volume);
      if (vs !== undefined && vq !== undefined) {
        volPairs++;
        if (vs >= vq) volMono++;
        if (v !== undefined && within1pct(v, vs - vq)) volStep++;
      }
      const as = num(p.AmountSum); const aq = num(q.AmountSum); const a = num(p.Amount);
      if (as !== undefined && aq !== undefined) {
        amtPairs++;
        if (as >= aq) amtMono++;
        if (a !== undefined && within1pct(a, as - aq)) amtStep++;
      }
    }
    const last = points.at(-1)?.v;
    const lastVol = num(last?.VolSum);
    const lastAmt = num(last?.AmountSum);
    const snap = snapshots?.find((s) => s.instrument === instrument);
    const entry: IndexCheckEntry = {
      instrument, subscribed: deps.subscribed.has(code), events: own.length, byPhase,
      first: points.length ? hhmmss(points[0]!.ts) : null, last: points.length ? hhmmss(points.at(-1)!.ts) : null,
      timeShapes, dateShapes,
      delayMs: sortedDelays.length ? { median: Math.round(quantile(sortedDelays, 0.5)), p95: Math.round(quantile(sortedDelays, 0.95)) } : null,
      gapSec: gaps.length ? { median: Math.round(quantile(gaps, 0.5) * 10) / 10, max: Math.round(gaps.at(-1)! * 10) / 10 } : null,
      oldOnArrival, otherDay, badTime, types,
      cumulative: {
        volSumNonDecreasing: ratio(volMono, volPairs), volumeIsVolSumStep: ratio(volStep, volPairs),
        amountSumNonDecreasing: ratio(amtMono, amtPairs), amountIsAmountSumStep: ratio(amtStep, amtPairs),
        zero: { Volume: ratio(...zeros.Volume), VolSum: ratio(...zeros.VolSum), Amount: ratio(...zeros.Amount), AmountSum: ratio(...zeros.AmountSum) },
      },
      scale: {
        volSumLog10: log10Of(lastVol), volumeUnits: unitsOf(lastVol, RANGES[code]?.volume, VOLUME_UNITS),
        amountSumLog10: log10Of(lastAmt), amountUnits: unitsOf(lastAmt, RANGES[code]?.amount, AMOUNT_UNITS),
      },
      snapshot: snap ? {
        ok: true, volumeZero: snap.volume === 0, hasTurnover: snap.turnover !== undefined,
        volSumVsSnapshotLog10: ratioLog10(lastVol, snap.volume), volSumWithin1pct: within1pct(lastVol, snap.volume),
        amountSumVsSnapshotLog10: ratioLog10(lastAmt, snap.turnover), amountSumWithin1pct: within1pct(lastAmt, snap.turnover),
      } : { ok: false },
      history: { ok: false },
    };
    const bars = await deps.history(instrument).catch(() => undefined);
    if (bars) {
      const todays = bars.filter((b) => b.tradingDay === today).sort((a, b) => a.start - b.start);
      const sumVol = todays.reduce((s, b) => s + b.volume, 0);
      const sumAmt = todays.reduce((s, b) => s + (b.turnover ?? 0), 0);
      const live = deps.liveBars(instrument);
      const byStart = new Map(todays.map((b) => [b.start, b]));
      const liveMatch = { bars: live.length, compared: 0, open: 0, high: 0, low: 0, close: 0, volumeZero: 0, turnoverZero: 0 };
      for (const b of live) {
        if (b.volume === 0) liveMatch.volumeZero++;
        if (!b.turnover) liveMatch.turnoverZero++;
        const h = byStart.get(b.start);
        if (!h) continue;
        liveMatch.compared++;
        if (h.open === b.open) liveMatch.open++;
        if (h.high === b.high) liveMatch.high++;
        if (h.low === b.low) liveMatch.low++;
        if (h.close === b.close) liveMatch.close++;
      }
      entry.history = {
        ok: true, bars: todays.length,
        ...(todays.length ? { first: hhmmss(todays[0]!.start + MICROS_PER_MINUTE), last: hhmmss(todays.at(-1)!.start + MICROS_PER_MINUTE) } : {}),
        after1330: todays.filter((b) => minuteOfDay(b.start) >= 13 * 60 + 30).length,
        volumeZero: ratio(todays.filter((b) => b.volume === 0).length, todays.length),
        turnoverMissing: ratio(todays.filter((b) => !b.turnover).length, todays.length),
        volSumVsSumLog10: ratioLog10(lastVol, sumVol), volSumWithin1pct: within1pct(lastVol, sumVol),
        amountSumVsSumLog10: ratioLog10(lastAmt, sumAmt), amountSumWithin1pct: within1pct(lastAmt, sumAmt),
        stream: { labelEnd: minuteMatch(points, todays, 0), labelStart: minuteMatch(points, todays, MICROS_PER_MINUTE) },
        live: liveMatch,
      };
    }
    indexes[code] = entry;
  }
  return {
    since: fresh && state.since !== undefined ? hhmmss(state.since) : null,
    events: fresh ? state.events.length : 0, dropped: fresh ? state.dropped : 0, bad: fresh ? state.bad : 0,
    fields: fresh ? state.fields : {}, indexes,
  };
}
