// istock-admin accounting-probe（docs/tasks/accounting.md 第 0 段）：另外開一支帳務的 shioaji，跑探針（probe.ts），關掉，留下能比的雜湊。
// - 在背景跑（往回查好幾年要幾分鐘）：start 馬上回，istock-admin 每幾秒問一次 status，跑完一起拿結果；視窗關掉再打 result 看得到上一次的。
// - test 是試跑：什麼時候都能跑、不留東西；1、2、3 是同一個交易日的 15:00、20:30、隔天 08:30 之前。1 查全部；2、3 只查會變的，和前面的比。
// - 三次之間只留筆數與每個欄位的雜湊（HMAC）；隨機的鹽放在保管處，不和雜湊放一起（餘額、股數的範圍小，兩個都拿得到就試得出原本的值）。
//   第 3 次跑完就刪；沒跑完的過了隔天也刪（伺服器開著時每小時看一次）。
// - 每次跑完把它自己的 log、工作資料夾、登入暫存整個刪掉（它的 log 看過會寫帳號與身分證字號）；刪之前先數裡面有沒有，只回個數。
// - 結果送出去之前再檢查一次：裡面看得到帳號、身分證字號、姓名、金鑰就整份不給。
import { randomBytes } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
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
/** 比對用的隨機值在保管處的名稱（每次跑第 1 次換一個新的）。 */
const SALT_NAME = 'sinopac-accounting.probe-salt';
/** 雜湊留到第 1 次的隔天（第 3 次就在那天跑）。 */
const KEEP_DAYS = 1;
const EXPIRE_EVERY_MS = 3_600_000;
/** 第 1、2 次最早幾點跑；第 3 次要在幾點以前。 */
const RUN_1_FROM = '15:00';
const RUN_2_FROM = '20:30';
const RUN_3_BEFORE = '08:30';
const SAMPLE_MS = 5_000;
/** 登出後看永豐那邊的連線退回去了沒：隔多久看一次、過了幾秒就不再看。 */
const CONNECTIONS_WAIT_MS = 5_000;
const CONNECTIONS_MAX_S = 60;
/** 伺服器停下時最多等它關多久（Windows 服務整個停止的時限是 30 秒，後面還有看盤那支要登出）。 */
const CLOSE_MS = 12_000;
/** 掃它留下的檔時，一次讀多少（分段讀，不卡住行情）。 */
const SCAN_CHUNK = 1024 * 1024;

interface SavedRun { run: number; day: string; time: string; print: Fingerprint }
interface SavedState { v: 1; runs: SavedRun[] }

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
/** compared：知道帳號是什麼、有得比（沒查到帳戶清單就是 false，那幾個 0 不算數）。 */
export interface LeftBehind { compared: boolean; files: number; unread: number; account: number; person: number; name: number; key: number; removed: boolean }
const SCAN_KINDS = ['account', 'person', 'name', 'key'] as const;
type ScanKind = (typeof SCAN_KINDS)[number];
export interface ProbeResult {
  run: ProbeRun; day: string; time: string;
  opened: boolean;
  /** 沒開成的原因與（自己結束時）結束的種類；不含原文。 */
  failure?: { reason: AccountingOpenFailure | 'error'; detail?: string; exit?: ExitInfo };
  startSeconds: number; totalSeconds: number; memoryMB: number | null;
  logout?: LogoutResult;
  /** 看盤那支：跑的前後是不是同一個程序、這段時間斷了幾次。 */
  market: { samePid: boolean; connected: boolean; drops: number };
  /** 永豐那邊的連線：開始前、登出後（沒退回開始前的數字就再等，waited 是等了幾秒）。沒開成就沒有。 */
  connections?: { before?: number; after?: number; waited: number };
  /** 它自己的檔裡找到帳號、身分證字號、姓名、金鑰的各有幾個檔；刪掉了沒。 */
  left?: LeftBehind;
  report?: ProbeReport;
  compare?: CompareRow[];
  /** kept 這次的雜湊留著給後面比；deleted 比完、刪掉了；earlier 這次沒留，前面幾次的還在；none 什麼都沒有。 */
  saved: 'kept' | 'deleted' | 'earlier' | 'none';
  /** 第 3 次才有：第 2 次沒跑、超過 08:30 才跑。 */
  notes?: ('noSecond' | 'late')[];
  /** 結果裡看得到不該有的字，整份不給。 */
  blocked?: true;
}
export type ProbeStatus = { running: boolean; run?: ProbeRun; progress?: string; seconds?: number; result?: ProbeResult };

