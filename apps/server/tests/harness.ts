// 第 3 段的測試共用：用模擬行情與手動的時鐘把核心跑起來。系統時鐘跟著行情時鐘走（測試裡兩個一起動），
// 計時器也是手動的：時鐘走到了才觸發。資料夾是每個測試自己的暫存資料夾，不碰 repo 或使用者的資料。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localTextToMicros } from '@istock/sdk';
import type { Bar, MarketData, Micros } from '@istock/sdk';
import { createClock, createSimAdapter, DEFAULT_CONFIG } from '@istock/adapter-sim';
import type { ManualClock, SimAdapter, SimAdapterConfig } from '@istock/adapter-sim';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { createCore } from '../src/core/core.ts';
import type { Core, CoreOptions } from '../src/core/core.ts';
import type { Timers } from '../src/core/scheduler.ts';
import { openStorage } from '../src/storage/storage.ts';
import type { Storage, StorageOptions } from '../src/storage/storage.ts';

export const DAY = '2026-12-01';
export const at = (hms: string, day = DAY): Micros => localTextToMicros(`${day}T${hms}`, 'SIM');

/** 每個暫存資料夾上還開著的核心：測試結束時（失敗也一樣）先關掉，再刪資料夾。不然背景執行緒會讓測試一直不結束。 */
const running = new Map<string, (() => Promise<void>)[]>();
/** 測試結束時關核心與儲存最多等多久：關機卡住（程式改壞了）時測試照樣失敗、寫出原因，不是一直卡著沒有訊息。 */
const CLEANUP_LIMIT_MS = 30_000;

/**
 * 刪資料夾之前要先關掉的東西（伺服器、資料庫）。t.after 照登記的順序跑：資料夾在測試一開始就登記刪除，之後才開的
 * （例如同一個資料夾重開的伺服器）要在這裡登記，不然 Windows 刪不掉還開著的檔（EPERM）。
 */
export function closeBeforeRemoving(dir: string, stop: () => Promise<void>): void {
  running.set(dir, [...(running.get(dir) ?? []), stop]);
}

