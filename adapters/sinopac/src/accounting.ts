// 帳務專用的 `shioaji`（docs/tasks/accounting.md 第 0 段、第 6 節第 1 點）：用另一把只勾帳務的金鑰另外開一支，查完就關。
// - 和看盤那支完全分開：自己的金鑰（保管處裡另外兩個名稱）、自己的埠、自己的資料夾（程式、工作資料夾、登入暫存、log、狀態檔）。
//   沒有帳務的金鑰就不開，不會改用看盤那把；兩把一樣也不開。
// - 帳務的路徑只在這裡的清單（ACCOUNTING_ALLOWED），只有查詢；看盤那支的清單（wire.ts）一條帳務路徑都沒有。
// - 帶金鑰的請求送出去之前：聽那個埠的是自己開的那一個、只聽 127.0.0.1（和看盤那支同一套判斷），而且 /api/v1/info 說是正式模式、
//   下單鎖開著（AC-0-2）。有一項不對就關掉，一個帳務查詢都不送。
// - 不自動重啟：它自己結束了就是這次沒成功，由呼叫的人說原因（反覆登入會用掉券商的登入次數）。
// - close() 之後程序結束、向永豐登出、清掉它的登入暫存；開到一半失敗也一樣。
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { join } from 'node:path';
import { harnessLocked } from './adapter.ts';
import { ensureBinary } from './binary.ts';
import { createShioajiClient } from './client.ts';
import type { ShioajiClient } from './client.ts';
import { SHIOAJI_PINS, SHIOAJI_VERSION } from './pins.ts';
import type { ShioajiPin } from './pins.ts';
import { currentPlatform } from './platform/index.ts';
import type { SinopacPlatform } from './platform/index.ts';
import { cleanupStale, createShioajiProcess } from './process.ts';
import type { ExitInfo, LaunchStep, ShioajiEnvOptions } from './process.ts';
import { judgeListeners, logoutShioaji, proxyWouldIntercept, SINOPAC_SECRETS } from './source.ts';
import type { EnvReader, LogoutResult } from './source.ts';
import type { WireInfo } from './wire.ts';

/** 保管處裡的名稱（istock-admin set-secret 用這兩個名稱存）。 */
export const ACCOUNTING_SECRETS = { apiKey: 'sinopac-accounting.api-key', secretKey: 'sinopac-accounting.secret-key' } as const; // leak-ok: 保管處裡的名稱，不是金鑰
/** 💡 帳務那支聽的埠（伺服器 8700、看盤那支 8701）。 */
export const DEFAULT_ACCOUNTING_PORT = 8702;

/** 帳務那支只能叫這幾個：狀態、帳戶、用量、商品清單（查代號是哪個市場），與帳務的查詢。下單的路徑一條都沒有。 */
export const ACCOUNTING_ALLOWED: readonly (readonly [method: 'GET' | 'POST', path: string])[] = [
  ['GET', '/api/v1/health'],
  ['GET', '/api/v1/info'],
  ['GET', '/api/v1/auth/accounts'],
  ['GET', '/api/v1/auth/usage'],
  ['GET', '/api/v1/data/contracts'],
  ['POST', '/api/v1/portfolio/account_balance'],
  ['POST', '/api/v1/portfolio/margin'],
  ['POST', '/api/v1/portfolio/position_unit'],
  ['POST', '/api/v1/portfolio/position_detail'],
  ['POST', '/api/v1/portfolio/profit_loss'],
  ['POST', '/api/v1/portfolio/profit_loss_detail'],
  ['POST', '/api/v1/portfolio/settlements'],
  ['POST', '/api/v1/portfolio/list_dividends'],
];
export const isAccountingAllowed = (method: string, path: string): boolean => ACCOUNTING_ALLOWED.some(([m, p]) => m === method && p === path);

/** 啟動加登入最多等多久（登入完才開 HTTP）。 */
const START_TIMEOUT_MS = 120_000;
const POLL_MS = 500;
const REQUEST_TIMEOUT_MS = 60_000;
/** 清掉上次留下的程序之後，等它放開埠。 */
const PORT_FREE_MS = 5_000;

type Log = { info(event: string, fields?: Record<string, unknown>): void; warn(event: string, fields?: Record<string, unknown>): void };

export interface AccountingSessionOptions {
  /** 從伺服器的保管處讀。 */
  secret(name: string): string | undefined;
  /** 帳務那支自己的資料夾，只有伺服器的帳號讀得到（呼叫的人先建好）。 */
  dir: string;
  /** shioaji 自己寫的檔放這裡（也先建好）；沒給就放 dir。 */
  scratchDir?: string | undefined;
  /** 系統時鐘的台北日期（一天最多啟動幾次照這個算）。 */
  today(): string;
  /** 伺服器要停了：不等了，關掉。 */
  signal?: AbortSignal | undefined;
  port?: number | undefined;
  platform?: SinopacPlatform | undefined;
  pin?: ShioajiPin | undefined;
  log?: Log | undefined;
  /** 接下來要做哪一步（量伺服器停在哪一步用）。 */
  onStep?: ((step: LaunchStep) => void) | undefined;
  /** 成功的回應怎麼讀（client.ts 的 parse）。 */
  parse?: ((text: string, path: string) => unknown) | undefined;
  /** 測試換掉。 */
  download?: ((url: string) => Promise<Uint8Array>) | undefined;
  spawn?: ((file: string, args: readonly string[], options: SpawnOptions) => ChildProcess) | undefined;
  pollMs?: number | undefined;
  startTimeoutMs?: number | undefined;
  portFreeMs?: number | undefined;
  logoutTimeoutMs?: number | undefined;
  requestTimeoutMs?: number | undefined;
  readEnv?: EnvReader | undefined;
  execArgv?: readonly string[] | undefined;
}

