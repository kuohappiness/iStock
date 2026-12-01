// 盤中保持清醒（docs/tasks/skeleton.md 6b；D-004 第 1 點）：交易日的 💡 08:30～13:45（行情時鐘的台北時間）向作業系統要求不睡眠，
// 時間到就放掉。休市的表沒有那一年時（不知道是不是交易日）照交易日算：多醒一天比漏掉一天好。
// 每分鐘看一次；要求的程序自己結束了（被結束、起不來），下一分鐘再要一次。
import type { Micros, Venue } from '@istock/model';
import { localParts } from '@istock/model';
import type { TradingCalendar } from './calendar.ts';
import type { Logger } from './log.ts';
import type { Timers } from './scheduler.ts';

export interface KeepAwakeHold { release(): void; onExit(listener: () => void): void }

export interface KeepAwakeOptions {
  venue: Venue;
  calendar: TradingCalendar;
  /** 行情時鐘（模擬行情時是模擬的時間）。 */
  now: () => Micros;
  hold: () => KeepAwakeHold;
  timers: Timers;
  log: Logger;
  /** 💡 08:30～13:45，從 00:00 起算的分鐘。 */
  fromMinute?: number;
  toMinute?: number;
}

export interface KeepAwake {
  readonly held: boolean;
  /** 現在該不該醒著，照結果要或放（測試直接呼叫）。 */
  check(): void;
  stop(): void;
}

const MINUTE_MICROS = 60_000_000;

export function createKeepAwake(options: KeepAwakeOptions): KeepAwake {
  const from = options.fromMinute ?? 8 * 60 + 30;
  const to = options.toMinute ?? 13 * 60 + 45;
  let current: KeepAwakeHold | undefined;
  let timer: unknown;
  let stopped = false;

  const wanted = () => {
    const { day, microsOfDay } = localParts(options.now(), options.venue);
    const minute = Math.floor(microsOfDay / MINUTE_MICROS);
    return minute >= from && minute < to && options.calendar.isTradingDay(options.venue, day) !== false;
  };
  const release = () => {
    if (!current) return;
    current.release();
    current = undefined;
    options.log.info('keep-awake.release');
  };
  const check = () => {
    if (stopped) return;
    if (!wanted()) { release(); return; }
    if (current) return;
    const hold = options.hold();
    current = hold;
    hold.onExit(() => {
      if (current !== hold) return;
      current = undefined;
      options.log.warn('keep-awake.lost');
    });
    options.log.info('keep-awake.hold');
  };
  const loop = () => {
    check();
    if (!stopped) timer = options.timers.setTimeout(loop, 60_000);
  };
  loop();

  return {
    get held() { return current !== undefined; },
    check,
    stop() {
      stopped = true;
      if (timer !== undefined) options.timers.clearTimeout(timer);
      release();
    },
  };
}
