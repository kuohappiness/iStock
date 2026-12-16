// 大盤指數第 3 段（docs/tasks/market-index.md）：盤中核對指數推播（quote_idx）。伺服器一直留著今天收到的指數推播（只留幾個欄位、有上限），
// 管理指令 index-check 拿它和來源的歷史 1 分 K、快照、核心即時合成的 1 分 K 比，只回個數、比例、時間與單位的判斷，不回點數、量與金額：
// - 每檔幾筆、各時段幾筆（08:30 前、08:30～09:00 試撮、盤中、13:30 後）、第一筆與最後一筆的時間、時間文字的寫法（數字換成 9、字母換成 a）、
//   收到比來源晚多少、兩筆之間隔多久、比收到早 30 秒以上的（訂上時補送的舊的）幾筆、別天的幾筆。
// - 量與金額：哪個是累計（VolSum、AmountSum 一路不減、真的有增加的比例；這一筆的 Volume、Amount 等於累計的差的比例，兩邊都是 0 的不算）、
//   是 0 的比例；最後一筆的累計有幾位數，照台股一天的量與成交金額的範圍猜單位（股、張、百萬股；元、千元、百萬元、億元），附那一筆的時間。
// - 和快照、歷史 1 分 K 的合計比：累計 ÷ 快照的累計、÷ 歷史 K 的合計，回 10 的幾次方（0 是同一個單位）、差不到 1% 沒有（原值、除掉整數次方後各一個）。
// - 每一分鐘：推播的開高低收和歷史 K 對得上幾根，四種算法各一份（歷史 K 的時間標在結束或開始 × 一分鐘含頭不含尾或不含頭含尾），看哪種對；
//   那一分鐘累計的差和歷史 K 的量、金額除掉整數次方後差不到 1% 的根數、比值的中位數是 10 的幾次方。
//   核心即時合成的 1 分 K（收完的）和歷史 K 的開高低收、量與金額對得上幾根。
// - 歷史 K 有幾根、13:30 之後的幾根、量與金額是 0 的比例；快照的量與金額是不是 0。
// 外來的字只回欄位名稱（像識別字、沒有連續 3 個數字的）與時間的寫法；數字只回個數、比例、位數、10 的次方。
import { localParts, localTextToMicros, MICROS_PER_MINUTE, MICROS_PER_SECOND } from '@istock/model';
import type { Bar, InstrumentId, Micros, Snapshot } from '@istock/model';

