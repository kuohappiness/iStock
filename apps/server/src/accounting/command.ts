// istock-admin accounting-probe（docs/tasks/accounting.md 第 0 段）：另外開一支帳務的 shioaji，跑探針（probe.ts），關掉，留下能比的雜湊。
// - 在背景跑（往回查好幾年要幾分鐘）：start 馬上回，istock-admin 每幾秒問一次 status，跑完一起拿結果；視窗關掉再打 result 看得到上一次的。
// - test 是試跑：什麼時候都能跑、不留東西；1、2、3 是同一個交易日的 15:00、20:30、隔天 08:30 之前。1 查全部；2、3 只查會變的，和前面的比。
// - 三次之間只留筆數與每個欄位的雜湊（HMAC，隨機的鹽和它放在同一個檔，只有伺服器的帳號讀得到）；第 3 次跑完、或放了 KEEP_DAYS 天就刪。
// - 每次跑完把它自己的 log、工作資料夾、登入暫存整個刪掉（它的 log 看過會寫帳號與身分證字號）；刪之前先數裡面有沒有，只回個數。
// - 結果送出去之前再檢查一次：裡面看得到帳號、身分證字號、姓名、金鑰就整份不給。
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACCOUNTING_SECRETS, accountingDirs, cleanupAccounting, openAccountingSession } from '@istock/adapter-sinopac';
import type { AccountingOpenFailure, AccountingSessionOptions, ExitInfo, LogoutResult } from '@istock/adapter-sinopac';
import { AdminError } from '../admin/channel.ts';
import type { AdminCommand } from '../admin/channel.ts';
import type { Logger } from '../core/log.ts';
import type { Platform } from '../platform/index.ts';
import { runProbe } from './probe.ts';
import type { Fingerprint, Identifiers, ProbeOptions, ProbeReport } from './probe.ts';

export const PROBE_RUNS = ['test', '1', '2', '3'] as const;
export type ProbeRun = (typeof PROBE_RUNS)[number];
const KEEP_DAYS = 4;
const SAMPLE_MS = 5_000;
/** 伺服器停下時最多等它關多久。 */
const CLOSE_MS = 15_000;
/** 掃它留下的檔時，一個檔最多讀多大。 */
const SCAN_FILE_MAX = 64 * 1024 * 1024;

interface SavedRun { run: number; day: string; time: string; print: Fingerprint }
interface SavedState { v: 1; salt: string; runs: SavedRun[] }

/** 看盤那支現在怎樣：程序編號、到現在斷過幾次。 */
export interface MarketState { pid: number | undefined; connected: boolean; drops: number }

export interface CompareRow {
  /** 例如 S1.positions。 */
  key: string;
  /** 每一次幾筆（照 1、2、3 的順序；那次沒查到是 null）。 */
  rows: (number | null)[];
  /** 這一次和前面每一次比：哪幾個欄位變了（空的是一樣；null 是那次沒查到，不能比）。 */
  changed: { run: number; fields: string[] | null }[];
}
export interface LeftBehind { files: number; unread: number; account: number; person: number; name: number; key: number; removed: boolean }
export interface ProbeResult {
  run: ProbeRun; day: string; time: string;
  opened: boolean;
  /** 沒開成的原因與（自己結束時）結束的種類；不含原文。 */
  failure?: { reason: AccountingOpenFailure | 'error'; detail?: string; exit?: ExitInfo };
  startSeconds: number; totalSeconds: number; memoryMB: number | null;
  logout?: LogoutResult;
  /** 看盤那支：跑的前後是不是同一個程序、這段時間斷了幾次。 */
  market: { samePid: boolean; connected: boolean; drops: number };
  /** 它自己的檔裡找到帳號、身分證字號、姓名、金鑰的各有幾個檔；刪掉了沒。 */
  left?: LeftBehind;
  report?: ProbeReport;
  compare?: CompareRow[];
  /** 這次的雜湊留著給後面比；或三次都跑完、刪掉了。 */
  saved: 'kept' | 'deleted' | 'none';
  /** 結果裡看得到不該有的字，整份不給。 */
  blocked?: true;
}
export type ProbeStatus = { running: boolean; run?: ProbeRun; progress?: string; seconds?: number; result?: ProbeResult };

