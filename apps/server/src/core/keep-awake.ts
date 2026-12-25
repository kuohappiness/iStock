// 盤中保持清醒（docs/tasks/skeleton.md 6b；D-004 第 1 點）：交易日每一段的 💡 開盤前 30 分鐘到收盤後 15 分鐘（行情時鐘；台股是
// 08:30～13:45）向作業系統要求不睡眠，時間到就放掉。休市的表沒有那一年時（不知道是不是交易日）照交易日算：多醒一天比漏掉一天好。
// 有盤外時段的市場（美股）只看正規盤：一天有 23 小時在交易，盤外也算的話電腦整個星期都不會睡。
// 每分鐘看一次；要求的程序自己結束了（被結束、起不來），下一分鐘再要一次。
import type { Micros, Venue } from '@istock/model';
import { addDays, localParts, MICROS_PER_MINUTE } from '@istock/model';
import type { TradingCalendar } from './calendar.ts';
import type { Logger } from './log.ts';
import type { Timers } from './scheduler.ts';

export interface KeepAwakeHold { release(): void; onExit(listener: () => void): void }

export interface KeepAwakeOptions {
  /** 在跑的每個市場（一份市場規則一個代碼）：任何一個該醒著就醒著。 */
  venues: readonly Venue[];
  calendar: TradingCalendar;
  /** 行情時鐘（模擬行情時是模擬的時間）。 */
  now: () => Micros;
  hold: () => KeepAwakeHold;
  timers: Timers;
  log: Logger;
}

export interface KeepAwake {
  readonly held: boolean;
  /** 現在該不該醒著，照結果要或放（測試直接呼叫）。 */
  check(): void;
  stop(): void;
}

/** 💡 開盤前、收盤後各多醒幾分鐘。 */
const BEFORE_OPEN = 30 * MICROS_PER_MINUTE;
const AFTER_CLOSE = 15 * MICROS_PER_MINUTE;

export function createKeepAwake(options: KeepAwakeOptions): KeepAwake {
  let current: KeepAwakeHold | undefined;
  let timer: unknown;
  let stopped = false;

  const wanted = () => options.venues.some(wantedBy);
  const wantedBy = (venue: Venue) => {
    const now = options.now();
    const days = options.calendar.days(venue);
    const today = localParts(now, venue).day;
    // 夜盤屬於下一個交易日，過了午夜還在開的可能是昨天的：前後都看。
    return [addDays(today, -1), today, days.next(today)].some((day) => days.isOpen(day)
      && days.regular(day).some((s) => now >= s.start - BEFORE_OPEN && now < s.end + AFTER_CLOSE));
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