export function tempDir(t?: { after(fn: () => Promise<void>): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'istock-test-'));
  t?.after(async () => {
    for (const stop of running.get(dir) ?? []) {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        stop().then(() => 'done', () => 'done'),
        new Promise<'stuck'>((resolve) => { timer = setTimeout(() => resolve('stuck'), CLEANUP_LIMIT_MS); }),
      ]).finally(() => clearTimeout(timer));
      if (outcome === 'stuck') throw new Error(`測試結束時 ${CLEANUP_LIMIT_MS / 1000} 秒內關不掉核心或儲存（關機卡住了）`);
    }
    running.delete(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

/**
 * 測試直接開的儲存：測試結束時（失敗也一樣）在刪資料夾之前關掉。資料夾要是 tempDir 給的。
 * 不能用測試自己的 t.after 關：after 照登記的順序跑，tempDir 先登記、先刪資料夾；Windows 上開著的檔刪不掉，
 * 刪資料夾失敗之後後面的 after 不跑，背景執行緒讓測試一直不結束。關過的再關一次不做事。
 */
export async function openTestStorage(options: StorageOptions): Promise<Storage> {
  const storage = await openStorage(options);
  running.set(options.dir, [...(running.get(options.dir) ?? []), () => storage.close()]);
  return storage;
}

/**
 * 等一件事最多 ms 毫秒（真實時間）：等不到就丟出寫著 what 的錯誤。程式改壞了、等的事不會發生時，測試馬上說出在等什麼，
 * 不是一直等到整個測試的 2 分鐘逾時、看不出原因（第 4 段第一輪審查 R1-S10）。what 可以是函式：逾時那一刻才算，寫進當時收到了什麼。
 */
export async function within<T>(promise: Promise<T>, what: string | (() => string), ms = 10_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${typeof what === 'function' ? what() : what}：${ms / 1000} 秒內沒有等到`)), ms); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** 查詢沒在時限內回來的次數（整個測試行程）：不是 0 時印一次警告，時間可能不準。 */
let idleTimeouts = 0;
/** 等 promise 最多 500 毫秒（真實時間）：查詢卡在手動的計時器上時不會讓測試卡住，但留下痕跡。 */
async function idleWithin(promise: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = await Promise.race([promise.then(() => false), new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), 500); })]).finally(() => clearTimeout(timer));
  if (late && idleTimeouts++ === 0) process.emitWarning('行情停了的偵測：查快照 500 毫秒內沒回來，手動時鐘照樣往下走（時間可能不準）');
}

/** 手動的計時器：時鐘走到了才觸發。 */
export function manualTimers(now: () => Micros): Timers & { fire(): void } {
  let nextId = 1;
  const due = new Map<number, { at: Micros; fn: () => void }>();
  return {
    setTimeout(fn, ms) { const id = nextId++; due.set(id, { at: now() + ms * 1000, fn }); return id; },
    clearTimeout(handle) { due.delete(handle as number); },
    fire() {
      for (const [id, entry] of [...due]) if (entry.at <= now()) { due.delete(id); entry.fn(); }
    },
  };
}

export interface Harness {
  core: Core;
  sim: SimAdapter;
  clock: ManualClock;
  storage: Storage;
  dir: string;
  /** 送出去的每一筆（匯流排之前的，轉接器推來的）。 */
  adapterCalls: { kind: 'subscribe' | 'unsubscribe' | 'snapshots' | 'history'; instrument?: string }[];
  /** 直接送一筆資料給核心（像轉接器推來的，例如晚到的成交）。 */
  inject(data: MarketData): void;
  /** 時鐘一步一步走到 to（含），每一步推資料、跑 tick。 */
  advance(to: Micros, stepMicros?: number): Promise<void>;
  /** 等背景的查詢與寫入都做完。 */
  settle(): Promise<void>;
  /**
   * 回補、日 K 在背景做，回來之後的 tick 才往下：時鐘一秒一秒走，直到 check 成立（最多 ms 毫秒的真實時間）。
   * 機器忙的時候（例如同時跑很多測試）也等得到，不靠「走幾步應該夠了」。
   */
  waitFor(check: () => Promise<boolean> | boolean, ms?: number): Promise<boolean>;
  stop(): Promise<void>;
}

export interface HarnessOptions {
  dir: string;
  start: Micros;
  sim?: Partial<SimAdapterConfig>;
  core?: Partial<Omit<CoreOptions, 'createAdapter' | 'clock' | 'storage' | 'calendar'>>;
  storage?: Partial<StorageOptions>;
  /** 核心的休市日的表（模擬行情的另外在 sim.holidays 給）。 */
  holidays?: string[];
  /** 啟動前在儲存裡先做的事（例如先放一個停掉的狀態）。 */
  beforeStart?: (storage: Storage) => Promise<void>;
  /** 轉接器建好、核心啟動之前（例如讓啟動時的那一次刷新失敗）。 */
  onAdapter?: (sim: SimAdapter) => void;
}

export async function startHarness(options: HarnessOptions): Promise<Harness> {
  const clock = createClock({ kind: 'manual', day: DAY }) as ManualClock;
  clock.set(options.start);
  const systemNow = () => clock.now();
  const timers = manualTimers(systemNow);
  const storage = await openStorage({ dir: options.dir, flushEveryMs: 5, systemNow, ...options.storage });
  if (options.beforeStart) await options.beforeStart(storage);
  const adapterCalls: Harness['adapterCalls'] = [];
  let sim!: SimAdapter;
  let inject!: (data: MarketData) => void;
  const core = createCore({
    createAdapter(emit: (data: MarketData) => void) {
      inject = emit;
      sim = createSimAdapter({
        config: { ...DEFAULT_CONFIG, instruments: 40, subscriptionLimit: 200, ...options.sim },
        clock, emit, systemNow: () => clock.now() / 1000,
      });
      const wrapped = Object.create(sim) as SimAdapter;
      wrapped.subscribe = (instrument, kind) => { adapterCalls.push({ kind: 'subscribe', instrument }); return sim.subscribe(instrument, kind); };
      wrapped.unsubscribe = (instrument, kind) => { adapterCalls.push({ kind: 'unsubscribe', instrument }); return sim.unsubscribe(instrument, kind); };
      wrapped.snapshots = (ids) => { adapterCalls.push({ kind: 'snapshots' }); return sim.snapshots(ids); };
      wrapped.historyBars = (request) => { adapterCalls.push({ kind: 'history', instrument: request.instrument }); return sim.historyBars(request); };
      options.onAdapter?.(sim);
      return wrapped;
    },
    clock,
    venue: 'SIM',
    calendar: createCalendar(holidayTables({ simHolidays: options.holidays ?? options.sim?.holidays ?? [] })),
    storage,
    quota: 200,
    systemNow,
    timers,
    // 手動的時鐘一步走好幾秒：不當成電腦睡著過（到價提醒 4c）。測睡著的自己給。
    sleepGapMicros: 24 * 3600_000_000,
    alertBackfillTimeoutMs: 24 * 3600_000,
    ...options.core,
    // 手動的時鐘一步就走好幾秒、不等查詢回來；查詢的逾時照測試的時鐘算會在查詢回來前就到。逾時的測試自己給。
    schedulerLimits: { queryTimeoutMs: 24 * 3600_000, ...options.core?.schedulerLimits },
  });
  running.set(options.dir, [...(running.get(options.dir) ?? []), () => core.stop()]);
  await core.start();
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await core.subscriptions.settled();
      await core.snapshots.idle();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await storage.flush();
  };
  const advance = async (to: Micros, step = 1_000_000) => {
    while (clock.now() < to) {
      clock.set(Math.min(to, clock.now() + step));
      sim.pump();
      timers.fire();
      await core.tick();
      // 行情停了的偵測查快照要經過排程器（記帳寫進資料庫，花的是真的時間）：等它回來再走下一步，時間才準（機器忙時也一樣）。
      await idleWithin(core.stale.idle());
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return {
    core, sim, clock, storage, dir: options.dir, adapterCalls, settle, advance, inject: (data) => inject(data),
    async waitFor(check, ms = 15_000) {
      const end = Date.now() + ms;
      for (;;) {
        await settle();
        if (await check()) return true;
        if (Date.now() > end) return false;
        await advance(clock.now() + 1_000_000);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    stop: () => core.stop(),
  };
}

/** 比較 K 棒時只看價量與時間（來源與收到的時間不同）。 */
export const ohlcv = (bars: readonly Bar[]) => bars.map((b) => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover }));

export { DEFAULT_CONFIG };
