// FinLab 的多年日 K 與除權息（docs/tasks/finlab-adapter.md 3.3、3.5）：
// - 保管處有 FinLab 的三樣憑證才做事；沒有的那一份不裝 Python、不連 FinLab。
// - 第一次補齊（全部的日子，加上用 FinLab 的還原收盤價核對），之後每天 💡 台北 20:00 以後補新的（從上次最後一天往前 💡 7 天起拿，
//   蓋掉 FinLab 事後修正的）；伺服器開著時每 💡 10 分鐘看一次該不該跑。失敗後 💡 1 小時再試，登入失敗 💡 24 小時再試。
// - 一次只有一個子程序（補資料與登入共用）；伺服器結束時一起結束。
// - 狀態只記數字與種類（不記股票代號、不記訊息的原文），存在 market.sqlite 的設定（finlab.status）。
import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Bar, CorporateAction, Instrument, InstrumentId, Micros, TradingDay } from '@istock/sdk';
import { addDays, localParts, localToMicros, MICROS_PER_MINUTE } from '@istock/sdk';
import type { InstrumentRef } from './convert.ts';
import { actionFromMessage, barsFromMessage, codeMap, FINLAB_SOURCE } from './convert.ts';
import { FINLAB_VERSION, PYTHON_VERSION, UV_VERSION } from './pins.ts';
import type { FinlabPlatform } from './platform/index.ts';
import type { HelperOutcome, RunHelperOptions } from './runner.ts';
import { runHelper } from './runner.ts';
import type { RuntimeResult } from './runtime.ts';
import { runtimePaths } from './runtime.ts';

export const FINLAB_SECRETS = { refreshToken: 'finlab.refresh-token', sessionId: 'finlab.session-id', apiKey: 'finlab.api-key' } as const; // leak-ok: 保管處裡的名稱，不是憑證
export const FINLAB_VENUES = ['TWSE', 'TPEX'] as const;
export const STATUS_SETTING = 'finlab.status';

/** 伺服器的儲存要給的（server 的 Storage 都有）。 */
export interface HistorySink {
  /** 寫日 K；replaced 是蓋掉別的來源、而且內容不一樣的根數。 */
  importDailyBars(bars: readonly Bar[]): Promise<{ written: number; replaced: number }>;
  /** 寫事件；mismatched 是蓋掉伺服器從參考價看出來的、而且參考價不一樣的筆數。 */
  importCorporateActions(actions: readonly CorporateAction[]): Promise<{ saved: number; mismatched: number }>;
  /** 刪掉這個來源反推的事件（沒寫 kind 的），從頭補齊前用。 */
  clearDerivedCorporateActions(source: string): Promise<number>;
  loadCorporateActions(instrument: InstrumentId): Promise<CorporateAction[]>;
  getSetting(key: string): Promise<string | undefined>;
  setSetting(key: string, value: string | undefined): Promise<void>;
}

export interface HistoryLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export interface FinlabRunCounts {
  instruments: number;
  bars: number;
  events: number;
  /** 商品清單裡沒有的代號（下市、興櫃、權證之類）。 */
  unknownCodes: number;
  /** 價格不在小數位數上、欄位壞掉的天數與事件。 */
  offTick: number;
  /** FinLab 那邊開高低收缺一樣而沒送的天數。 */
  skipped: number;
  /** 蓋掉伺服器自己從快照存的、而且內容不一樣的日 K。 */
  replacedBars: number;
  /** 蓋掉伺服器從參考價看出來的、而且參考價不一樣的事件。 */
  mismatchedEvents: number;
  /** 核對還原：我們算的和 FinLab 的還原收盤價差超過 0.5% 的檔數（只有第一次補齊時核對）。 */
  checked: number;
  checkFailed: number;
  /** 從 FinLab 的還原價反推、事件表沒有的事件（子程序送來的筆數，含清單外的代號；只有從頭補齊時反推）。 */
  derivedEvents?: number;
  /** 差太多的那些檔怎麼差（F5 找原因用；不含股票代號）。 */
  checkDetail?: FinlabCheckDetail;
}

/** 核對還原差太多時的分布：FinLab 沒調整（比值約 1）、方向相反、我們比較高的檔數，與差的大小。 */
export interface FinlabCheckDetail {
  finlabFlat: number;
  inverted: number;
  oursHigher: number;
  under2pct: number;
  under10pct: number;
  over10pct: number;
}

