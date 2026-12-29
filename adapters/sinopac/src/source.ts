// 永豐的來源接上伺服器（docs/tasks/skeleton.md 第 8 段、8-1）：把 `shioaji` 程序（process.ts）、連它的用戶端（client.ts）
// 與轉接器（adapter.ts）接成伺服器用的一個 Adapter。
// - 金鑰從伺服器的保管處拿（secret()），只放進 `shioaji` 子程序的環境變數與每個請求的標頭；沒有金鑰就不啟動、狀態寫成 noKey。
// - 程式：每次啟動前拿固定版本、核對雜湊（binary.ts）。放程式、工作資料夾、狀態檔的 programDir 與放它的登入暫存與 log 的
//   privateDir，由伺服器先建好、權限只給伺服器的帳號（這裡不設權限）。
// - canSend（6a 審查、8-1）：程序在跑，而且聽那個埠的全部都是自己啟動的那一個程序、只聽 127.0.0.1，才送帶金鑰的請求。
//   程序每次（重新）啟動都重新確認；確認之前、或埠被別的程式佔住時一律不送。
// - 伺服器正常停下（close()）時，程序結束之後跑 `shioaji utils token clean --all`：先向永豐登出、再清掉登入暫存（8-1 補做）。
// - recover()（核心看出行情停了卻沒斷線，docs/tasks/stale-feed.md 3.5）：重開 SSE、重送訂閱；這一段第 2 次 missed（快照查得到、
//   串流卻沒送來）起改成重啟 shioaji（上限與間隔在 process.ts 的 recycle()，超過就只重開 SSE）。查不到快照（unreachable，多半是網路）
//   不算進 missed、也不重啟：登入會失敗，白白用掉一天 5 次的重啟。
// - relogin()（核心換日後拿不到今天的參考價）：換日那一刻 shioaji 的商品資料還是前一天的，之後會不會自己換 💡 還不知道
//   （docs/tasks/skeleton.md〈平台事實〉），開盤前還拿不到時重啟它重新登入，當成保險；和 recover 共用 recycle() 的上限與間隔（一天 3 次、隔 10 分鐘、留一次給當掉的重啟）。
// - allowed()（Linux 部署的下單鎖驗過之前，docs/tasks/linux-host.md 第 4 段）：回 false 就不啟動；正在跑的停掉、登出。每 ALLOWED_POLL_MS 看一次，准了自己啟動。
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { join } from 'node:path';
import type { Adapter, AdapterDetails, AdapterResult, Bar, CatalogEntry, DetailRequest, HistoryBarRequest, Instrument, InstrumentDay, InstrumentId, LiveKind, MarketData, Micros, RecoverRequest, Snapshot, SourceUsage, Venue } from '@istock/sdk';
import { createSinopacAdapter, sourceVenues } from './adapter.ts';
import type { SinopacAdapter, SinopacAdapterOptions } from './adapter.ts';
import { ensureBinary, verifyBinary } from './binary.ts';
import type { BinaryResult } from './binary.ts';
import { createShioajiClient } from './client.ts';
import type { ShioajiClient } from './client.ts';
import { US_BATCH_MS } from './us.ts';
import { SHIOAJI_PINS, SHIOAJI_VERSION } from './pins.ts';
import type { ShioajiPin } from './pins.ts';
import { buildEnv, createShioajiProcess, findDotEnv, RECYCLES_PER_DAY } from './process.ts';
import type { ShioajiEnvOptions, ShioajiProcess, ShioajiState } from './process.ts';
import { currentPlatform } from './platform/index.ts';
import type { Listener, SinopacPlatform } from './platform/index.ts';
import { SOURCE } from './wire.ts';

/** 保管處裡的名稱（istock-admin set-secret 用這兩個名稱存）。 */
export const SINOPAC_SECRETS = { apiKey: 'sinopac.api-key', secretKey: 'sinopac.secret-key' } as const; // leak-ok: 保管處裡的名稱，不是金鑰
/** 💡 shioaji 聽的埠（伺服器對裝置是 8700）。 */
export const DEFAULT_SHIOAJI_PORT = 8701;
const LISTENER_POLL_MS = 500;
/** 前 120 次每 pollMs 查一次，之後還沒確認就改成每 10 秒查一次（程序還在跑就不放棄）。 */
const LISTENER_POLL_FAST = 120;
const LISTENER_POLL_SLOW_MS = 10_000;
/** 沒有金鑰時每 10 秒再看一次保管處（第一次啟動一定還沒有金鑰：伺服器要在跑才能 set-secret）。 */
const KEY_RETRY_MS = 10_000;
/** 現在准不准跑，隔多久看一次。 */
const ALLOWED_POLL_MS = 2_000;
/** 停下時的登出最多等 6 秒（服務的 WinSW 等 30 秒；實際要多久待實機量，log 的 ms）。 */
const LOGOUT_TIMEOUT_MS = 6_000;
/** 登出並清掉登入暫存（`shioaji utils token clean --help`：--all 會先向永豐登出）。金鑰只放環境變數，不放參數。 */
export const LOGOUT_ARGS = ['utils', 'token', 'clean', '--all'] as const;