/** 一天最多留幾筆（兩檔大約 5 秒一筆，一天 7 千筆上下；一筆只留 7 個短欄位，上限時約 4 MB）。 */
export const INDEX_CAPTURE_LIMIT = 20_000;
const EVENT = 'quote_idx';
/** 留下來的欄位：文字最多 40 個字，其他型別只留數字。 */
const KEEP = ['Date', 'Time', 'Close', 'Volume', 'VolSum', 'Amount', 'AmountSum'] as const;
type Kept = Partial<Record<typeof KEEP[number], string | number>>;
interface Captured { r: Micros; code: string; v: Kept }
const NAME = /^(?!.*\d{3})[A-Za-z]\w{0,39}$/;
/** 沒有原型的表（欄位叫 constructor、toString 也只是一般的鍵）。 */
const table = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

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
  let state: CaptureState & { events: Captured[] } = { day: undefined, since: undefined, events: [], dropped: 0, bad: 0, fields: table() };
  return {
    add(event, received) {
      if (event.event !== EVENT) return;
      const day = localParts(received, 'TWSE').day;
      if (day !== state.day) state = { day, since: undefined, events: [], dropped: 0, bad: 0, fields: table() };
      let value: unknown;
      try { value = JSON.parse(event.data); } catch { state.bad++; return; }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) { state.bad++; return; }
      const record = value as Record<string, unknown>;
      if (typeof record.code !== 'string' || !wanted.has(record.code)) return;
      for (const [name, v] of Object.entries(record)) {
        const key = NAME.test(name) ? name : '（名稱看不懂）';
        if (!(key in state.fields) && Object.keys(state.fields).length >= 80) continue;
        const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
        const types = (state.fields[key] ??= table());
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
  /** 來源今天的歷史 1 分 K（轉接器換好的）；查不到回原因的代碼（例如 budget、failed）。 */
  history(instrument: InstrumentId): Promise<readonly Bar[] | string>;
  /** 來源這幾檔的快照；查不到是 undefined。 */
  snapshots(instruments: readonly InstrumentId[]): Promise<readonly Snapshot[] | undefined>;
  /** 核心今天即時合成的 1 分 K。 */
  liveBars(instrument: InstrumentId): readonly Bar[];
}

/** 每一分鐘的比對：compared 是比了幾根，開高低收是對得上幾根。 */
export interface MinuteMatch {
  compared: number; open: number; high: number; low: number; close: number;
  /**
   * 那一分鐘累計的差（前一筆在 2 分鐘內的才算）和歷史 K 的量、金額：有比的根數（兩邊都是 0 的不算、另外數）、
   * 除掉整數次方後差不到 1% 的根數、比值的中位數是 10 的幾次方（四捨五入到 0.1）。來源的單位很粗（例如億元的整數）時四捨五入會掉出 1%，
   * same 不滿不代表對不上：先看開高低收與 ratioLog10（第 2 輪 N4）。
   */
  volume: { compared: number; same: number; bothZero: number; ratioLog10: number | null };
  amount: { compared: number; same: number; bothZero: number; ratioLog10: number | null };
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
    /** 前後兩筆（照來源的時間）：累計不減的比例、真的有增加的比例。 */
    volSumNonDecreasing: number | null; volSumIncreasing: number | null;
    /** 這一筆等於累計的差的比例（兩邊都是 0 的那幾對不算）與算了幾對。 */
    volumeIsVolSumStep: number | null; volumeStepPairs: number;
    amountSumNonDecreasing: number | null; amountSumIncreasing: number | null;
    amountIsAmountSumStep: number | null; amountStepPairs: number;
    zero: { Volume: number | null; VolSum: number | null; Amount: number | null; AmountSum: number | null };
  };
  /** 最後一筆（at 是它的時間：盤中早一點跑的會偏小）的累計有幾位數與猜的單位（可能不只一個）。 */
  scale: { at: string | null; volSumDigits: number | null; volumeUnits: string[]; amountSumDigits: number | null; amountUnits: string[] };
  snapshot: { ok: boolean; at?: string; volumeZero?: boolean; hasTurnover?: boolean; volSum?: SumMatch; amountSum?: SumMatch };
  history: {
    ok: boolean; reason?: string; bars?: number; first?: string; last?: string; after1330?: number; volumeZero?: number | null; turnoverMissing?: number | null;
    volSum?: SumMatch; amountSum?: SumMatch;
    /** 四種算法：歷史 K 的時間標在結束（轉接器現在的算法）或開始 × 一分鐘含頭不含尾（Left）或不含頭含尾（Right）。 */
    stream?: { endLeft: MinuteMatch; endRight: MinuteMatch; startLeft: MinuteMatch; startRight: MinuteMatch };
    /** 核心即時合成、收完的 1 分 K 和歷史 K。 */
    live?: { bars: number; compared: number; open: number; high: number; low: number; close: number; volumeZero: number; turnoverZero: number; volumeSame: number; turnoverSame: number };
  };
}

/**
 * 推播的累計和另一份（快照、歷史 K 的合計）：a ÷ b 是 10 的幾次方、原值差不到 1%、除掉整數次方後差不到 1%。
 * using 是拿哪一筆推播的累計比（快照：那個時間的 atTime、那個時間之前沒有推播時退回 last；歷史 K：最後一根標在結束 end 或開始 start
 * 的那個時間，先挑對得上的；none 是沒有推播）。0 對 0 的 same 也是 true，ratioLog10 是 null，要一起看。
 */