export interface FinlabStatus {
  credentials: boolean;
  running: 'sync' | 'login' | undefined;
  /** 上次跑的結果：ok，或失敗的種類。 */
  lastResult?: string;
  lastRunAt?: Micros;
  lastSuccessAt?: Micros;
  /** 拿到的最後一天。 */
  lastDay?: TradingDay;
  fullDone: boolean;
  durationMs?: number;
  counts?: FinlabRunCounts;
  versions: { uv: string; python: string; finlab: string };
}

interface Saved {
  lastResult?: string;
  lastRunAt?: Micros;
  lastSuccessAt?: Micros;
  lastDay?: TradingDay;
  fullDone?: boolean;
  durationMs?: number;
  counts?: FinlabRunCounts;
}

export interface FinlabHistoryOptions {
  /** 放 Python、下載的資料與子程序家目錄的資料夾（伺服器資料夾的 finlab/）。 */
  root: string;
  /** istock_finlab.py 的路徑。 */
  script: string;
  platform: FinlabPlatform;
  sink: HistorySink;
  secret(name: string): string | undefined;
  setSecret(name: string, value: string): Promise<void>;
  /** 現在的商品清單（市場與小數位數從這裡來）。 */
  instruments(): readonly Instrument[];
  log: HistoryLogger;
  systemNow(): Micros;
  /** 裝好 Python 執行環境（測試換成假的）；signal 在伺服器結束時取消。 */
  ensureRuntime(signal: AbortSignal): Promise<RuntimeResult>;
  /** 給子程序的額外環境變數（測試：假的 finlab 套件的位置）。 */
  extraEnv?: Record<string, string>;
  spawn?: RunHelperOptions['spawn'];
  /** 每天幾點以後補新的（台北的分鐘數；💡 20:00）。 */
  runAtMinute?: number;
  checkEveryMs?: number;
  syncTimeoutMs?: number;
  loginTimeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export interface FinlabHistory {
  start(): void;
  stop(): Promise<void>;
  status(): Promise<FinlabStatus>;
  /** 現在就跑一次（full：從頭補齊）；已經在跑時回 busy。 */
  sync(full?: boolean): Promise<{ result: string; counts?: FinlabRunCounts }>;
  /** 開始登入：回 FinLab 的登入網址（使用者那邊的 istock-admin 用瀏覽器打開）。 */
  loginStart(): Promise<{ url: string }>;
  /** 等登入結束（成功時三樣憑證已經存進保管處）。 */
  loginWait(): Promise<{ result: string }>;
  /** 上次從頭補齊時還原核對差最多的幾檔與它們的事件（只在記憶體，重開後要再補齊一次；只給使用者自己的管理通道）。 */
  checkWorst(): Promise<FinlabCheckWorst[]>;
  /** 上次從頭補齊時每一檔 FinLab 的還原倍數（最早那天 ÷ 最後那天；只在記憶體）：公開資料的裁判用（docs/tasks/twse-tpex-adapter.md 3.7）。 */
  checkRatios(): ReadonlyMap<InstrumentId, { day: TradingDay; ratio: number }>;
}

export interface FinlabCheckWorst {
  instrument: InstrumentId;
  /** 核對的起點（那一檔最早那天）。 */
  day: TradingDay;
  ours: number;
  finlab: number;
  events: { day: TradingDay; kind: string; prevClose: number; referencePrice: number }[];
}

const MINUTES = (h: number, m: number) => h * 60 + m;
const RETRY_US = 60 * MICROS_PER_MINUTE;
const AUTH_RETRY_US = 24 * 60 * MICROS_PER_MINUTE;
const OVERLAP_DAYS = 7;
const BATCH_BARS = 50_000;
const CHECK_TOLERANCE = 0.005;
const WORST_KEPT = 20;

export function createFinlabHistory(options: FinlabHistoryOptions): FinlabHistory {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const runAt = options.runAtMinute ?? MINUTES(20, 0);
  const paths = runtimePaths(options.root);
  let running: 'sync' | 'login' | undefined;
  let current: Promise<unknown> | undefined;
  let stopped = false;
  let timer: unknown;
  let kill: (() => void) | undefined;
  let login: { url: Promise<string>; done: Promise<string> } | undefined;
  const abort = new AbortController();

  /** 裝 Python；丟出例外（Windows 上檔被佔住之類）也只回失敗的種類。 */
  const runtimeReady = async (): Promise<RuntimeResult> => {
    try { return await options.ensureRuntime(abort.signal); } catch { return { ok: false, reason: 'other' }; }
  };
  /** 刪資料夾：Windows 上子程序剛結束時檔可能還被佔著，多試幾次；刪不掉也不影響結果（下次啟動與登入前再清）。 */
  const removeDir = (dir: string) => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { options.log.warn('finlab.cleanup-failed', {}); }
  };
  /** 登入用過的暫時家目錄（裡面可能有套件存的登入結果）。 */
  const removeLoginHomes = () => {
    if (!existsSync(options.root)) return;
    for (const name of readdirSync(options.root)) if (name.startsWith('login-')) removeDir(join(options.root, name));
  };

