// 管理 `shioaji` 程序（docs/tasks/skeleton.md 6a 第 4 點、6-4；D-004 第 2 點）。
// - 每次啟動前核對程式的雜湊（6-5）；工作資料夾有 `.env` 就不啟動（它會讀工作資料夾的 `.env`）。
// - 啟動參數：`server start --auth --no-open`；只聽 127.0.0.1 的指定埠（不是 8080），用 SJ_HTTP_ADDR 給。
// - 環境變數一個一個列出來給，不繼承伺服器的（buildEnv）：這個程式還認得 CORS、公開的 HTTPS 憑證、代理伺服器、憑證檔、
//   Unix socket、AI 代理之類的設定，有幾項找不到時還會改讀 BIND_ADDR、ENABLE_CORS 這種很常見的名稱（〈平台事實〉），
//   電腦上剛好有設就會被打開。金鑰只在這個子程序的環境變數裡，不寫進檔案、參數與 log。
// - 當掉時重啟：💡 從 5 秒起每次加倍，一天（系統時鐘的台北日期）最多 5 次（永豐有登入次數與連線數的限制）；超過就停下、狀態寫出來，
//   之後每 10 分鐘看一次日期，到了隔天自己再啟動（伺服器不用重開）。次數存在狀態檔，伺服器重開也照算。
// - 伺服器啟動時清掉上一次留下來的：狀態檔記著程序編號、啟動時間與程式的路徑，三個都和現在那個編號的程序對得上才結束它，
//   編號被別的程式重用時不會殺錯。
// - 子程序的輸出不接（stdio: ignore）、不寫 log：6b 的哨兵測試看到它的標準錯誤會印出金鑰的前 10 個字（〈平台事實〉）。
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { verifyBinary } from './binary.ts';
import type { ShioajiPin } from './pins.ts';
import type { ProcessInfo, SinopacPlatform } from './platform/types.ts';

export const SHIOAJI_ARGS: readonly string[] = ['server', 'start', '--auth', '--no-open'];
const DEFAULT_PORT = 8080;
const FIRST_BACKOFF_MS = 5_000;
const MAX_RESTARTS_PER_DAY = 5;
const DAY_CHECK_MS = 10 * 60_000;

export interface ShioajiCredentials {
  apiKey: string;
  secretKey: string;
}

export interface ShioajiEnvOptions {
  port: number;
  credentials: ShioajiCredentials;
  /** 骨架接行情用正式模式（第 8 段）；測試與開發用模擬模式。 */
  production: boolean;
  /** 它的登入暫存、商品資料、K 線的快取（只有伺服器的帳號讀得到的資料夾）。 */
  homeDir: string;
  logDir: string;
  /** Windows 執行程式需要的最少幾項（平台給）。 */
  platformEnv: Readonly<Record<string, string>>;
}

/** 子程序的環境變數：就是這幾個，不繼承伺服器的（6-4）。 */
export function buildEnv(options: ShioajiEnvOptions): Record<string, string> {
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65_535 || options.port === DEFAULT_PORT) {
    throw new Error('shioaji 的埠要是 1～65535、而且不是 8080');
  }
  return {
    ...options.platformEnv,
    SJ_API_KEY: options.credentials.apiKey,
    SJ_SEC_KEY: options.credentials.secretKey,
    SJ_HTTP_ADDR: `127.0.0.1:${options.port}`,
    SJ_HTTP_AUTH: 'true',
    SJ_HTTP_CORS: 'false',
    SJ_PRODUCTION: options.production ? 'true' : 'false',
    SJ_LOG_DIR: options.logDir,
    SJ_HOME_PATH: options.homeDir,
    SJ_AGENT_HARNESS: 'false',
    // 只留警告以上：SJ_HTTP_LOG=false 從 1.7.2 起沒有作用，info 的 log 一天可以長到約 100 MB（待握手時驗）。
    RUST_LOG: 'warn',
  };
}

export type ShioajiState =
  | { kind: 'stopped' }
  | { kind: 'starting' }
  | { kind: 'running'; pid: number }
  | { kind: 'restarting'; inMs: number; restartsToday: number }
  | { kind: 'failed'; reason: 'binaryHash' | 'envFile' | 'tooManyRestarts' | 'spawn' };

interface StateFile {
  pid?: number;
  startedAt?: string;
  path?: string;
  /** 重啟的次數算在哪一天（系統時鐘的台北日期）。 */
  day?: string;
  restarts?: number;
}

export interface ShioajiProcessOptions {
  pin: ShioajiPin;
  binaryPath: string;
  /** 工作資料夾（程式資料夾裡，沒有 `.env`）。 */
  workDir: string;
  /** 記程序編號、啟動時間、路徑與今天重啟幾次的檔。 */
  stateFile: string;
  env: ShioajiEnvOptions;
  platform: Pick<SinopacPlatform, 'processInfo' | 'kill'>;
  /** 系統時鐘的台北日期（YYYY-MM-DD）：一天最多重啟幾次照這個算。 */
  today(): string;
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
  /** 測試換掉；預設是 node:child_process 的 spawn。 */
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  onState?(state: ShioajiState): void;
  log?: { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };
}