/**
 * 沒開成的原因：proxy 伺服器有代理設定；noKey 沒有帳務的金鑰；sameKey 和看盤那把一樣；portBusy 埠被佔；unreadable 查不到誰在聽；
 * binary 程式拿不到或雜湊不對；process 起不來；exited 自己結束了；listener 聽埠的不是它或不只 127.0.0.1；timeout 等太久；
 * info 問不到狀態；simulation 不是正式模式；unlocked 下單鎖沒開；cancelled 伺服器要停了。
 */
export type AccountingOpenFailure = 'proxy' | 'noKey' | 'sameKey' | 'portBusy' | 'unreadable' | 'binary' | 'process' | 'exited' | 'listener' | 'timeout' | 'info' | 'simulation' | 'unlocked' | 'cancelled';

export interface AccountingSession {
  /** 只叫得到 ACCOUNTING_ALLOWED 的用戶端；關掉或程序結束後一律不送。 */
  client: ShioajiClient;
  pid: number;
  /** 程序還在跑。 */
  alive(): boolean;
  /** 自己結束了的話，結束代碼與種類（不含原文）。 */
  exit(): ExitInfo | undefined;
  close(): Promise<LogoutResult>;
}

export type AccountingOpenResult = { ok: true; session: AccountingSession } | { ok: false; reason: AccountingOpenFailure; detail?: string; exit?: ExitInfo };

export interface AccountingDirs { bin: string; work: string; home: string; logs: string; stateFile: string }
/** scratch：shioaji 自己寫的（log 有身分證字號）放另一個資料夾；沒給就和程式放一起。 */
export const accountingDirs = (dir: string, scratch = dir): AccountingDirs => ({
  bin: join(dir, 'bin', SHIOAJI_VERSION), work: join(scratch, 'work'), home: join(scratch, 'home'), logs: join(scratch, 'logs'), stateFile: join(dir, 'shioaji-state.json'),
});

/** 從輸出抽出來的錯誤碼裡，有連續兩個以上數字的不要：帳號、分公司代碼也可能長成大寫字母、數字加底線，這時還不知道帳號是什麼，沒東西可比。 */
const safeCodes = (codes: readonly string[]): string[] => codes.filter((c) => !/\d{2}/.test(c));
const safeFields = (fields: Record<string, unknown> | undefined) => (Array.isArray(fields?.codes) ? { ...fields, codes: safeCodes(fields.codes.map(String)) } : fields);
/** log 的事件名稱換成 accounting. 開頭，和看盤那支分得開；錯誤碼先過濾。 */
const accountingLog = (log: Log | undefined): Log | undefined => log && {
  info: (event, fields) => log.info(event.replace(/^sinopac\./, 'accounting.'), safeFields(fields)),
  warn: (event, fields) => log.warn(event.replace(/^sinopac\./, 'accounting.'), safeFields(fields)),
};

/** 伺服器上次當掉時留下來的帳務程序：啟動時清掉（它的環境變數帶著金鑰，不留著）。 */
export function cleanupAccounting(dir: string, log?: Log, platform: SinopacPlatform = currentPlatform()): Promise<void> {
  return cleanupStale(accountingDirs(dir).stateFile, platform, accountingLog(log));
}