  const credentials = () => {
    const values = { refreshToken: options.secret(FINLAB_SECRETS.refreshToken), sessionId: options.secret(FINLAB_SECRETS.sessionId), apiKey: options.secret(FINLAB_SECRETS.apiKey) };
    return values.refreshToken && values.sessionId && values.apiKey ? values as { refreshToken: string; sessionId: string; apiKey: string } : undefined;
  };
  const load = async (): Promise<Saved> => {
    try { return JSON.parse((await options.sink.getSetting(STATUS_SETTING)) ?? '{}') as Saved; } catch { return {}; }
  };
  const save = (s: Saved) => options.sink.setSetting(STATUS_SETTING, JSON.stringify(s));
  const env = (home: string) => {
    mkdirSync(join(home, 'temp'), { recursive: true });
    return { ...options.platform.baseEnv(home), PYTHONDONTWRITEBYTECODE: '1', ...options.extraEnv };
  };
  const today = (): TradingDay => localParts(options.systemNow(), 'TWSE').day;

  /** 現在該不該跑、從哪一天起拿。 */
  const due = (s: Saved): { full: boolean } | undefined => {
    const now = options.systemNow();
    if (s.lastRunAt !== undefined && s.lastResult !== undefined && s.lastResult !== 'ok') {
      const wait = s.lastResult === 'auth' ? AUTH_RETRY_US : RETRY_US;
      if (now - s.lastRunAt < wait) return undefined;
    }
    if (!s.fullDone) return { full: true };
    // 上次成功早於「最近一個已經過去的 20:00」就補：20:00 時沒開機的電腦下次開機就補，20:00 那次失敗、過午夜才成功的隔天照樣補。
    const { day, microsOfDay } = localParts(now, 'TWSE');
    const runDay = microsOfDay >= runAt * MICROS_PER_MINUTE ? day : addDays(day, -1);
    const lastPoint = localToMicros('TWSE', runDay, Math.floor(runAt / 60), runAt % 60);
    if (s.lastSuccessAt === undefined || s.lastSuccessAt < lastPoint) return { full: false };
    return undefined;
  };