export interface AccountingProbeOptions {
  dataDir: string;
  platform: Pick<Platform, 'preparePrivateDir' | 'measure'>;
  secret(name: string): string | undefined;
  log: Logger;
  market(): MarketState;
  /** 系統時鐘（毫秒）。 */
  nowMs?: (() => number) | undefined;
  /** 測試換掉。 */
  session?: Partial<AccountingSessionOptions> | undefined;
  probe?: Partial<Pick<ProbeOptions, 'sleep' | 'maxMs'>> | undefined;
}
export interface AccountingProbe {
  command: AdminCommand;
  /** 伺服器要停了：停下正在跑的、關掉帳務的 shioaji。 */
  close(): Promise<void>;
}

const taipei = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString();

/** 刪掉帳務那支的 log、工作資料夾與登入暫存；刪不掉回 false。 */
function removeLeft(dir: string): boolean {
  const dirs = accountingDirs(dir);
  let ok = true;
  for (const path of [dirs.logs, dirs.work, dirs.home]) {
    try { rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { ok = false; }
  }
  return ok;
}

/** 數一數它留下的檔裡有沒有這些字（UTF-8 與 UTF-16 都看），然後整個刪掉。 */
function scanAndRemove(dir: string, words: Identifiers & { key: string[] }): LeftBehind {
  const out: LeftBehind = { files: 0, unread: 0, account: 0, person: 0, name: 0, key: 0, removed: false };
  const dirs = accountingDirs(dir);
  const forms = (list: readonly string[]) => list.filter((w) => w.length >= 2).flatMap((w) => [Buffer.from(w, 'utf8'), Buffer.from(w, 'utf16le')]);
  const needles = { account: forms(words.account), person: forms(words.person), name: forms(words.name), key: forms(words.key) };
  const walk = (path: string) => {
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { if (existsSync(path)) out.unread++; return; }
    for (const entry of entries) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) { walk(file); continue; }
      if (!entry.isFile()) continue;
      let data: Buffer;
      try {
        if (statSync(file).size > SCAN_FILE_MAX) { out.unread++; continue; }
        data = readFileSync(file);
      } catch { out.unread++; continue; }
      out.files++;
      for (const kind of ['account', 'person', 'name', 'key'] as const) if (needles[kind].some((n) => data.includes(n))) out[kind]++;
    }
  };
  for (const path of [dirs.logs, dirs.work, dirs.home]) walk(path);
  out.removed = removeLeft(dir);
  return out;
}

/** 這一次和前面幾次比。 */
export function compareRuns(runs: readonly SavedRun[]): CompareRow[] {
  const last = runs.at(-1)!;
  const keys = [...new Set(runs.flatMap((r) => Object.keys(r.print)))].sort();
  return keys.map((key) => ({
    key, rows: runs.map((r) => r.print[key]?.rows ?? null),
    changed: runs.slice(0, -1).map((before) => {
      const [a, b] = [before.print[key], last.print[key]];
      return { run: before.run, fields: a && b ? Object.keys(b.columns).filter((f) => a.columns[f] !== b.columns[f]) : null };
    }),
  }));
}

