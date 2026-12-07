// FinLab 的帳號（docs/tasks/finlab-adapter.md 3.2、3.3）：登入與 Python 執行環境，給之後的 FinLab 模組群用。
// 2026-12-07 起 FinLab 不再補日 K 與除權息（歷史日 K 改由交易所的資料與 K 棒資料模組提供），這裡只剩登入。
// - 登入：子程序把登入網址交回伺服器，使用者那邊的 istock-admin 用瀏覽器打開；成功後三樣憑證存進保管處，畫面與 log 只有結果的種類。
// - 一次只有一個子程序；伺服器結束時一起結束。
import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Micros } from '@istock/sdk';
import { FINLAB_VERSION, PYTHON_VERSION, UV_VERSION } from './pins.ts';
import type { FinlabPlatform } from './platform/index.ts';
import type { RunHelperOptions } from './runner.ts';
import { runHelper } from './runner.ts';
import type { RuntimeResult } from './runtime.ts';

export const FINLAB_SECRETS = { refreshToken: 'finlab.refresh-token', sessionId: 'finlab.session-id', apiKey: 'finlab.api-key' } as const; // leak-ok: 保管處裡的名稱，不是憑證

export interface AccountLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export interface FinlabAccountStatus {
  credentials: boolean;
  running: 'login' | undefined;
  versions: { uv: string; python: string; finlab: string };
}

export interface FinlabAccountOptions {
  /** 放 Python 與子程序家目錄的資料夾（伺服器資料夾的 finlab/）。 */
  root: string;
  /** istock_finlab.py 的路徑。 */
  script: string;
  platform: FinlabPlatform;
  secret(name: string): string | undefined;
  setSecret(name: string, value: string): Promise<void>;
  log: AccountLogger;
  systemNow(): Micros;
  /** 裝好 Python 執行環境（測試換成假的）；signal 在伺服器結束時取消。 */
  ensureRuntime(signal: AbortSignal): Promise<RuntimeResult>;
  /** 給子程序的額外環境變數（測試：假的 finlab 套件的位置）。 */
  extraEnv?: Record<string, string>;
  spawn?: RunHelperOptions['spawn'];
  loginTimeoutMs?: number;
}

export interface FinlabAccount {
  /** 清掉上次留下的登入暫存資料夾。 */
  start(): void;
  stop(): Promise<void>;
  status(): FinlabAccountStatus;
  /** 開始登入：回 FinLab 的登入網址（使用者那邊的 istock-admin 用瀏覽器打開）。 */
  loginStart(): Promise<{ url: string }>;
  /** 等登入結束（成功時三樣憑證已經存進保管處）。 */
  loginWait(): Promise<{ result: string }>;
}

export function createFinlabAccount(options: FinlabAccountOptions): FinlabAccount {
  let running: 'login' | undefined;
  let current: Promise<unknown> | undefined;
  let stopped = false;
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
  const credentials = () => [FINLAB_SECRETS.refreshToken, FINLAB_SECRETS.sessionId, FINLAB_SECRETS.apiKey].every((name) => Boolean(options.secret(name)));
  const env = (home: string) => {
    mkdirSync(join(home, 'temp'), { recursive: true });
    return { ...options.platform.baseEnv(home), PYTHONDONTWRITEBYTECODE: '1', ...options.extraEnv };
  };

  const runLogin = async (home: string, gotUrl: (url: string) => void): Promise<string> => {
    let result = 'noCredentials';
    // 任何例外（裝 Python、刪資料夾、存保管處）都只變成結果的種類：等網址的那一邊一定會結束，不會有沒人接的拒絕。
    try {
      removeLoginHomes();
      const runtime = await runtimeReady();
      if (!runtime.ok) return `runtime-${runtime.reason}`;
      let child: { kill(): boolean } | undefined;
      kill = () => { child?.kill(); };
      const outcome = await runHelper({
        python: runtime.python, script: options.script, env: env(home), input: { job: 'login' }, timeoutMs: options.loginTimeoutMs ?? 6 * 60_000,
        spawn: (command, args, spawnOptions) => {
          const spawned = (options.spawn ?? defaultSpawn)(command, args, spawnOptions);
          child = spawned;
          if (stopped) spawned.kill();
          return spawned;
        },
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
      return result;
    } catch {
      return result === 'ok' ? result : 'other';
    } finally {
      kill = undefined;
      removeDir(home);
    }
  };

  return {
    start() {
      if (!stopped) removeLoginHomes();
    },
    async stop() {
      stopped = true;
      abort.abort();
      kill?.();
      await current?.catch(() => undefined);
    },
    status: () => ({ credentials: credentials(), running, versions: { uv: UV_VERSION, python: PYTHON_VERSION, finlab: FINLAB_VERSION } }),
    async loginStart() {
      if (login && running === 'login') return { url: await login.url };
      if (running || stopped) throw new Error(running ? 'busy' : 'stopped');
      let gotUrl!: (url: string) => void;
      let failUrl!: (reason: string) => void;
      const url = new Promise<string>((resolve, reject) => { gotUrl = resolve; failUrl = (r) => reject(new Error(r)); });
      url.catch(() => undefined);
      running = 'login';
      const done = runLogin(join(options.root, `login-${options.systemNow()}`), gotUrl).then((result) => {
        failUrl(result);
        options.log.info('finlab.login-end', { result });
        return result;
      }).finally(() => { running = undefined; current = undefined; });
      current = done;
      done.catch(() => undefined);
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
  };
}