  const runSync = async (full: boolean): Promise<{ result: string; counts?: FinlabRunCounts }> => {
    const creds = credentials();
    if (!creds) return { result: 'noCredentials' };
    const saved = await load();
    const startedAt = options.systemNow();
    const codes = codeMap(options.instruments(), FINLAB_VENUES);
    // 商品清單還沒拿到（查詢失敗、剛開機）：全部的代號都會被當成清單外的而丟掉，卻記成補齊做完。不跑，1 小時後再試。
    if (codes.size === 0) {
      await save({ ...saved, lastResult: 'noInstruments', lastRunAt: startedAt });
      return { result: 'noInstruments' };
    }
    const runtime = await runtimeReady();
    if (!runtime.ok) {
      await save({ ...saved, lastResult: `runtime-${runtime.reason}`, lastRunAt: startedAt });
      options.log.warn('finlab.runtime-failed', { reason: runtime.reason });
      return { result: `runtime-${runtime.reason}` };
    }
    if (runtime.installed) options.log.info('finlab.runtime-installed', { uv: UV_VERSION, python: PYTHON_VERSION, finlab: FINLAB_VERSION });
    const since = full || !saved.lastDay ? undefined : addDays(saved.lastDay, -OVERLAP_DAYS);
    // 從頭補齊會重新反推（F5）：先刪掉上次反推的，規則改了不會留下舊的（失敗時下次補齊再反推，1 小時後重試）。
    if (!since) await options.sink.clearDerivedCorporateActions(FINLAB_SOURCE);
    const cutoff = today();
    const counts: FinlabRunCounts = { instruments: 0, bars: 0, events: 0, unknownCodes: 0, offTick: 0, skipped: 0, replacedBars: 0, mismatchedEvents: 0, checked: 0, checkFailed: 0 };
    const unknown = new Set<string>();
    const checks = new Map<InstrumentId, { day: TradingDay; ratio: number }>();
    let pending: Bar[] = [];
    let actions: CorporateAction[] = [];
    let lastDay: TradingDay | undefined;
    const flushBars = async () => {
      if (!pending.length) return;
      const r = await options.sink.importDailyBars(pending);
      counts.bars += r.written;
      counts.replacedBars += r.replaced;
      pending = [];
    };
    const ref = (code: unknown): InstrumentRef | undefined => {
      if (typeof code !== 'string') return undefined;
      const found = codes.get(code);
      if (!found) unknown.add(code);
      return found;
    };
    mkdirSync(paths.cache, { recursive: true });
    options.log.info('finlab.sync-start', { full, since: since ?? null, instruments: codes.size });
    const outcome = await helper({
      python: runtime.python,
      input: { job: 'sync', credentials: creds, cacheDir: paths.cache, ...(since ? { since } : {}), check: full },
      home: paths.home,
      timeoutMs: options.syncTimeoutMs ?? (full ? 60 : 20) * 60_000,
      onMessage: async (m) => {
        if (stopped) return 'stop';
        if (m.type === 'bars') {
          const r = ref(m.code);
          if (!r) return;
          const got = barsFromMessage(m, r, cutoff);
          counts.offTick += got.offTick;
          if (got.bars.length) counts.instruments++;
          pending.push(...got.bars);
          const check = m.check as { day?: unknown; ratio?: unknown } | undefined;
          if (check && typeof check.day === 'string' && typeof check.ratio === 'number' && Number.isFinite(check.ratio)) checks.set(r.instrument, { day: check.day, ratio: check.ratio });
          if (pending.length >= BATCH_BARS) await flushBars();
        } else if (m.type === 'event') {
          await flushBars();
          const r = ref(m.code);
          if (!r) return;
          const action = actionFromMessage(m, r, options.systemNow());
          if (!action) { counts.offTick++; return; }
          actions.push(action);
          if (actions.length >= 1_000) {
            const saved1 = await options.sink.importCorporateActions(actions);
            counts.events += saved1.saved;
            counts.mismatchedEvents += saved1.mismatched;
            actions = [];
          }
        } else if (m.type === 'done') {
          await flushBars();
          if (actions.length) {
            const saved1 = await options.sink.importCorporateActions(actions);
            counts.events += saved1.saved;
            counts.mismatchedEvents += saved1.mismatched;
            actions = [];
          }
          if (typeof m.skipped === 'number') counts.skipped = m.skipped;
          if (typeof m.derived === 'number' && m.derived > 0) counts.derivedEvents = m.derived;
          if (typeof m.lastDay === 'string') lastDay = m.lastDay;
        }
      },
    });
    counts.unknownCodes = unknown.size;
    const result = outcome.kind === 'done' ? 'ok' : outcome.kind === 'error' ? outcome.error : outcome.kind;
    if (result === 'ok' && full) await checkAdjusted(checks, counts);
    const finishedAt = options.systemNow();
    const next: Saved = { ...saved, lastResult: result, lastRunAt: startedAt, durationMs: Math.round((finishedAt - startedAt) / 1000), counts };
    if (result === 'ok') {
      next.lastSuccessAt = finishedAt;
      if (lastDay && (!saved.lastDay || lastDay > saved.lastDay)) next.lastDay = lastDay;
      if (full && counts.instruments > 0) next.fullDone = true;
    }
    await save(next);
    options.log.info('finlab.sync-end', { result, full, ...counts, stderrBytes: outcome.stderrBytes });
    return { result, counts };
  };