export type SourceState =
  | { kind: 'idle' }
  | { kind: 'noKey' }
  /** 現在不准用真的金鑰（options.allowed）：不啟動。 */
  | { kind: 'notAllowed' }
  /** 伺服器的環境有代理設定、會把往 127.0.0.1 的請求（帶著金鑰）送給代理：不啟動（補審 N3）。 */
  | { kind: 'proxy' }
  | { kind: 'binary'; reason: Exclude<BinaryResult, { ok: true }>['reason'] }
  | { kind: 'process'; process: ShioajiState };

/** 讀一個環境變數（只讀需要的那幾個，不把整個環境傳來傳去）。 */
export type EnvReader = (name: string) => string | undefined;

/**
 * Node 開了「照環境變數走代理」（NODE_USE_ENV_PROXY 或 --use-env-proxy）、有 HTTP 的代理、NO_PROXY 又沒涵蓋 127.0.0.1 時，
 * fetch 會把往 shioaji 的請求連同 Authorization（金鑰與密鑰）送給代理。只認寫明的 127.0.0.1 與 *（其他寫法當成沒涵蓋，往安全的方向錯）。
 */
export function proxyWouldIntercept(read: EnvReader, execArgv: readonly string[] = []): boolean {
  const flag = (v: string | undefined) => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
  const enabled = flag(read('NODE_USE_ENV_PROXY')) || execArgv.includes('--use-env-proxy') || /(^|\s)--use-env-proxy(\s|=|$)/.test(read('NODE_OPTIONS') ?? '');
  const proxy = read('HTTP_PROXY') || read('http_proxy');
  if (!enabled || !proxy) return false;
  // 大小寫兩個都設時，Node 用哪一個依平台與版本而定：有設的每一個都要涵蓋才算。
  // 帶埠號的（127.0.0.1:3000）只排除那個埠，不算涵蓋（shioaji 的埠可以改）。
  const covers = (value: string) => value.split(/[\s,]+/).map((e) => e.trim().toLowerCase()).some((e) => e === '*' || e === '127.0.0.1');
  const lists = [read('NO_PROXY'), read('no_proxy')].filter((v): v is string => v !== undefined);
  return lists.length === 0 || !lists.every(covers);
}

export type ListenerCheck =
  | { kind: 'waiting' }
  | { kind: 'ok'; pid: number }
  /** 有別的程序在聽、或自己的那一個聽在 127.0.0.1 以外。 */
  | { kind: 'other'; listeners: number; foreign: number; notLoopback: number }
  | { kind: 'unreadable' }
  | { kind: 'timeout' };

/** 聽那個埠的（至少一個）是不是全部都是 pid、只聽 127.0.0.1。 */
export function judgeListeners(list: readonly Listener[], pid: number): ListenerCheck {
  const foreign = list.filter((l) => l.pid !== pid).length;
  const notLoopback = list.filter((l) => l.address !== '127.0.0.1').length;
  return list.length > 0 && foreign === 0 && notLoopback === 0 ? { kind: 'ok', pid } : { kind: 'other', listeners: list.length, foreign, notLoopback };
}