export interface SumMatch { ratioLog10: number | null; same: boolean; sameScaled: boolean; using: string }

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
/** 時間文字的寫法：數字換成 9、字母換成 a；還有別的字的只回「其他」。 */
const shape = (v: unknown) => {
  if (typeof v !== 'string') return `（${typeof v}）`;
  const out = v.replace(/\d/g, '9').replace(/[A-Za-z]/g, 'a').slice(0, 30);
  return /^[9a:./ -]*$/.test(out) ? out : '（其他）';
};
const bumpShape = (map: Record<string, number>, key: string) => {
  const k = key in map || Object.keys(map).length < 20 ? key : '（其他）';
  map[k] = (map[k] ?? 0) + 1;
};
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
/** 指數的價格換成核心的整數（兩位小數）。 */
const price = (v: unknown): number | undefined => { const n = num(v); return n === undefined ? undefined : Math.round(n * 100); };
const quantile = (sorted: readonly number[], q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
const ratio = (hit: number, n: number) => (n === 0 ? null : Math.round((hit / n) * 1000) / 1000);
/** 整數部分有幾位數（正數才有）。 */
const digitsOf = (x: number | undefined) => (x === undefined || !(x >= 1) ? null : Math.floor(Math.log10(x)) + 1);
/** a ÷ b 是 10 的幾次方（四捨五入到 0.1）；有一邊不是正數是 null。 */
const ratioLog10 = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined || !(a > 0) || !(b > 0) ? null : Math.round(Math.log10(a / b) * 10) / 10);
const within1pct = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && (a === b || (b !== 0 && Math.abs(a / b - 1) < 0.01));
/** 除掉最接近的 10 的整數次方之後差不到 1%（單位不同時看得出數字其實一樣）。 */
const sameScaled = (a: number | undefined, b: number | undefined) => {
  if (a === undefined || b === undefined || !(a > 0) || !(b > 0)) return false;
  const k = Math.round(Math.log10(a / b));
  return Math.abs(a / (b * 10 ** k) - 1) < 0.01;
};
/** 照順序試每一個候選，挑第一個除掉次方後對得上的，都對不上用第一個。 */
const sumMatch = (candidates: readonly { using: string; value: number | undefined }[], b: number | undefined): SumMatch => {
  const pick = candidates.find((c) => sameScaled(c.value, b)) ?? candidates[0] ?? { using: 'none', value: undefined };
  return { ratioLog10: ratioLog10(pick.value, b), same: within1pct(pick.value, b), sameScaled: sameScaled(pick.value, b), using: pick.value === undefined ? 'none' : pick.using };
};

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
const unitsOf = (x: number | undefined, range: [number, number] | undefined, list: [string, number][]) =>
  x === undefined || !(x > 0) || !range ? [] : list.filter(([, k]) => x * k >= range[0] && x * k <= range[1]).map(([name]) => name);

interface Point { ts: Micros; r: Micros; v: Kept }

/** 前一筆離這一分鐘的開頭多遠以內才拿來算累計的差（中間斷過的不拿很久以前的累計相減）。 */
const BEFORE_LIMIT = 2 * MICROS_PER_MINUTE;

/**
 * 每一分鐘的比對：shift 是歷史 K 的時間標在開始時多加的一分鐘；rightClosed 是一分鐘不含頭、含尾（(from, to]），不然含頭不含尾（[from, to)）。
 */
function minuteMatch(points: readonly Point[], bars: readonly Bar[], shift: number, rightClosed: boolean): MinuteMatch {
  const out: MinuteMatch = {
    compared: 0, open: 0, high: 0, low: 0, close: 0,
    volume: { compared: 0, same: 0, bothZero: 0, ratioLog10: null }, amount: { compared: 0, same: 0, bothZero: 0, ratioLog10: null },
  };
  const ratios = { volume: [] as number[], amount: [] as number[] };
  const before = (ts: Micros, from: Micros) => (rightClosed ? ts <= from : ts < from);
  let j = 0;
  for (const bar of bars) {
    const from = bar.start + shift;
    const to = from + MICROS_PER_MINUTE;
    while (j < points.length && before(points[j]!.ts, from)) j++;
    const prior = j > 0 && points[j - 1]!.ts >= from - BEFORE_LIMIT ? points[j - 1] : undefined;
    let k = j;
    while (k < points.length && before(points[k]!.ts, to)) k++;
    const inside = points.slice(j, k);
    if (inside.length === 0) continue;
    out.compared++;
    const prices = inside.map((p) => price(p.v.Close)).filter((p): p is number => p !== undefined);
    if (prices.length && prices[0] === bar.open) out.open++;
    if (prices.length && Math.max(...prices) === bar.high) out.high++;
    if (prices.length && Math.min(...prices) === bar.low) out.low++;
    if (prices.length && prices.at(-1) === bar.close) out.close++;
    if (!prior) continue;
    const last = inside.at(-1)!;
    const step = (field: 'VolSum' | 'AmountSum', which: 'volume' | 'amount', target: number) => {
      const d = (num(last.v[field]) ?? NaN) - (num(prior.v[field]) ?? NaN);
      if (!Number.isFinite(d)) return;
      const m = out[which];
      if (d === 0 && target === 0) { m.bothZero++; return; }
      m.compared++;
      if (sameScaled(d, target)) m.same++;
      if (d > 0 && target > 0) ratios[which].push(Math.log10(d / target));
    };
    step('VolSum', 'volume', bar.volume);
    step('AmountSum', 'amount', bar.turnover ?? 0);
  }
  const median = (xs: number[]) => (xs.length === 0 ? null : Math.round(quantile([...xs].sort((a, b) => a - b), 0.5) * 10) / 10);
  out.volume.ratioLog10 = median(ratios.volume);
  out.amount.ratioLog10 = median(ratios.amount);
  return out;
}