  let worst: { instrument: InstrumentId; day: TradingDay; ours: number; finlab: number; diff: number }[] = [];
  let lastChecks: ReadonlyMap<InstrumentId, { day: TradingDay; ratio: number }> = new Map();

  /** 我們的事件算出來的還原因子，和 FinLab 的還原收盤價 ÷ 原始收盤價（那一檔最早那天）比。 */
  const checkAdjusted = async (checks: Map<InstrumentId, { day: TradingDay; ratio: number }>, counts: FinlabRunCounts) => {
    worst = [];
    lastChecks = checks;
    for (const [instrument, check] of checks) {
      if (stopped) return;
      const events = await options.sink.loadCorporateActions(instrument);
      let ours = 1;
      for (const e of events) if (e.tradingDay > check.day && e.prevClose > 0) ours *= e.referencePrice / e.prevClose;
      counts.checked++;
      const diff = Math.abs(ours / check.ratio - 1);
      if (diff <= CHECK_TOLERANCE) continue;
      counts.checkFailed++;
      worst.push({ instrument, day: check.day, ours, finlab: check.ratio, diff: Math.abs(Math.log(ours / check.ratio)) });
      if (worst.length > WORST_KEPT * 2) worst = worst.sort((a, b) => b.diff - a.diff).slice(0, WORST_KEPT);
      const d = counts.checkDetail ??= { finlabFlat: 0, inverted: 0, oursHigher: 0, under2pct: 0, under10pct: 0, over10pct: 0 };
      if (Math.abs(check.ratio - 1) <= CHECK_TOLERANCE) d.finlabFlat++;
      if (Math.abs(ours * check.ratio - 1) <= CHECK_TOLERANCE) d.inverted++;
      if (ours > check.ratio) d.oursHigher++;
      if (diff <= 0.02) d.under2pct++;
      else if (diff <= 0.1) d.under10pct++;
      else d.over10pct++;
    }
  };

  const helper = async (h: { python: string; input: Record<string, unknown>; home: string; timeoutMs: number; onMessage: RunHelperOptions['onMessage'] }): Promise<HelperOutcome> => {
    let child: { kill(): boolean } | undefined;
    kill = () => { child?.kill(); };
    try {
      return await runHelper({
        python: h.python, script: options.script, env: env(h.home), input: h.input, timeoutMs: h.timeoutMs, onMessage: h.onMessage,
        spawn: (command, args, spawnOptions) => {
          const spawned = (options.spawn ?? defaultSpawn)(command, args, spawnOptions);
          child = spawned;
          if (stopped) spawned.kill();
          return spawned;
        },
      });
    } finally {
      kill = undefined;
    }
  };

  const exclusive = <T>(kind: 'sync' | 'login', fn: () => Promise<T>): Promise<T> | undefined => {
    if (running || stopped) return undefined;
    running = kind;
    const p = fn().finally(() => { running = undefined; current = undefined; });
    current = p;
    return p;
  };

  const tick = async () => {
    timer = undefined;
    if (stopped) return;
    try {
      if (!running && credentials()) {
        const want = due(await load());
        if (want) await exclusive('sync', () => runSync(want.full));
      }
    } catch (error) {
      options.log.warn('finlab.tick-failed', { error: error instanceof Error ? error.name : 'unknown' });
    }
    if (!stopped) timer = setTimer(() => { void tick(); }, options.checkEveryMs ?? 10 * 60_000);
  };