/** 帳務的 shioaji 同一時間只開一支：探針與每天的收集共用（同一個埠、同一個資料夾）。 */
export interface AccountingGate { holder?: 'probe' | 'collect' | 'confirm' | 'delete' | undefined }

export interface AccountingProbeOptions {
  dataDir: string;
  gate?: AccountingGate | undefined;
  /** 帳務那支說下單鎖沒開（它自己已經關掉、登出）。 */
  onUnlocked?: (() => void) | undefined;
  platform: Pick<Platform, 'preparePrivateDir' | 'measure' | 'accountingHost'>;
  /** 伺服器的保管處：讀、存。 */
  secret(name: string): string | undefined;
  store(name: string, value: string): Promise<void>;
  log: Logger;
  market(): MarketState;
  /** 看盤那支問到的：這個人現在在永豐那邊有幾條連線；問不到是 undefined。 */
  connections(): Promise<number | undefined>;
  /** 系統時鐘（毫秒）。 */
  nowMs?: (() => number) | undefined;
  /** 測試換掉。 */
  session?: Partial<AccountingSessionOptions> | undefined;
  probe?: Partial<Pick<ProbeOptions, 'sleep' | 'maxMs'>> | undefined;
  expireEveryMs?: number | undefined;
}
export interface AccountingProbe {
  command: AdminCommand;
  /** 清掉上次伺服器當掉時留下的程序、它的檔、過期的雜湊。管理通道開好之後才叫（確定沒有另一個伺服器在用這個資料夾）。 */
  begin(): Promise<void>;
  /** 停下正在跑的、關掉帳務的 shioaji（不再准許用帳務的金鑰時）；沒在跑就不動。 */
  halt(): Promise<void>;
  /** 伺服器要停了：和 halt 一樣，之後也不再開。 */
  close(): Promise<void>;
}

/** 等一下；要停了就不等。 */
export const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});
const taipei = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString();

/** 帳務那支 shioaji 的檔放哪裡：程式在伺服器的資料夾；它自己寫的（有身分證字號，查完就刪）在 Linux 部署放記憶體，斷電也不會留在硬碟。 */
export const accountingPlace = (dataDir: string, platform: Pick<Platform, 'accountingHost'>): { shioajiDir: string; scratchDir: string | undefined } => ({
  shioajiDir: join(dataDir, 'accounting-shioaji'), scratchDir: platform.accountingHost && join(platform.accountingHost.scratchDir, 'istock-accounting-shioaji'),
});
/** 刪掉帳務那支的 log、工作資料夾與登入暫存；刪不掉回 false。 */
export async function removeLeft(dir: string, scratchDir?: string): Promise<boolean> {
  const dirs = accountingDirs(dir, scratchDir);
  let ok = true;
  for (const path of [dirs.logs, dirs.work, dirs.home]) {
    try { await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { ok = false; }
  }
  return ok;
}

/** 一個檔裡有哪幾種字：一段一段讀，前一段的尾巴接著下一段看，不會剛好切在中間漏掉。 */
async function scanFile(file: string, needles: Readonly<Record<ScanKind, readonly Buffer[]>>): Promise<Set<ScanKind>> {
  const found = new Set<ScanKind>();
  const overlap = Math.max(1, ...Object.values(needles).flat().map((n) => n.length)) - 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { highWaterMark: SCAN_CHUNK }) as AsyncIterable<Buffer>) {
    const data = Buffer.concat([tail, chunk]);
    for (const kind of SCAN_KINDS) if (!found.has(kind) && needles[kind].some((n) => data.includes(n))) found.add(kind);
    tail = data.subarray(Math.max(0, data.length - overlap));
  }
  return found;
}

