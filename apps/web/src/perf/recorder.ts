// 效能紀錄（docs/tasks/skeleton.md 5c 第 1、2 點；藍圖第 6 節第 9 點）。產品的功能，不是只給測試用。
// - 每次切換一筆：輸入的時間（event.timeStamp）、報價寫進畫面的時間、K 線圖 setData 之後第一個與第二個 rAF 回呼開始的時間。
//   寫進畫面的時間一律用回呼開始時的 performance.now()，不用回呼收到的時間參數（主執行緒卡住之後那個參數是舊的）。
// - 情況：資料從哪裡來（資料中心記的）、週期與還原、剛從背景切回來、使用者標的「行動網路」、當時 ping 的來回時間、是不是自動切換。
// - 被下一次切換蓋掉、沒畫完的另外算（interrupted）。不記股票代號：紀錄只有數字、真假與固定的幾個字（parsePerfReport 檢查）。
// - 正常畫面間隔：量之前閒著 💡 5 秒，量 rAF 間隔的中位數；掉格：超過正常間隔 1.5 倍的間隔，頁面在背景的時段不算。
import { droppedFrames, MAX_SWITCHES, PERF_FORMAT } from '@istock/sdk';
import type { ChartInterval, DataOrigin, FrameStats, InstrumentId, Micros, PerfReport, PerfSwitch, SwitchInput } from '@istock/sdk';

const STORE_KEY = 'istock.perf';
const CELLULAR_KEY = 'istock.cellular';
/** 💡 切換之後這麼久還沒畫完，算沒畫完（例如 K 線圖不在畫面上）。 */
const GIVE_UP_MS = 15_000;
/** 💡 量正常畫面間隔時閒著多久。 */
export const IDLE_MS = 5_000;

interface Pending {
  instrument: InstrumentId;
  input: SwitchInput;
  record: PerfSwitch;
  timer: ReturnType<typeof setTimeout>;
  done: (record: PerfSwitch) => void;
  finished: Promise<PerfSwitch>;
}

export interface RecorderEnv {
  marketNow(): Micros;
  rttMs(): number | null;
  /** 剛從背景切回來（讀了就清掉）。 */
  takeFromBackground(): boolean;
}

const load = <T>(key: string, fallback: T): T => {
  try { const text = localStorage.getItem(key); return text ? (JSON.parse(text) as T) : fallback; } catch { return fallback; }
};
const save = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存不了就只留在記憶體 */ }
};

export class PerfRecorder {
  readonly #env: RecorderEnv;
  #pending: Pending | undefined;
  #switches: PerfSwitch[];
  #frameMs: number;
  #frames: FrameStats | null;
  #autoNext: number | undefined;
  #listeners = new Set<() => void>();
  #waiters: ((record: PerfSwitch) => void)[] = [];
  /** 這次的切換用的週期與還原（K 線圖告訴我們；沒有 K 線圖時用日 K）。 */
  current: { interval: ChartInterval; adjusted: boolean } = { interval: '1d', adjusted: false };

  constructor(env: RecorderEnv) {
    this.#env = env;
    const stored = load<Pick<PerfReport, 'frameMs' | 'switches' | 'frames'> | null>(STORE_KEY, null);
    this.#switches = stored?.switches ?? [];
    this.#frameMs = stored?.frameMs ?? 1000 / 60;
    this.#frames = stored?.frames ?? null;
  }

  get cellular(): boolean { return load(CELLULAR_KEY, false); }
  set cellular(on: boolean) { save(CELLULAR_KEY, on); }