  return {
    start() {
      if (timer !== undefined || stopped) return;
      removeLoginHomes();
      timer = setTimer(() => { void tick(); }, 60_000);
    },
    async stop() {
      stopped = true;
      abort.abort();
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      kill?.();
      await current?.catch(() => undefined);
    },
    async status() {
      const s = await load();
      return {
        credentials: credentials() !== undefined, running, fullDone: s.fullDone === true,
        ...(s.lastResult === undefined ? {} : { lastResult: s.lastResult }),
        ...(s.lastRunAt === undefined ? {} : { lastRunAt: s.lastRunAt }),
        ...(s.lastSuccessAt === undefined ? {} : { lastSuccessAt: s.lastSuccessAt }),
        ...(s.lastDay === undefined ? {} : { lastDay: s.lastDay }),
        ...(s.durationMs === undefined ? {} : { durationMs: s.durationMs }),
        ...(s.counts === undefined ? {} : { counts: s.counts }),
        versions: { uv: UV_VERSION, python: PYTHON_VERSION, finlab: FINLAB_VERSION },
      };
    },
    async sync(full = false) {
      if (!credentials()) return { result: 'noCredentials' };
      const p = exclusive('sync', async () => runSync(full || !(await load()).fullDone));
      return p ?? { result: 'busy' };
    },
    async loginStart() {
      if (login && running === 'login') return { url: await login.url };
      let gotUrl!: (url: string) => void;
      let failUrl!: (reason: string) => void;
      const url = new Promise<string>((resolve, reject) => { gotUrl = resolve; failUrl = (r) => reject(new Error(r)); });
      url.catch(() => undefined);
      const loginHome = join(options.root, `login-${options.systemNow()}`);
      const done = exclusive('login', async () => {
        let result = 'noCredentials';
        // 任何例外（裝 Python、刪資料夾、存保管處）都只變成結果的種類：等網址的那一邊一定會結束，不會有沒人接的拒絕。
        try {
          removeLoginHomes();
          const runtime = await runtimeReady();
          if (!runtime.ok) {
            result = `runtime-${runtime.reason}`;
          } else {
            const outcome = await helper({
              python: runtime.python, input: { job: 'login' }, home: loginHome, timeoutMs: options.loginTimeoutMs ?? 6 * 60_000,
              onMessage: async (m) => {
                if (stopped) return 'stop';
                if (m.type === 'loginUrl' && typeof m.url === 'string' && /^https:\/\/[^\s]{1,2000}$/.test(m.url)) { gotUrl(m.url); return undefined; }
                if (m.type === 'credentials') {
                  const values = [m.refreshToken, m.sessionId, m.apiKey];
                  if (!values.every((v) => typeof v === 'string' && v.length > 0 && v.length <= 4096)) { result = 'package'; return 'stop'; }
                  await options.setSecret(FINLAB_SECRETS.refreshToken, m.refreshToken as string);
                  await options.setSecret(FINLAB_SECRETS.sessionId, m.sessionId as string);
                  await options.setSecret(FINLAB_SECRETS.apiKey, m.apiKey as string);
                  result = 'ok';
                  return 'stop';
                }
                return undefined;
              },
            });
            if (result !== 'ok' && result !== 'package') result = outcome.kind === 'error' ? outcome.error : outcome.kind;
          }
        } catch {
          if (result !== 'ok') result = 'other';
        } finally {
          removeDir(loginHome);
        }
        failUrl(result);
        if (result === 'ok') {
          // 重新登入成功：之前「登入失敗、24 小時後再試」的等待取消，排程馬上看一次。
          try {
            const saved = await load();
            if (saved.lastResult === 'auth') { delete saved.lastResult; await save(saved); }
          } catch { /* 下一次照樣會看 */ }
          if (timer !== undefined && !stopped) {
            clearTimer(timer);
            timer = setTimer(() => { void tick(); }, 5_000);
          }
        }
        options.log.info('finlab.login-end', { result });
        return result;
      });
      done?.catch(() => undefined);
      if (!done) throw new Error(running ? 'busy' : 'stopped');
      login = { url, done };
      try {
        return { url: await url };
      } catch (error) {
        throw new Error(`登入沒開始（${error instanceof Error ? error.message : 'unknown'}）`);
      }
    },
    async loginWait() {
      if (!login) return { result: 'notStarted' };
      return { result: await login.done };
    },
    checkRatios: () => lastChecks,
    async checkWorst() {
      const top = [...worst].sort((a, b) => b.diff - a.diff).slice(0, WORST_KEPT);
      return Promise.all(top.map(async (w) => ({
        instrument: w.instrument, day: w.day, ours: w.ours, finlab: w.finlab,
        events: (await options.sink.loadCorporateActions(w.instrument)).filter((e) => e.tradingDay > w.day)
          .map((e) => ({ day: e.tradingDay, kind: e.kind ?? 'unknown', prevClose: e.prevClose, referencePrice: e.referencePrice })),
      })));
    },
  };
}
