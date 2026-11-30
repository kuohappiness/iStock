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

export interface ClockOptions {
  kind: MarketClock['kind'];
  /** session、fast、manual 從哪個交易日開始；不給就是今天（台北時間），不是交易日就往後找。 */
  day?: TradingDay;
  /** fast 的倍數。 */
  speed?: number;
  /** 系統時間（毫秒），測試可以換掉。 */
  systemNow?: () => number;
}

export function createClock(options: ClockOptions): MarketClock | ManualClock {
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
  const start = localToMicros('SIM', day, 8, 30);
  const t0 = systemMicros();
  return { kind: options.kind, now: () => start + Math.floor((systemMicros() - t0) * speed) };
}
