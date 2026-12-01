// 行情時鐘（docs/tasks/skeleton.md〈共同規則〉「兩個時鐘」與第 1 段）：
// - live：跟系統時間，非交易時間就是收盤。和真的來源一起開時只准用這個。
// - session：啟動時從模擬交易日的 08:30 開始，照真實速度走（開發時的預設）。
// - fast：同 session，但快轉 speed 倍。
// - manual：測試控制，set、advance 才會動。
import { localParts, localToMicros } from '@istock/sdk';
import type { MarketClock, Micros, TradingDay } from '@istock/sdk';
import { tradingDayOnOrAfter } from './universe.ts';

export interface ManualClock extends MarketClock {
  readonly kind: 'manual';
  set(ts: Micros): void;
  advance(micros: number): void;
}

/**
 * session、fast 的時鐘：只開模擬行情時，可以從管理通道停住、恢復、往後跳（docs/tasks/skeleton.md〈共同規則〉「兩種模式」；
 * 網頁 App 的端對端測試用）。不准往回撥：伺服器的換日、K 棒都假設時間只往前走。
 */
export interface SessionClock extends MarketClock {
  readonly kind: 'session' | 'fast';
  readonly paused: boolean;
  pause(): void;
  resume(): void;
  /** 跳到 ts（只能往後）；跳完照原本的狀態（停著的還是停著）。往回撥丟出錯誤。 */
  jumpTo(ts: Micros): void;
}

export const isSessionClock = (clock: MarketClock): clock is SessionClock => (clock.kind === 'session' || clock.kind === 'fast') && typeof (clock as Partial<SessionClock>).pause === 'function';

export interface ClockOptions {
  kind: MarketClock['kind'];
  /** session、fast、manual 從哪個交易日開始；不給就是今天（台北時間），不是交易日就往後找。 */
  day?: TradingDay;
  /** fast 的倍數。 */
  speed?: number;
  /** session、fast 從那一天的幾點幾分開始（台北時間，HH:MM 或 HH:MM:SS）；不給是 08:30。 */
  startAt?: string;
  /** 系統時間（毫秒），測試可以換掉。 */
  systemNow?: () => number;
}

export function createClock(options: ClockOptions & { kind: 'session' | 'fast' }): SessionClock;
export function createClock(options: ClockOptions): MarketClock | ManualClock | SessionClock;
export function createClock(options: ClockOptions): MarketClock | ManualClock | SessionClock {
  const systemNow = options.systemNow ?? Date.now;
  const systemMicros = () => systemNow() * 1000;
  if (options.kind === 'live') return { kind: 'live', now: systemMicros };
  const day = tradingDayOnOrAfter(options.day ?? localParts(systemMicros(), 'SIM').day);
  if (options.kind === 'manual') {
    // 手動的時鐘從 08:00 開始：08:30 之前是開盤前（preopen）。
    let now = localToMicros('SIM', day, 8, 0);
    return {
      kind: 'manual',
      now: () => now,
      set: (ts) => { now = ts; },
      advance: (micros) => { now += micros; },
    };
  }
  const speed = options.kind === 'fast' ? options.speed ?? 10 : 1;
  if (!(speed > 0) || !Number.isFinite(speed)) throw new Error(`快轉的倍數要是正數：${speed}`);
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(options.startAt ?? '08:30');
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3] ?? 0) > 59) throw new Error(`開始的時間要寫成 HH:MM 或 HH:MM:SS：${options.startAt}`);
  // 現在的時間 = base + (系統時間 − t0) × 倍數；停住時 = base。停住、恢復、跳都重設 base 與 t0。
  let base = localToMicros('SIM', day, Number(m[1]), Number(m[2]), Number(m[3] ?? 0));
  let t0 = systemMicros();
  let paused = false;
  const now = () => (paused ? base : base + Math.floor((systemMicros() - t0) * speed));
  const kind = options.kind === 'fast' ? 'fast' as const : 'session' as const;
  return {
    kind,
    now,
    get paused() { return paused; },
    pause() { if (!paused) { base = now(); paused = true; } },
    resume() { if (paused) { t0 = systemMicros(); paused = false; } },
    jumpTo(ts) {
      const current = now();
      if (!Number.isSafeInteger(ts) || ts < current) throw new Error('模擬行情的時鐘只能往後跳');
      base = ts;
      t0 = systemMicros();
    },
  };
}