  onChange(fn: () => void): () => void { this.#listeners.add(fn); return () => this.#listeners.delete(fn); }
  #emit(): void { for (const fn of this.#listeners) fn(); }

  /** 下一筆紀錄（畫完或被蓋掉）寫進來時 resolve。 */
  next(): Promise<PerfSwitch> { return new Promise((resolve) => this.#waiters.push(resolve)); }

  /** 下一次切換是自動切換送出的（輸入的時間是送出事件前的 performance.now()）。 */
  markAuto(timeStamp: number): void { this.#autoNext = timeStamp; }

  /** 開始一次切換（換股票或換週期）。前一次還沒畫完就算被蓋掉。回傳這一次畫完時 resolve 的 Promise。 */
  begin(instrument: InstrumentId, input: SwitchInput): Promise<PerfSwitch> {
    if (this.#autoNext !== undefined) {
      input = { timeStamp: this.#autoNext, kind: 'auto', repeat: false };
      this.#autoNext = undefined;
    }
    if (this.#pending) this.#finish(this.#pending, true);
    let done!: (record: PerfSwitch) => void;
    const finished = new Promise<PerfSwitch>((resolve) => { done = resolve; });
    const record: PerfSwitch = {
      condition: {
        source: 'memory', interval: this.current.interval, adjusted: this.current.adjusted, fromBackground: this.#env.takeFromBackground(),
        cellular: this.cellular, auto: input.kind === 'auto', rttMs: this.#env.rttMs(),
      },
      input: input.kind, repeat: input.repeat, priceMs: null, dataAgeMs: null, chart1Ms: null, chart2Ms: null, interrupted: false,
    };
    const pending: Pending = { instrument, input, record, done, finished, timer: setTimeout(() => this.#finish(pending, true), GIVE_UP_MS) };
    this.#pending = pending;
    return finished;
  }

  /** 報價面板把這一檔的價格寫進畫面了（呼叫的地方在 rAF 回呼裡，用回呼開始時的 performance.now()）。 */
  priceWritten(instrument: InstrumentId, dataTs: Micros | undefined, at = performance.now()): void {
    const p = this.#pending;
    if (!p || p.instrument !== instrument || p.record.priceMs !== null) return;
    p.record.priceMs = round(at - p.input.timeStamp);
    if (dataTs !== undefined) p.record.dataAgeMs = round((this.#env.marketNow() - dataTs) / 1000);
  }

  /** K 線圖對這一檔呼叫了 setData（這個週期預設範圍的全部 K 棒）：之後第一個、第二個 rAF 回呼開始的時間。 */
  chartSet(instrument: InstrumentId, interval: ChartInterval, adjusted: boolean, origin: DataOrigin): void {
    const p = this.#pending;
    if (!p || p.instrument !== instrument || p.record.chart1Ms !== null) return;
    p.record.condition.source = origin;
    p.record.condition.interval = interval;
    p.record.condition.adjusted = adjusted;
    requestAnimationFrame(() => {
      if (this.#pending !== p) return;
      p.record.chart1Ms = round(performance.now() - p.input.timeStamp);
      requestAnimationFrame(() => {
        if (this.#pending !== p) return;
        p.record.chart2Ms = round(performance.now() - p.input.timeStamp);
        this.#finish(p, false);
      });
    });
  }

  #finish(p: Pending, interrupted: boolean): void {
    clearTimeout(p.timer);
    if (this.#pending === p) this.#pending = undefined;
    p.record.interrupted = interrupted;
    this.#switches.push(p.record);
    if (this.#switches.length > MAX_SWITCHES) this.#switches.splice(0, this.#switches.length - MAX_SWITCHES);
    this.#persist();
    p.done(p.record);
    for (const w of this.#waiters.splice(0)) w(p.record);
    this.#emit();
  }

  #persist(): void { save(STORE_KEY, { frameMs: this.#frameMs, switches: this.#switches, frames: this.#frames }); }

  report(): PerfReport {
    return { format: PERF_FORMAT, type: 'istock.perf', frameMs: this.#frameMs, switches: this.#switches.map((s) => structuredClone(s)), frames: this.#frames };
  }

  clear(): void {
    this.#switches = [];
    this.#frames = null;
    this.#persist();
    this.#emit();
  }

  /** 閒著量正常畫面間隔（rAF 間隔的中位數）。 */
  async calibrate(ms = IDLE_MS): Promise<number> {
    const intervals = await collectFrames(ms);
    const sorted = intervals.slice().sort((a, b) => a - b);
    if (sorted.length) this.#frameMs = round(sorted[Math.floor(sorted.length / 2)]!);
    this.#persist();
    this.#emit();
    return this.#frameMs;
  }

  /** 量一段時間的掉格（頁面在背景的時段不算）。 */
  async measureFrames(ms: number): Promise<FrameStats> {
    let longTasks: number | null = null;
    let observer: PerformanceObserver | undefined;
    if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      longTasks = 0;
      observer = new PerformanceObserver((list) => { longTasks! += list.getEntries().filter((e) => e.duration > 50).length; });
      observer.observe({ type: 'longtask' });
    }
    const intervals = await collectFrames(ms);
    observer?.disconnect();
    const { dropped, longestMs } = droppedFrames(intervals, this.#frameMs);
    this.#frames = { spanMs: round(intervals.reduce((a, b) => a + b, 0)), dropped, longestMs: round(longestMs), longTasks };
    this.#persist();
    this.#emit();
    return this.#frames;
  }
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** 收集 ms 毫秒的 rAF 間隔（每個回呼開始時的 performance.now() 相減）；頁面在背景的那段丟掉。 */
function collectFrames(ms: number): Promise<number[]> {
  return new Promise((resolve) => {
    const out: number[] = [];
    let last: number | undefined;
    let hidden = false;
    const onVisibility = () => { if (document.visibilityState === 'hidden') hidden = true; };
    document.addEventListener('visibilitychange', onVisibility);
    const end = performance.now() + ms;
    const tick = () => {
      const now = performance.now();
      if (last !== undefined && !hidden) out.push(now - last);
      hidden = document.visibilityState === 'hidden';
      last = now;
      if (now < end) requestAnimationFrame(tick);
      else { document.removeEventListener('visibilitychange', onVisibility); resolve(out); }
    };
    requestAnimationFrame(tick);
  });
}