export interface ShioajiProcess {
  /** 清掉上一次留下來的、核對雜湊、啟動。 */
  start(): void;
  /** 結束它（不再重啟），清掉狀態檔的程序編號。 */
  stop(): Promise<void>;
  readonly state: ShioajiState;
}

export function createShioajiProcess(options: ShioajiProcessOptions): ShioajiProcess {
  const timers = options.timers ?? {
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const spawn = options.spawn ?? nodeSpawn;
  let state: ShioajiState = { kind: 'stopped' };
  let child: ChildProcess | undefined;
  let restartTimer: unknown;
  let stopping = false;

  const setState = (next: ShioajiState) => { state = next; options.onState?.(next); };

  const readState = (): StateFile => {
    try { return JSON.parse(readFileSync(options.stateFile, 'utf8')) as StateFile; } catch { return {}; }
  };
  const writeState = (value: StateFile) => {
    mkdirSync(dirname(options.stateFile), { recursive: true });
    const temp = `${options.stateFile}.tmp`;
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, options.stateFile);
  };

  /** 上一次留下來的：三個都對得上才結束它。 */
  const cleanupStale = () => {
    const saved = readState();
    if (saved.pid === undefined || saved.startedAt === undefined || saved.path === undefined) return;
    const live: ProcessInfo | undefined = options.platform.processInfo(saved.pid);
    if (live && live.startedAt === saved.startedAt && live.path === saved.path) {
      options.platform.kill(saved.pid);
      options.log?.info('sinopac.stale-killed');
    } else if (live) {
      options.log?.warn('sinopac.stale-mismatch');
    }
    const { pid: _pid, startedAt: _s, path: _p, ...rest } = saved;
    writeState(rest);
  };

  const launch = () => {
    if (stopping) return;
    if (!verifyBinary(options.binaryPath, options.pin)) { setState({ kind: 'failed', reason: 'binaryHash' }); return; }
    if (existsSync(join(options.workDir, '.env'))) { setState({ kind: 'failed', reason: 'envFile' }); return; }
    setState({ kind: 'starting' });
    let proc: ChildProcess;
    try {
      proc = spawn(options.binaryPath, SHIOAJI_ARGS, { cwd: options.workDir, env: buildEnv(options.env), stdio: 'ignore', windowsHide: true });
    } catch {
      setState({ kind: 'failed', reason: 'spawn' });
      return;
    }
    child = proc;
    proc.once('error', () => { if (child === proc) onExit(); });
    proc.once('exit', () => { if (child === proc) onExit(); });
    const pid = proc.pid;
    if (pid === undefined) return;
    const info = options.platform.processInfo(pid);
    writeState({ ...readState(), pid, startedAt: info?.startedAt ?? '', path: info?.path ?? options.binaryPath });
    setState({ kind: 'running', pid });
  };

  const onExit = () => {
    child = undefined;
    if (stopping) return;
    const saved = readState();
    const day = options.today();
    const restarts = saved.day === day ? (saved.restarts ?? 0) : 0;
    if (restarts >= MAX_RESTARTS_PER_DAY) {
      options.log?.warn('sinopac.restart-limit', { restarts });
      writeState({ day, restarts });
      setState({ kind: 'failed', reason: 'tooManyRestarts' });
      const waitForNextDay = () => {
        restartTimer = timers.setTimeout(() => {
          restartTimer = undefined;
          if (stopping) return;
          if (options.today() === day) { waitForNextDay(); return; }
          options.log?.info('sinopac.new-day-restart');
          launch();
        }, DAY_CHECK_MS);
      };
      waitForNextDay();
      return;
    }
    const inMs = FIRST_BACKOFF_MS * 2 ** restarts;
    writeState({ day, restarts: restarts + 1 });
    options.log?.warn('sinopac.exited', { restartInMs: inMs, restartsToday: restarts + 1 });
    setState({ kind: 'restarting', inMs, restartsToday: restarts + 1 });
    restartTimer = timers.setTimeout(() => { restartTimer = undefined; launch(); }, inMs);
  };

  return {
    start() {
      stopping = false;
      mkdirSync(options.workDir, { recursive: true });
      cleanupStale();
      launch();
    },
    async stop() {
      stopping = true;
      if (restartTimer !== undefined) timers.clearTimeout(restartTimer);
      const proc = child;
      child = undefined;
      if (proc && proc.exitCode === null && proc.pid !== undefined) {
        const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
        options.platform.kill(proc.pid);
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      }
      const { pid: _pid, startedAt: _s, path: _p, ...rest } = readState();
      if (existsSync(options.stateFile)) writeState(rest);
      setState({ kind: 'stopped' });
    },
    get state() { return state; },
  };
}

/** 狀態檔（測試與管理工具讀）。 */
export function removeStateFile(path: string): void { rmSync(path, { force: true }); }