export async function checkIndexes(state: CaptureState, deps: IndexCheckDeps): Promise<IndexCheck> {
  const today = localParts(deps.now, 'TWSE').day;
  const fresh = state.day === today;
  const indexes: Record<string, IndexCheckEntry> = {};
  const snapshots = await deps.snapshots(deps.indexes.map((i) => i.instrument)).catch(() => undefined);
  for (const { code, instrument } of deps.indexes) {
    const own = fresh ? state.events.filter((e) => e.code === code) : [];
    const types = table<Record<string, number>>();
    const timeShapes = table<number>();
    const dateShapes = table<number>();
    const byPhase = { before0830: 0, trial: 0, session: 0, after1330: 0 };
    let otherDay = 0;
    let badTime = 0;
    let oldOnArrival = 0;
    const delays: number[] = [];
    const points: Point[] = [];
    for (const e of own) {
      for (const [name, v] of Object.entries(e.v)) { const t = (types[name] ??= table()); t[typeof v] = (t[typeof v] ?? 0) + 1; }
      bumpShape(timeShapes, shape(e.v.Time));
      bumpShape(dateShapes, shape(e.v.Date));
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
    // 照來源的時間排（同一個時間的照收到的先後）
    points.sort((a, b) => a.ts - b.ts || a.r - b.r);
    const gaps = points.slice(1).map((p, i) => (p.ts - points[i]!.ts) / MICROS_PER_SECOND).sort((a, b) => a - b);
    const sortedDelays = [...delays].sort((a, b) => a - b);
    // 累計與這一筆：前後兩筆一對一對看
    const pair = { vol: { n: 0, mono: 0, up: 0, step: 0, stepN: 0 }, amt: { n: 0, mono: 0, up: 0, step: 0, stepN: 0 } };
    const zeros = { Volume: [0, 0], VolSum: [0, 0], Amount: [0, 0], AmountSum: [0, 0] } as Record<'Volume' | 'VolSum' | 'Amount' | 'AmountSum', [number, number]>;
    const look = (c: typeof pair.vol, now: number | undefined, prev: number | undefined, one: number | undefined) => {
      if (now === undefined || prev === undefined) return;
      c.n++;
      if (now >= prev) c.mono++;
      if (now > prev) c.up++;
      if (one === undefined || (one === 0 && now === prev)) return;
      c.stepN++;
      if (within1pct(one, now - prev)) c.step++;
    };
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!.v;
      for (const f of ['Volume', 'VolSum', 'Amount', 'AmountSum'] as const) { const n = num(p[f]); if (n !== undefined) { zeros[f][1]++; if (n === 0) zeros[f][0]++; } }
      if (i === 0) continue;
      const q = points[i - 1]!.v;
      look(pair.vol, num(p.VolSum), num(q.VolSum), num(p.Volume));
      look(pair.amt, num(p.AmountSum), num(q.AmountSum), num(p.Amount));
    }
    const lastPoint = points.at(-1);
    const lastVol = num(lastPoint?.v.VolSum);
    const lastAmt = num(lastPoint?.v.AmountSum);
    /** ts 以前（含）最後一筆：和某個時間點的累計比（核對的這段時間推播還在進來）。 */
    const atOrBefore = (ts: Micros) => { for (let i = points.length - 1; i >= 0; i--) if (points[i]!.ts <= ts) return points[i]; return undefined; };
    const snap = snapshots?.find((s) => s.instrument === instrument);
    // 快照的時間比留下來的推播都早（快照的時間不是即時的、或是前一天的）：退回最後一筆（第 2 輪 N2）
    const snapAt = snap ? atOrBefore(snap.ts) : undefined;
    const snapPoint = snapAt ?? lastPoint;
    const snapUsing = snapAt ? 'atTime' : 'last';
    const entry: IndexCheckEntry = {
      instrument, subscribed: deps.subscribed.has(code), events: own.length, byPhase,
      first: points.length ? hhmmss(points[0]!.ts) : null, last: lastPoint ? hhmmss(lastPoint.ts) : null,
      timeShapes, dateShapes,
      delayMs: sortedDelays.length ? { median: Math.round(quantile(sortedDelays, 0.5)), p95: Math.round(quantile(sortedDelays, 0.95)) } : null,
      gapSec: gaps.length ? { median: Math.round(quantile(gaps, 0.5) * 10) / 10, max: Math.round(gaps.at(-1)! * 10) / 10 } : null,
      oldOnArrival, otherDay, badTime, types,
      cumulative: {
        volSumNonDecreasing: ratio(pair.vol.mono, pair.vol.n), volSumIncreasing: ratio(pair.vol.up, pair.vol.n),
        volumeIsVolSumStep: ratio(pair.vol.step, pair.vol.stepN), volumeStepPairs: pair.vol.stepN,
        amountSumNonDecreasing: ratio(pair.amt.mono, pair.amt.n), amountSumIncreasing: ratio(pair.amt.up, pair.amt.n),
        amountIsAmountSumStep: ratio(pair.amt.step, pair.amt.stepN), amountStepPairs: pair.amt.stepN,
        zero: { Volume: ratio(...zeros.Volume), VolSum: ratio(...zeros.VolSum), Amount: ratio(...zeros.Amount), AmountSum: ratio(...zeros.AmountSum) },
      },
      scale: {
        at: lastPoint ? hhmmss(lastPoint.ts) : null,
        volSumDigits: digitsOf(lastVol), volumeUnits: unitsOf(lastVol, RANGES[code]?.volume, VOLUME_UNITS),
        amountSumDigits: digitsOf(lastAmt), amountUnits: unitsOf(lastAmt, RANGES[code]?.amount, AMOUNT_UNITS),
      },
      snapshot: snap ? {
        ok: true, at: hhmmss(snap.ts), volumeZero: snap.volume === 0, hasTurnover: snap.turnover !== undefined,
        volSum: sumMatch([{ using: snapUsing, value: num(snapPoint?.v.VolSum) }], snap.volume),
        amountSum: sumMatch([{ using: snapUsing, value: num(snapPoint?.v.AmountSum) }], snap.turnover),
      } : { ok: false },
      history: { ok: false },
    };
    const bars = await deps.history(instrument).catch(() => 'exception');
    if (typeof bars === 'string') entry.history = { ok: false, reason: /^[\w.-]{1,30}$/.test(bars) ? bars : 'other' };
    else {
      const todays = bars.filter((b) => b.tradingDay === today).sort((a, b) => a.start - b.start);
      const sumVol = todays.reduce((s, b) => s + b.volume, 0);
      const sumAmt = todays.reduce((s, b) => s + (b.turnover ?? 0), 0);
      // 歷史 K 的合計對到最後一根結束時的累計：標在結束是 start + 1 分、標在開始是 start + 2 分（之後的推播不算；第 2 輪 N1）
      const lastStart = todays.at(-1)?.start;
      const endPoint = lastStart === undefined ? undefined : atOrBefore(lastStart + MICROS_PER_MINUTE);
      const startPoint = lastStart === undefined ? undefined : atOrBefore(lastStart + 2 * MICROS_PER_MINUTE);
      const sums = (field: 'VolSum' | 'AmountSum') => [{ using: 'end', value: num(endPoint?.v[field]) }, { using: 'start', value: num(startPoint?.v[field]) }];
      const live = deps.liveBars(instrument).filter((b) => b.final && !b.incomplete);
      const byStart = new Map(todays.map((b) => [b.start, b]));
      const liveMatch = { bars: live.length, compared: 0, open: 0, high: 0, low: 0, close: 0, volumeZero: 0, turnoverZero: 0, volumeSame: 0, turnoverSame: 0 };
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
        if (within1pct(b.volume, h.volume)) liveMatch.volumeSame++;
        if (within1pct(b.turnover ?? 0, h.turnover ?? 0)) liveMatch.turnoverSame++;
      }
      entry.history = {
        ok: true, bars: todays.length,
        ...(todays.length ? { first: hhmmss(todays[0]!.start + MICROS_PER_MINUTE), last: hhmmss(todays.at(-1)!.start + MICROS_PER_MINUTE) } : {}),
        after1330: todays.filter((b) => minuteOfDay(b.start) >= 13 * 60 + 30).length,
        volumeZero: ratio(todays.filter((b) => b.volume === 0).length, todays.length),
        turnoverMissing: ratio(todays.filter((b) => !b.turnover).length, todays.length),
        volSum: sumMatch(sums('VolSum'), sumVol), amountSum: sumMatch(sums('AmountSum'), sumAmt),
        stream: {
          endLeft: minuteMatch(points, todays, 0, false), endRight: minuteMatch(points, todays, 0, true),
          startLeft: minuteMatch(points, todays, MICROS_PER_MINUTE, false), startRight: minuteMatch(points, todays, MICROS_PER_MINUTE, true),
        },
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