export interface SinopacSourceOptions {
  emit(data: MarketData): void;
  systemNow(): Micros;
  /** 從伺服器的保管處讀。 */
  secret(name: string): string | undefined;
  /** 放程式（bin/<版本>/）、工作資料夾（work/）與狀態檔的資料夾。 */
  programDir: string;
  /** 放 SJ_HOME_PATH（home/）與 SJ_LOG_DIR（logs/）的資料夾：只有伺服器的帳號讀得到。 */
  privateDir: string;
  port?: number;
  /** 正式模式（第 8 段接行情）；false 是模擬模式（握手時看模擬模式有沒有行情）。 */
  production: boolean;
  /** 現在准不准用真的金鑰（見檔頭）；沒給就是不用管。 */
  allowed?: (() => boolean) | undefined;
  /** 系統時鐘的台北日期（重啟次數照這個算）。 */
  today(): string;
  platform?: SinopacPlatform;
  pin?: ShioajiPin;
  log?: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
  /** 伺服器有開期貨市場才給（adapter.ts）。 */
  futures?: SinopacAdapterOptions['futures'];
  /** 伺服器有開美股市場才給（us.ts）。 */
  us?: SinopacAdapterOptions['us'];
  /** SSE 的原樣事件（錄行情）。 */
  onRaw?(event: { event: string; data: string }): void;
  /** 測試換掉。 */
  download?: (url: string) => Promise<Uint8Array>;
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  fetch?: typeof fetch;
  listenerPollMs?: number;
  /** 測試換掉：讀伺服器的環境變數與啟動參數（看代理設定）。 */
  readEnv?: EnvReader;
  execArgv?: readonly string[];
  /** 測試換掉：停下時登出最多等多久。 */
  logoutTimeoutMs?: number;
  /** 測試換掉：系統時鐘（毫秒；自動重啟的間隔用）。 */
  nowMs?: () => number;
  allowedPollMs?: number;
}

/**
 * 停下時登出的結果：沒跑（這次沒拿到金鑰與程式；或程式的雜湊不對、有 `.env`，這兩種記 warn）、
 * 成功（結束碼是 0；它向永豐登出失敗時可能照樣清掉本機的暫存、回 0）、失敗（結束碼不是 0、叫不起來）、逾時（停掉它）。
 */
export type LogoutResult = 'skipped' | 'ok' | 'failed' | 'timeout';

export interface SinopacSource extends Adapter {
  readonly state: SourceState;
  readonly listener: ListenerCheck;
  readonly adapter: SinopacAdapter;
  liveKinds(instrument: InstrumentId): readonly LiveKind[] | undefined;
  catalog: SinopacAdapter['catalog'];
  details: SinopacAdapter['details'];
  readonly client: ShioajiClient;
  readonly port: number;
  readonly dirs: { bin: string; work: string; home: string; logs: string };
  /** 資料夾裡的程式和鎖定的雜湊一樣（8-1）。 */
  binaryOk(): boolean;
  /** 平台另外給的那幾個環境變數的名稱。 */
  baseEnvNames(): string[];
  /** 子程序的環境變數的名稱（不含值；8-1）。 */
  envNames(): string[];
  /** 再查一次聽那個埠的（8-1 的檢查用；不改 canSend 的結果）。 */
  listeners(): Promise<Listener[] | undefined>;
  /** 程序與 SSE 都停掉，等程序結束；這次啟動過程式的話，再請它向永豐登出、清掉登入暫存。 */
  close(): Promise<LogoutResult>;
  /** 使用者要求：今天的重啟次數歸零、沒在跑就馬上啟動（例如金鑰生效了）；沒有金鑰時再讀一次保管處。 */
  restartProcess(): void;
  /** 核心看出行情停了卻沒斷線（見檔頭）。 */
  recover(request: RecoverRequest): void;
  /** 換日後商品資料還是前一天的：重啟 shioaji（重新登入、重新下載商品資料），和 recover 共用 process.ts 的 recycle() 上限與間隔。 */
  relogin(): boolean;
}

export interface LogoutOptions {
  binaryPath: string;
  pin: ShioajiPin;
  workDir: string;
  env: ShioajiEnvOptions;
  timeoutMs?: number | undefined;
  spawn?: SinopacSourceOptions['spawn'];
  log?: SinopacSourceOptions['log'];
}

/** 程序結束之後：用同一支程式、同一組環境變數登出並清掉登入暫存。輸出不接（標準錯誤會印金鑰的前 10 個字）。 */
export async function logoutShioaji(options: LogoutOptions): Promise<LogoutResult> {
  const why = !verifyBinary(options.binaryPath, options.pin) ? 'binaryHash' : findDotEnv(options.workDir) ? 'envFile' : undefined;
  // 啟動過卻不登出：登入暫存會留著，記一行看得到。
  if (why) { options.log?.warn('sinopac.logout', { result: 'skipped', reason: why }); return 'skipped'; }
  const spawn = options.spawn ?? nodeSpawn;
  const began = Date.now();
  let child: ChildProcess;
  try {
    child = spawn(options.binaryPath, LOGOUT_ARGS, { cwd: options.workDir, env: buildEnv(options.env), stdio: 'ignore', windowsHide: true });
  } catch {
    options.log?.warn('sinopac.logout', { result: 'failed' });
    return 'failed';
  }
  const result = await new Promise<LogoutResult>((resolve) => {
    // 逾時就強制結束（它的環境變數帶著金鑰，不留著）。
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve('timeout'); }, options.timeoutMs ?? LOGOUT_TIMEOUT_MS);
    child.once('error', () => { clearTimeout(timer); resolve('failed'); });
    child.once('exit', (code) => { clearTimeout(timer); resolve(code === 0 ? 'ok' : 'failed'); });
  });
  const fields = { result, ms: Date.now() - began };
  if (result === 'ok') options.log?.info('sinopac.logout', fields);
  else options.log?.warn('sinopac.logout', fields);
  return result;
}