export function createAccountingProbe(options: AccountingProbeOptions): AccountingProbe {
  const dir = join(options.dataDir, 'accounting-shioaji');
  const stateFile = join(dir, 'probe-state.json');
  const nowMs = options.nowMs ?? Date.now;
  let running: { run: ProbeRun; progress: string; startedAt: number; done: Promise<void>; stop: AbortController } | undefined;
  let last: ProbeResult | undefined;
  let closed = false;

  const prepare = () => { if (!existsSync(dir)) { mkdirSync(dir, { recursive: true }); options.platform.preparePrivateDir(dir); } };
  const readState = (): SavedState | undefined => {
    try { const s = JSON.parse(readFileSync(stateFile, 'utf8')) as SavedState; return s.v === 1 && Array.isArray(s.runs) && typeof s.salt === 'string' ? s : undefined; } catch { return undefined; }
  };
  const writeState = (state: SavedState) => { writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); renameSync(`${stateFile}.tmp`, stateFile); };
  const dropState = () => { rmSync(stateFile, { force: true }); rmSync(`${stateFile}.tmp`, { force: true }); };
  const daysSince = (day: string, today: string) => (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
  /** 放太久的（或看不懂的）刪掉。 */
  const expire = (today: string) => {
    if (!existsSync(stateFile)) return;
    const age = daysSince(readState()?.runs[0]?.day ?? '', today);
    if (!(age >= 0 && age <= KEEP_DAYS)) dropState();
  };

  // 上次伺服器當掉時留下的：程序、它的檔、過期的雜湊。做不成不擋伺服器啟動。
  if (existsSync(dir)) {
    try { cleanupAccounting(dir, options.log, options.session?.platform); } catch { options.log.warn('accounting.cleanup-failed'); }
    if (!removeLeft(dir)) options.log.warn('accounting.remove-failed');
    try { expire(taipei(nowMs()).slice(0, 10)); } catch { /* 下次跑時再刪 */ }
  }

  /** 這一次能不能跑：順序與日子不對就說原因（不然三次比出來的沒有意義）。 */
  const checkOrder = (run: ProbeRun, today: string): SavedState => {
    const fresh = (): SavedState => ({ v: 1, salt: randomBytes(32).toString('hex'), runs: [] });
    if (run === 'test') return fresh();
    if (run === '1') {
      if ([0, 6].includes(new Date(`${today}T00:00:00Z`).getUTCDay())) throw new AdminError('今天是週末：第 1 次要在交易日的 15:00 以後跑（只想先試能不能用，跑 accounting-probe test）');
      return fresh();
    }
    expire(today);
    const state = readState();
    if (!state?.runs.length) throw new AdminError('找不到第 1 次的紀錄：先跑 accounting-probe 1（三次要在同一個交易日與隔天早上）');
    const n = Number(run);
    const first = state.runs[0]!;
    if (n === 2 && first.day !== today) throw new AdminError('第 2 次要和第 1 次同一天（20:30 以後）：日子過了就從第 1 次重新來');
    if (n === 3 && first.day === today) throw new AdminError('第 3 次要在第 1 次的隔天早上（08:30 之前）跑');
    return { ...state, runs: state.runs.filter((r) => r.run < n) };
  };

  const execute = async (run: ProbeRun, state: SavedState, signal: AbortSignal, progress: (text: string) => void): Promise<ProbeResult> => {
    const began = performance.now();
    const seconds = () => Math.round((performance.now() - began) / 100) / 10;
    const stamp = taipei(nowMs());
    const [day, time] = [stamp.slice(0, 10), stamp.slice(11, 16)];
    const before = options.market();
    const result: ProbeResult = { run, day, time, opened: false, startSeconds: 0, totalSeconds: 0, memoryMB: null, market: { samePid: true, connected: before.connected, drops: 0 }, saved: 'none' };
    let identifiers: Identifiers = { account: [], person: [], name: [] };
    const sampler = options.platform.measure.sampler();
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      progress('啟動帳務的 shioaji、登入');
      const opened = await openAccountingSession({ secret: options.secret, dir, today: () => taipei(nowMs()).slice(0, 10), log: options.log, signal, ...options.session });
      result.startSeconds = seconds();
      if (!opened.ok) {
        result.failure = { reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}), ...(opened.exit ? { exit: opened.exit } : {}) };
      } else {
        const { session } = opened;
        result.opened = true;
        // 伺服器要停了：不等正在查的那一次（最多 60 秒）逾時，直接關掉它。
        signal.addEventListener('abort', () => { void session.close(); }, { once: true });
        let busy = false;
        const sample = async () => {
          if (busy) return;
          busy = true;
          try {
            const mine = (await sampler.sample(process.pid))?.list.find((p) => p.pid === session.pid);
            if (mine) result.memoryMB = Math.max(result.memoryMB ?? 0, Math.round(mine.privateBytes / 1048576));
          } catch { /* 少一個數字 */ } finally { busy = false; }
        };
        timer = setInterval(() => { void sample(); }, SAMPLE_MS);
        timer.unref?.();
        void sample();
        try {
          const outcome = await runProbe({ client: session.client, mode: run === 'test' || run === '1' ? 'full' : 'light', today: day, salt: state.salt, firstDay: state.runs[0]?.day ?? day, alive: session.alive, signal, progress, ...options.probe });
          identifiers = outcome.identifiers;
          result.report = outcome.report;
          if (run !== 'test' && Object.keys(outcome.fingerprint).length) {
            const runs = [...state.runs, { run: Number(run), day, time, print: outcome.fingerprint }];
            if (runs.length > 1) result.compare = compareRuns(runs);
            // 第 3 次和第 1 次查到的種類都對得上才算完，不然留著再跑一次。
            const done = run === '3' && Object.keys(runs[0]!.print).every((k) => k in outcome.fingerprint);
            if (done) dropState(); else writeState({ ...state, runs });
            result.saved = done ? 'deleted' : 'kept';
          }
        } finally {
          progress('關掉帳務的 shioaji、登出');
          clearInterval(timer);
          result.logout = await session.close();
        }
        const exit = session.exit();
        if (exit) result.failure = { reason: 'exited', exit };
      }
    } catch (error) {
      // 只記錯誤的種類：訊息可能帶路徑或內容。
      const e = error as { name?: unknown; code?: unknown } | undefined;
      result.failure = { reason: 'error', detail: typeof e?.code === 'string' ? e.code : String(e?.name ?? 'unknown') };
    } finally {
      clearInterval(timer);
      sampler.close();
    }
    const keys = [options.secret(ACCOUNTING_SECRETS.apiKey), options.secret(ACCOUNTING_SECRETS.secretKey)].filter((k): k is string => !!k).map((k) => k.slice(0, 10)); // leak-ok: 保管處裡的名稱，不是金鑰
    result.left = scanAndRemove(dir, { ...identifiers, key: keys });
    const after = options.market();
    result.market = { samePid: before.pid === after.pid, connected: after.connected, drops: after.drops - before.drops };
    result.totalSeconds = seconds();
    // 最後一關：結果裡看得到帳號、身分證字號、姓名或金鑰的開頭，整份不給。
    const text = JSON.stringify(result);
    if ([...identifiers.account, ...identifiers.person, ...identifiers.name, ...keys].some((w) => w.length >= 2 && text.includes(w))) {
      return { run, day, time, opened: result.opened, startSeconds: result.startSeconds, totalSeconds: result.totalSeconds, memoryMB: null, market: result.market, saved: result.saved, blocked: true };
    }
    return result;
  };

  const start = (run: ProbeRun) => {
    if (closed) throw new AdminError('伺服器正在停');
    if (running) throw new AdminError('上一次的 accounting-probe 還在跑：等它跑完');
    const today = taipei(nowMs()).slice(0, 10);
    prepare();
    const state = checkOrder(run, today);
    const stop = new AbortController();
    const job = { run, progress: '準備', startedAt: performance.now(), stop, done: Promise.resolve() };
    running = job;
    last = undefined;
    job.done = (async () => {
      try {
        last = await execute(run, state, stop.signal, (text) => { job.progress = text; });
        const r = last.report;
        const kinds = (r?.detail ?? []).flatMap((a) => Object.values(a.kinds));
        options.log.info('accounting.probe', {
          run, opened: last.opened, reason: last.failure?.reason ?? null, accounts: r?.detail.length ?? 0, requests: r?.requests ?? 0,
          failed: kinds.reduce((a, k) => a + (k.calls - k.ok), 0), stopped: r?.stopped ?? null, seconds: last.totalSeconds, logout: last.logout ?? null, blocked: last.blocked === true,
        });
      } catch { options.log.warn('accounting.probe-failed', { run }); } finally { running = undefined; }
    })();
  };

  return {
    command: (args): ProbeStatus => {
      if (args.action === 'start') {
        if (!(PROBE_RUNS as readonly unknown[]).includes(args.run)) throw new AdminError('要寫 test、1、2 或 3');
        start(args.run as ProbeRun);
      } else if (args.action !== 'status') throw new AdminError('看不懂的指令');
      if (running) return { running: true, run: running.run, progress: running.progress, seconds: Math.round((performance.now() - running.startedAt) / 1000) };
      return { running: false, ...(last ? { result: last } : {}) };
    },
    async close() {
      closed = true;
      if (!running) return;
      running.stop.abort();
      // 保底：第一次下載程式時停不下來，不讓它拖住伺服器關機（留下的程序下次啟動時清）。
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([running.done, new Promise<void>((resolve) => { wait = setTimeout(resolve, CLOSE_MS); })]);
      clearTimeout(wait);
    },
  };
}