/** 數一數它留下的檔裡有沒有這些字（UTF-8 與 UTF-16 都看），然後整個刪掉。 */
async function scanAndRemove(dir: string, scratchDir: string | undefined, words: Record<ScanKind, string[]>): Promise<LeftBehind> {
  const out: LeftBehind = { compared: words.account.length > 0, files: 0, unread: 0, account: 0, person: 0, name: 0, key: 0, removed: false };
  const dirs = accountingDirs(dir, scratchDir);
  const forms = (list: readonly string[]) => list.filter((w) => w.length >= 2).flatMap((w) => [Buffer.from(w, 'utf8'), Buffer.from(w, 'utf16le')]);
  const needles = { account: forms(words.account), person: forms(words.person), name: forms(words.name), key: forms(words.key) };
  const walk = async (path: string): Promise<void> => {
    let entries;
    try { entries = await readdir(path, { withFileTypes: true }); } catch { if (existsSync(path)) out.unread++; return; }
    for (const entry of entries) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) { await walk(file); continue; }
      if (!entry.isFile()) continue;
      try {
        const found = await scanFile(file, needles);
        out.files++;
        for (const kind of found) out[kind]++;
      } catch { out.unread++; }
    }
  };
  for (const path of [dirs.logs, dirs.work, dirs.home]) await walk(path);
  out.removed = await removeLeft(dir, scratchDir);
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
  const { shioajiDir: dir, scratchDir } = accountingPlace(options.dataDir, options.platform);
  const stateFile = join(dir, 'probe-state.json');
  const nowMs = options.nowMs ?? Date.now;
  let running: { run: ProbeRun; progress: string; startedAt: number; done: Promise<void>; stop: AbortController } | undefined;
  let last: ProbeResult | undefined;
  let closed = false;

  const prepare = () => { for (const path of [dir, scratchDir]) if (path && !existsSync(path)) { mkdirSync(path, { recursive: true }); options.platform.preparePrivateDir(path); } };
  const readState = (): SavedState | undefined => {
    try { const s = JSON.parse(readFileSync(stateFile, 'utf8')) as SavedState; return s.v === 1 && Array.isArray(s.runs) ? s : undefined; } catch { return undefined; }
  };
  const writeState = (state: SavedState) => { writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); renameSync(`${stateFile}.tmp`, stateFile); };
  const dropState = () => { rmSync(stateFile, { force: true }); rmSync(`${stateFile}.tmp`, { force: true }); };
  const daysSince = (day: string, today: string) => (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
  /** 過期的（或看不懂的）雜湊刪掉：伺服器啟動時、每小時、每次叫指令都看一次。正在跑的那一次還要用，不動。 */
  const tidy = () => {
    if (running) return;
    // 寫到一半當掉、換名失敗留下的。
    try { rmSync(`${stateFile}.tmp`, { force: true }); } catch { options.log.warn('accounting.remove-failed'); }
    if (!existsSync(stateFile)) return;
    const age = daysSince(readState()?.runs[0]?.day ?? '', taipei(nowMs()).slice(0, 10));
    if (age >= 0 && age <= KEEP_DAYS) return;
    try { dropState(); } catch { options.log.warn('accounting.remove-failed'); }
  };

  let ready: Promise<void> | undefined;
  let expiring: ReturnType<typeof setInterval> | undefined;
  /** 做不成不擋伺服器啟動、不擋這次跑。 */
  const begin = () => (ready ??= (async () => {
    expiring = setInterval(tidy, options.expireEveryMs ?? EXPIRE_EVERY_MS);
    expiring.unref?.();
    if (!existsSync(dir)) return;
    try { await cleanupAccounting(dir, options.log, options.session?.platform); } catch { options.log.warn('accounting.cleanup-failed'); }
    if (!(await removeLeft(dir, scratchDir))) options.log.warn('accounting.remove-failed');
    tidy();
  })());

  /** 這一次能不能跑：順序、日子與時間不對就說原因（不然三次比出來的沒有意義）。回比對用的隨機值與前面幾次的。 */
  const checkOrder = (run: ProbeRun, today: string, time: string): { salt: string; runs: SavedRun[] } => {
    const fresh = () => ({ salt: randomBytes(32).toString('hex'), runs: [] });
    if (run === 'test') return fresh();
    if (run === '1') {
      if ([0, 6].includes(new Date(`${today}T00:00:00Z`).getUTCDay())) throw new AdminError('今天是週末：第 1 次要在交易日的 15:00 以後跑（只想先試能不能用，跑 accounting-probe test）');
      if (time < RUN_1_FROM) throw new AdminError(`第 1 次要在 ${RUN_1_FROM} 以後跑（只想先試能不能用，跑 accounting-probe test）`);
      return fresh();
    }
    const state = readState();
    const salt = options.secret(SALT_NAME);
    if (!state?.runs.length || !salt) throw new AdminError('找不到第 1 次的紀錄（沒跑過，或過了隔天已經刪掉）：先跑 accounting-probe 1（三次要在同一個交易日與隔天早上）');
    const n = Number(run);
    const first = state.runs[0]!;
    if (n === 2 && first.day !== today) throw new AdminError('第 2 次要和第 1 次同一天（20:30 以後）：日子過了就從第 1 次重新來');
    if (n === 2 && time < RUN_2_FROM) throw new AdminError(`第 2 次要在 ${RUN_2_FROM} 以後跑`);
    if (n === 3 && first.day === today) throw new AdminError('第 3 次要在第 1 次的隔天早上（08:30 之前）跑');
    return { salt, runs: state.runs.filter((r) => r.run < n) };
  };

  const execute = async (run: ProbeRun, state: { salt: string; runs: SavedRun[] }, signal: AbortSignal, progress: (text: string) => void): Promise<ProbeResult> => {
    const began = performance.now();
    const seconds = () => Math.round((performance.now() - began) / 100) / 10;
    const stamp = taipei(nowMs());
    const [day, time] = [stamp.slice(0, 10), stamp.slice(11, 16)];
    const before = options.market();
    const result: ProbeResult = { run, day, time, opened: false, startSeconds: 0, totalSeconds: 0, memoryMB: null, market: { samePid: true, connected: before.connected, drops: 0 }, saved: 'none' };
    let identifiers: Identifiers = { account: [], person: [], name: [], branch: [] };
    const sampler = options.platform.measure.sampler();
    const pause = options.probe?.sleep ?? wait;
    let timer: ReturnType<typeof setInterval> | undefined;
    let linksBefore: number | undefined;
    let closedAt = began;
    /** 問不到、丟錯、要停了都當成不知道：不等卡住的那一次。 */
    const links = () => new Promise<number | undefined>((resolve) => {
      if (signal.aborted) { resolve(undefined); return; }
      const stop = () => resolve(undefined);
      signal.addEventListener('abort', stop, { once: true });
      options.connections().then(resolve, stop).finally(() => signal.removeEventListener('abort', stop));
    });
    try {
      linksBefore = await links();
      progress('啟動帳務的 shioaji、登入');
      const opened = await openAccountingSession({ secret: options.secret, dir, scratchDir, today: () => taipei(nowMs()).slice(0, 10), log: options.log, signal, ...options.session });
      result.startSeconds = seconds();
      if (!opened.ok) {
        if (opened.reason === 'unlocked') options.onUnlocked?.();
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
          // 伺服器要停了、只查到一半的不存：不蓋掉前面完整的那一份。
          if (run !== 'test' && !signal.aborted && Object.keys(outcome.fingerprint).length) {
            const runs = [...state.runs, { run: Number(run), day, time, print: outcome.fingerprint }];
            if (runs.length > 1) result.compare = compareRuns(runs);
            if (run === '3') {
              const notes = [...(runs.some((r) => r.run === 2) ? [] : ['noSecond' as const]), ...(time >= RUN_3_BEFORE ? ['late' as const] : [])];
              if (notes.length) result.notes = notes;
            }
            // 第 3 次和第 1 次查到的種類都對得上才算完，不然留著再跑一次。庫存賣光了就沒有明細，不算少。
            const { fingerprint } = outcome;
            const sameKind = (k: string) => k in fingerprint || (k.endsWith('.positionDetail') && fingerprint[k.replace('Detail', 's')]?.rows === 0);
            const done = run === '3' && Object.keys(runs[0]!.print).every(sameKind);
            if (done) dropState(); else {
              // 新的一輪換新的隨機值：先刪舊的雜湊，舊雜湊不會配到新的值。
              if (run === '1') { dropState(); await options.store(SALT_NAME, state.salt).catch(() => { throw Object.assign(new Error(), { code: 'vault' }); }); }
              writeState({ v: 1, runs });
            }
            result.saved = done ? 'deleted' : 'kept';
          }
        } finally {
          progress('關掉帳務的 shioaji、登出');
          clearInterval(timer);
          result.logout = await session.close();
          closedAt = performance.now();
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
    result.left = await scanAndRemove(dir, scratchDir, { ...identifiers, key: keys });
    if (result.saved === 'none' && readState()?.runs.length) result.saved = 'earlier';
    result.totalSeconds = seconds();
    // 它的檔刪掉之後才等：裡面有帳號與身分證字號，不多留。
    if (result.opened) {
      progress('看永豐那邊的連線退回去了沒');
      for (let i = 0; !signal.aborted; i++) {
        const now = await links();
        const waited = Math.max(i * CONNECTIONS_WAIT_MS, performance.now() - closedAt) / 1000;
        result.connections = { ...(linksBefore === undefined ? {} : { before: linksBefore }), ...(now === undefined ? {} : { after: now }), waited: Math.round(waited) };
        if (linksBefore === undefined || (now !== undefined && now <= linksBefore) || waited >= CONNECTIONS_MAX_S) break;
        await pause(CONNECTIONS_WAIT_MS, signal);
      }
    }
    const after = options.market();
    result.market = { samePid: before.pid === after.pid, connected: after.connected, drops: after.drops - before.drops };
    // 最後一關：結果裡看得到帳號、身分證字號、姓名或金鑰的開頭，整份不給。
    const text = JSON.stringify(result);
    if ([...identifiers.account, ...identifiers.person, ...identifiers.name, ...identifiers.branch, ...keys].some((w) => w.length >= 2 && text.includes(w))) {
      return { run, day, time, opened: result.opened, startSeconds: result.startSeconds, totalSeconds: result.totalSeconds, memoryMB: null, market: result.market, saved: result.saved, blocked: true };
    }
    return result;
  };

  const start = (run: ProbeRun) => {
    if (closed) throw new AdminError('伺服器正在停');
    if (running) throw new AdminError('上一次的 accounting-probe 還在跑：等它跑完');
    if (options.gate?.holder) throw new AdminError('每天的帳務收集正在跑：等它跑完（accounting-status 看得到）');
    const stamp = taipei(nowMs());
    prepare();
    const state = checkOrder(run, stamp.slice(0, 10), stamp.slice(11, 16));
    const stop = new AbortController();
    const job = { run, progress: '準備', startedAt: performance.now(), stop, done: Promise.resolve() };
    running = job;
    if (options.gate) options.gate.holder = 'probe';
    last = undefined;
    job.done = (async () => {
      try {
        await begin();
        last = await execute(run, state, stop.signal, (text) => { job.progress = text; });
        const r = last.report;
        const kinds = (r?.detail ?? []).flatMap((a) => Object.values(a.kinds));
        options.log.info('accounting.probe', {
          run, opened: last.opened, reason: last.failure?.reason ?? null, accounts: r?.detail.length ?? 0, requests: r?.requests ?? 0,
          failed: kinds.reduce((a, k) => a + (k.calls - k.ok), 0), stopped: r?.stopped ?? null, seconds: last.totalSeconds, logout: last.logout ?? null, blocked: last.blocked === true,
        });
      } catch { options.log.warn('accounting.probe-failed', { run }); } finally { running = undefined; if (options.gate) options.gate.holder = undefined; }
    })();
  };

  const halt = async () => {
    if (!running) return;
    running.stop.abort();
    // 保底：第一次下載程式時停不下來，不讓它拖住伺服器關機（留下的程序下次啟動時清）。
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([running.done, new Promise<void>((resolve) => { wait = setTimeout(resolve, CLOSE_MS); })]);
    clearTimeout(wait);
  };

  return {
    begin,
    halt,
    command: (args): ProbeStatus => {
      tidy();
      if (args.action === 'start') {
        if (!(PROBE_RUNS as readonly unknown[]).includes(args.run)) throw new AdminError('要寫 test、1、2 或 3');
        start(args.run as ProbeRun);
      } else if (args.action !== 'status') throw new AdminError('看不懂的指令');
      if (running) return { running: true, run: running.run, progress: running.progress, seconds: Math.round((performance.now() - running.startedAt) / 1000) };
      return { running: false, ...(last ? { result: last } : {}) };
    },
    async close() {
      closed = true;
      clearInterval(expiring);
      await halt();
    },
  };
}