export function createSinopacSource(options: SinopacSourceOptions): SinopacSource {
  const platform = options.platform ?? currentPlatform();
  const pin = options.pin ?? SHIOAJI_PINS[platform.target];
  const port = options.port ?? DEFAULT_SHIOAJI_PORT;
  const pollMs = options.listenerPollMs ?? LISTENER_POLL_MS;
  const dirs = {
    // 每個版本自己一個資料夾：換版時舊的那一支可能還在跑（Windows 蓋不掉），退回舊版時也不用重新下載。
    bin: join(options.programDir, 'bin', SHIOAJI_VERSION),
    work: join(options.programDir, 'work'),
    home: join(options.privateDir, 'home'),
    logs: join(options.privateDir, 'logs'),
  };
  let state: SourceState = { kind: 'idle' };
  let listener: ListenerCheck = { kind: 'waiting' };
  let proc: ShioajiProcess | undefined;
  let credentials: { apiKey: string; secretKey: string } | undefined;
  /** 這次拿到金鑰、準備啟動的程式（停下時用同一支登出；一天的啟動次數用完、沒真的啟動時也算，順便清掉上次留下的暫存）。 */
  let launched: string | undefined;
  /** close() 之後不再啟動；同時叫兩次 close() 用同一個。 */
  let closing: Promise<LogoutResult> | undefined;
  let running = false;
  /** 每次程序啟動加一：舊的確認不會蓋掉新的。 */
  let generation = 0;
  /** 這一段（核心的 attempt 從 1 算起）收到幾次 missed。 */
  let missed = 0;
  const nowMs = options.nowMs ?? Date.now;

  const envOptions = (): ShioajiEnvOptions => ({
    port, production: options.production, homeDir: dirs.home, logDir: dirs.logs, platformEnv: platform.baseEnv(dirs.home),
    credentials: credentials ?? { apiKey: '', secretKey: '' },
  });

  const canSend = () => running && proc?.state.kind === 'running' && listener.kind === 'ok' && listener.pid === proc.state.pid;
  const client = createShioajiClient({
    port, auth: () => (credentials ? `${credentials.apiKey}:${credentials.secretKey}` : ''), canSend,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    // 只跑台股與台指期的照舊，來一段讀一段。
    batchMs: options.us ? US_BATCH_MS : undefined,
  });
  const adapter = createSinopacAdapter({
    client, expectSimulation: !options.production, emit: options.emit, systemNow: options.systemNow,
    ...(options.onRaw ? { onRaw: options.onRaw } : {}), ...(options.log ? { log: options.log } : {}), futures: options.futures, us: options.us,
  });

  const down = () => {
    for (const venue of sourceVenues(options.futures !== undefined, options.us !== undefined)) options.emit({ type: 'sourceStatus', v: 0, source: SOURCE, ts: options.systemNow(), venue, state: 'down' });
  };

  /** 程序起來之後，等它聽埠，確認聽的全部是它、只在 127.0.0.1。 */
  const verify = async (pid: number, gen: number) => {
    for (let i = 0; ; i++) {
      if (!running || gen !== generation) return;
      const list = await platform.listeners(port);
      if (!running || gen !== generation) return;
      if (list === undefined) {
        listener = { kind: 'unreadable' };
      } else if (list.length > 0) {
        listener = judgeListeners(list, pid);
        if (listener.kind === 'ok') {
          options.log?.info('sinopac.listener-ok');
          return;
        }
      }
      if (i === LISTENER_POLL_FAST) {
        if (listener.kind === 'waiting') listener = { kind: 'timeout' };
        options.log?.warn('sinopac.listener-slow', { result: listener.kind });
      }
      await new Promise((resolve) => { const t = setTimeout(resolve, i < LISTENER_POLL_FAST ? pollMs : LISTENER_POLL_SLOW_MS); t.unref?.(); });
    }
  };

  const onState = (next: ShioajiState) => {
    state = { kind: 'process', process: next };
    generation++;
    listener = { kind: 'waiting' };
    if (next.kind === 'running') void verify(next.pid, generation);
    if (next.kind === 'failed') down();
  };

  const failed = () => { state = { kind: 'binary', reason: 'download' }; down(); };
  /** 正在跑的那一次 start()：等金鑰的計時器、source-restart、stop 後馬上 start 同時來時只跑一次（補審 N2）。 */
  let starting: Promise<void> | undefined;
  /** 上一個程序管理還在結束：新的等它結束再開，不會同時有兩個 shioaji。 */
  let stopping: Promise<void> | undefined;
  const endProcess = (work: Promise<unknown>) => {
    // 結束失敗（例如狀態檔寫不進去）也算結束了：不然之後每次 start 都卡在這裡。
    const ending = work.then(() => {}, () => {});
    stopping = ending;
    void ending.then(() => { if (stopping === ending) stopping = undefined; });
    proc = undefined;
  };
  const startOnce = (): Promise<void> => (starting ??= start().catch(failed).finally(() => { starting = undefined; }));
  const proxied = () => proxyWouldIntercept(options.readEnv ?? ((name) => process.env[name]), options.execArgv ?? process.execArgv);
  const allowed = () => options.allowed?.() ?? true;
  const refuse = () => {
    if (state.kind !== 'notAllowed') { options.log?.warn('sinopac.not-allowed'); down(); }
    state = { kind: 'notAllowed' };
  };
  let watching: ReturnType<typeof setInterval> | undefined;
  /** 准不准變了：不准就停掉正在跑的、登出（登入暫存也清掉）；准了就啟動。 */
  const watch = () => {
    if (!running) return;
    if (allowed()) { if (state.kind === 'notAllowed') void startOnce(); return; }
    generation++;
    listener = { kind: 'waiting' };
    if (proc) {
      adapter.stop();
      endProcess(proc.stop().catch(() => {}).then(logout));
    }
    refuse();
  };
  const start = async (): Promise<void> => {
    if (!allowed()) { refuse(); return; }
    if (proxied()) {
      if (state.kind !== 'proxy') { options.log?.warn('sinopac.proxy-configured'); down(); }
      state = { kind: 'proxy' };
      return;
    }
    const apiKey = options.secret(SINOPAC_SECRETS.apiKey);
    const secretKey = options.secret(SINOPAC_SECRETS.secretKey);
    if (!apiKey || !secretKey) {
      if (state.kind !== 'noKey') { options.log?.warn('sinopac.no-key'); down(); }
      state = { kind: 'noKey' };
      const t = setTimeout(() => { if (running && state.kind === 'noKey') void startOnce(); }, KEY_RETRY_MS);
      t.unref?.();
      return;
    }
    credentials = { apiKey, secretKey };
    const binary = await ensureBinary({ pin, dir: dirs.bin, ...(options.download ? { download: options.download } : {}) });
    if (!running) return;
    if (!binary.ok) {
      state = { kind: 'binary', reason: binary.reason };
      options.log?.warn('sinopac.binary-failed', { reason: binary.reason });
      down();
      return;
    }
    await stopping;
    if (!running || proc) return;
    if (!allowed()) { refuse(); return; }
    // 被換掉的程序管理（stop 之後還在結束的那一個）的狀態通知不算：不然它的「stopped」會蓋掉新的狀態。
    const created: ShioajiProcess = createShioajiProcess({
      pin, binaryPath: binary.path, workDir: dirs.work, stateFile: join(options.programDir, 'shioaji-state.json'),
      env: envOptions(), platform, today: options.today, onState: (next) => { if (proc === created) onState(next); },
      // 當掉之後自己重啟也要再看一次准不准。
      ...(options.allowed ? { spawn: (file, args, spawnOptions) => { if (!allowed()) throw new Error('not allowed'); return (options.spawn ?? nodeSpawn)(file, args, spawnOptions); } } : options.spawn ? { spawn: options.spawn } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
    proc = created;
    launched = binary.path;
    proc.start();
    adapter.start();
  };

  const logout = async (): Promise<LogoutResult> => {
    const binaryPath = launched;
    launched = undefined;
    if (!binaryPath || !credentials) return 'skipped';
    return logoutShioaji({ binaryPath, pin, workDir: dirs.work, env: envOptions(), timeoutMs: options.logoutTimeoutMs, spawn: options.spawn, log: options.log });
  };

  return {
    source: SOURCE,
    get state() { return state; },
    get listener() { return listener; },
    adapter,
    client,
    port,
    dirs,
    binaryOk: () => verifyBinary(join(dirs.bin, pin.fileName), pin),
    baseEnvNames: () => Object.keys(platform.baseEnv(dirs.home)),
    envNames: () => Object.keys(buildEnv(envOptions())).sort(),
    listeners: () => platform.listeners(port),
    start() {
      if (running || closing) return;
      running = true;
      if (options.allowed) {
        clearInterval(watching);
        watching = setInterval(watch, options.allowedPollMs ?? ALLOWED_POLL_MS);
        watching.unref?.();
      }
      void startOnce();
    },
    stop() {
      running = false;
      clearInterval(watching);
      generation++;
      adapter.stop();
      if (proc) endProcess(proc.stop());
    },
    restartProcess() {
      if (!running) return;
      if (proc) { proc.restart(); return; }
      // 沒有程序管理（沒金鑰、程式有問題、代理、或 stop 之後）：照頭來一次。
      void startOnce();
    },
    close() {
      closing ??= (async () => {
        running = false;
        clearInterval(watching);
        generation++;
        adapter.stop();
        // 結束失敗（例如狀態檔寫不進去）也照樣往下登出，和 stop() 一樣。
        if (proc) { const ending = proc.stop().catch(() => {}); proc = undefined; await ending; }
        await stopping;
        return logout();
      })();
      return closing;
    },
    recover(request) {
      if (!running) return;
      // 期貨停了（夜盤）一天最多重啟一次，其餘的次數留給台股：重啟救不回來時，不能讓台股早上沒得用。
      if (request.attempt <= 1) missed = 0;
      if (request.evidence === 'missed') missed++;
      if (request.evidence === 'missed' && missed >= 2 && proc) {
        // 重啟做不成（寫狀態檔、結束程序丟錯）就退回只重開 SSE。結束程序丟錯時今天的次數已經算了一次（保守，不重試）。
        // log 只記錯誤代碼，訊息可能帶路徑。
        let restarted = false;
        try { restarted = proc.recycle(nowMs(), request.secondary ? RECYCLES_PER_DAY - 1 : 0); } catch (error) {
          options.log?.warn('sinopac.recover', { action: 'restart-failed', attempt: request.attempt, code: (error as { code?: unknown } | undefined)?.code });
        }
        if (restarted) {
          options.log?.warn('sinopac.recover', { action: 'restart', attempt: request.attempt });
          return;
        }
      }
      options.log?.info('sinopac.recover', { action: 'stream', attempt: request.attempt, evidence: request.evidence });
      adapter.recover(request);
    },
    relogin() {
      if (!running || !proc) return false;
      // 做不成（寫狀態檔、結束程序丟錯）就回 false，核心照常隔一段時間再查。log 只記錯誤代碼，訊息可能帶路徑。
      let restarted = false;
      try { restarted = proc.recycle(nowMs()); } catch (error) {
        options.log?.warn('sinopac.relogin', { action: 'restart-failed', code: (error as { code?: unknown } | undefined)?.code });
        return false;
      }
      options.log?.warn('sinopac.relogin', { action: restarted ? 'restart' : 'skipped' });
      return restarted;
    },
    subscribe: (instrument: InstrumentId, kind: LiveKind): Promise<AdapterResult<void>> => adapter.subscribe(instrument, kind),
    unsubscribe: (instrument: InstrumentId, kind: LiveKind): Promise<void> => adapter.unsubscribe(instrument, kind),
    liveKinds: (instrument: InstrumentId): readonly LiveKind[] | undefined => adapter.liveKinds(instrument),
    instruments: (): Promise<AdapterResult<{ instruments: Instrument[]; days: InstrumentDay[] }>> => adapter.instruments(),
    catalog: (venue: Venue): Promise<AdapterResult<CatalogEntry[]>> => adapter.catalog(venue),
    details: (instruments: readonly DetailRequest[]): Promise<AdapterResult<AdapterDetails>> => adapter.details(instruments),
    snapshots: (instruments?: readonly InstrumentId[]): Promise<AdapterResult<Snapshot[]>> => adapter.snapshots(instruments),
    historyBars: (request: HistoryBarRequest): Promise<AdapterResult<Bar[]>> => adapter.historyBars(request),
    usage: (): Promise<AdapterResult<SourceUsage>> => adapter.usage(),
  };
}