/** 開一支帳務的 `shioaji`，確認過才交出去；不成就關乾淨、說原因。同一時間只開一支由呼叫的人保證。 */
export async function openAccountingSession(options: AccountingSessionOptions): Promise<AccountingOpenResult> {
  const platform = options.platform ?? currentPlatform();
  const pin = options.pin ?? SHIOAJI_PINS[platform.target];
  const port = options.port ?? DEFAULT_ACCOUNTING_PORT;
  const pollMs = options.pollMs ?? POLL_MS;
  const dirs = accountingDirs(options.dir, options.scratchDir);
  const log = accountingLog(options.log);
  const cancelled = () => options.signal?.aborted === true;
  const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

  if (proxyWouldIntercept(options.readEnv ?? ((name) => process.env[name]), options.execArgv ?? process.execArgv)) return { ok: false, reason: 'proxy' };
  const apiKey = options.secret(ACCOUNTING_SECRETS.apiKey);
  const secretKey = options.secret(ACCOUNTING_SECRETS.secretKey);
  if (!apiKey || !secretKey) return { ok: false, reason: 'noKey' };
  if (apiKey === options.secret(SINOPAC_SECRETS.apiKey) || secretKey === options.secret(SINOPAC_SECRETS.secretKey)) return { ok: false, reason: 'sameKey' };

  await cleanupStale(dirs.stateFile, platform, log);
  for (const until = Date.now() + (options.portFreeMs ?? PORT_FREE_MS); ;) {
    const list = await platform.listeners(port);
    if (list === undefined) return { ok: false, reason: 'unreadable' };
    if (list.length === 0) break;
    if (Date.now() >= until) return { ok: false, reason: 'portBusy' };
    await sleep(pollMs);
  }

  options.onStep?.('verify');
  const binary = await ensureBinary({ pin, dir: dirs.bin, ...(options.download ? { download: options.download } : {}) });
  if (!binary.ok) return { ok: false, reason: 'binary', detail: binary.reason };
  if (cancelled()) return { ok: false, reason: 'cancelled' };

  const env: ShioajiEnvOptions = { port, credentials: { apiKey, secretKey }, production: true, homeDir: dirs.home, logDir: dirs.logs, platformEnv: platform.baseEnv(dirs.home) };
  let pid: number | undefined;
  let ended = false;
  let failure: string | undefined;
  let exit: ExitInfo | undefined;
  let verified = false;
  let closing: Promise<LogoutResult> | undefined;
  const proc = createShioajiProcess({
    pin, binaryPath: binary.path, workDir: dirs.work, stateFile: dirs.stateFile, env, platform, today: options.today,
    onState: (next) => {
      if (next.kind === 'running') pid = next.pid;
      if (next.kind !== 'restarting' && next.kind !== 'failed') return;
      ended = true;
      if (next.kind === 'failed') failure = next.reason;
      exit ??= next.lastExit && { ...next.lastExit, codes: safeCodes(next.lastExit.codes) };
      // 不自動重啟（也不等到隔天再啟動）。
      void proc.stop().catch(() => {});
    },
    ...(options.spawn ? { spawn: options.spawn } : {}), ...(log ? { log } : {}), ...(options.onStep ? { onStep: options.onStep } : {}),
  });
  const alive = () => !ended && !closing;
  const close = (): Promise<LogoutResult> => (closing ??= (async () => {
    // 開不成、中途停下的也從這裡關：關程序的停頓不算到前一步。
    options.onStep?.('close');
    // 結束失敗（例如狀態檔寫不進去）也照樣往下登出。
    await proc.stop().catch(() => {});
    if (pid === undefined) return 'skipped';
    return logoutShioaji({ binaryPath: binary.path, pin, workDir: dirs.work, env, timeoutMs: options.logoutTimeoutMs, spawn: options.spawn, log });
  })());
  const fail = async (reason: AccountingOpenFailure, detail?: string): Promise<AccountingOpenResult> => {
    await close();
    log?.warn('accounting.open-failed', { reason, ...(detail ? { detail } : {}) });
    return { ok: false, reason, ...(detail ? { detail } : {}), ...(exit ? { exit } : {}) };
  };

  try { await proc.start(); } catch (error) { return fail('process', String((error as { code?: unknown } | undefined)?.code ?? 'start')); }
  const deadline = Date.now() + (options.startTimeoutMs ?? START_TIMEOUT_MS);
  /** 還沒好就等一下再看；要停就回原因。 */
  const stopReason = (): AccountingOpenFailure | undefined => (cancelled() ? 'cancelled' : ended ? (failure ? 'process' : 'exited') : Date.now() >= deadline ? 'timeout' : undefined);
  for (;;) {
    const stop = stopReason();
    if (stop) return fail(stop, failure);
    const list = await platform.listeners(port);
    if (list?.length && pid !== undefined && !ended) {
      const judged = judgeListeners(list, pid);
      if (judged.kind === 'ok') break;
      return fail('listener', judged.kind === 'other' ? `foreign=${judged.foreign} notLoopback=${judged.notLoopback}` : undefined);
    }
    await sleep(pollMs);
  }

  const client = createShioajiClient({ port, auth: () => `${apiKey}:${secretKey}`, canSend: () => verified && alive(), allowed: isAccountingAllowed, timeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, parse: options.parse });
  for (;;) {
    // /api/v1/info 不帶金鑰；剛開始聽時可能還沒好，等到期限為止。
    const info = await client.get<WireInfo>('/api/v1/info');
    if (info.ok && typeof info.value === 'object' && info.value !== null) {
      // 先看鎖：伺服器看到沒開就要把閘關上，不能被別的原因蓋掉。
      if (!harnessLocked(info.value)) return fail('unlocked');
      if (info.value.simulation !== false) return fail('simulation');
      break;
    }
    const stop = stopReason();
    if (stop) return fail(stop === 'timeout' ? 'info' : stop, failure);
    await sleep(pollMs);
  }
  if (cancelled() || ended || pid === undefined) return fail(cancelled() ? 'cancelled' : 'exited');
  verified = true;
  log?.info('accounting.open');
  return { ok: true, session: { client, pid, alive, exit: () => exit, close } };
}
