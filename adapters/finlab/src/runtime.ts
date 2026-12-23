// Python 執行環境（docs/tasks/finlab-adapter.md 3.2、F1）：鎖定的 uv 裝鎖定的 Python，再照鎖檔（每個檔都帶雜湊）裝套件。
// - 全部放在伺服器資料夾的 finlab/ 底下（服務帳號才讀得到）；不碰電腦上原本有的 Python。
// - 裝好之後寫一個記號檔（uv 版本、Python 版本、鎖檔的雜湊）；三個都一樣、python 也在，下次就不重裝。
// - uv 的設定檔不讀（UV_NO_CONFIG）、只用 uv 自己裝的 Python（UV_PYTHON_PREFERENCE=only-managed），快取也放在 finlab/ 底下。
// - uv 的輸出寫進 finlab/install-output.txt（每次覆蓋）給握手時看；裡面沒有憑證（裝套件時還沒有任何憑證）。
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PYTHON_VERSION, UV_PINS, UV_VERSION } from './pins.ts';
import type { UvPin } from './pins.ts';
import type { FinlabPlatform } from './platform/index.ts';
import { ensureUv, sha256 } from './wheel.ts';

export interface RuntimePaths {
  root: string;
  uvDir: string;
  pythonDir: string;
  venv: string;
  uvCache: string;
  /** FinLab 下載的資料（FileStorage）。 */
  cache: string;
  /** 子程序的家目錄與暫存（FinLab 照預設寫的檔都落在這裡）。 */
  home: string;
  stamp: string;
  output: string;
}

export function runtimePaths(root: string): RuntimePaths {
  return {
    root, uvDir: join(root, 'uv'), pythonDir: join(root, 'python'), venv: join(root, 'venv'), uvCache: join(root, 'uv-cache'),
    cache: join(root, 'cache'), home: join(root, 'home'), stamp: join(root, 'runtime.txt'), output: join(root, 'install-output.txt'),
  };
}

export type RuntimeFailure = 'download' | 'wheelHash' | 'notInWheel' | 'binaryHash' | 'python' | 'venv' | 'packages' | 'other';
export type RuntimeResult = { ok: true; python: string; installed: boolean } | { ok: false; reason: RuntimeFailure };

/** 跑一個指令，回結束代碼（逾時、被取消、啟動不了都是 -1）；輸出接到 output，回來時檔案已經寫完、關好（測試換成假的）。 */
export type RunCommand = (command: string, args: readonly string[], env: Record<string, string>, output: string, signal?: AbortSignal) => Promise<number>;

/** 一個步驟最多等多久（💡 30 分鐘：下載 Python 與套件約幾百 MB）；卡在網路時結束它，不讓排程一直是「在跑」。 */
export const STEP_TIMEOUT_MS = 30 * 60_000;

export const runCommand: RunCommand = (command, args, env, output, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(-1); return; }
  const out = createWriteStream(output, { flags: 'a' });
  // 關好才回：只叫 end() 就回，讀檔的人可能讀到還沒寫完的檔。開不了、寫到一半壞掉的，串流會自己先關。
  const finish = (code: number) => {
    if (out.closed) { resolve(code); return; }
    out.once('close', () => resolve(code));
    out.end();
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch {
    out.on('error', () => {});
    finish(-1);
    return;
  }
  // 不再寫檔，但子程序的輸出要繼續讀掉：沒人讀的話管線滿了它會停在那裡，永遠不結束。
  const detach = () => {
    for (const stream of [child.stdout, child.stderr]) { stream?.unpipe(out); stream?.resume(); }
  };
  out.on('error', detach);
  let settled = false;
  const done = (code: number) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    detach();
    finish(code);
  };
  const abort = () => { child.kill(); done(-1); };
  const timer = setTimeout(abort, STEP_TIMEOUT_MS);
  signal?.addEventListener('abort', abort, { once: true });
  child.stdout?.pipe(out, { end: false });
  child.stderr?.pipe(out, { end: false });
  child.on('error', () => done(-1));
  child.on('close', (code) => done(code ?? -1));
});

export interface EnsureRuntimeOptions {
  root: string;
  lockFile: string;
  platform: FinlabPlatform;
  download?: (url: string) => Promise<Uint8Array>;
  run?: RunCommand;
  /** 伺服器結束時取消（正在跑的那一步跟著結束）。 */
  signal?: AbortSignal;
  /** 測試：換掉鎖定的 uv（預設 UV_PINS 裡這個平台的那一個）。 */
  uvPin?: UvPin;
}

export function runtimeStamp(lockFile: string): string {
  return `uv ${UV_VERSION}\npython ${PYTHON_VERSION}\nlock ${sha256(readFileSync(lockFile))}\n`;
}

export async function ensureRuntime(options: EnsureRuntimeOptions): Promise<RuntimeResult> {
  const p = runtimePaths(options.root);
  const run = options.run ?? runCommand;
  const uv = await ensureUv({ pin: options.uvPin ?? UV_PINS[options.platform.target], dir: p.uvDir, platform: options.platform, ...(options.download ? { download: options.download } : {}) });
  if (!uv.ok) return uv;
  const python = options.platform.venvPython(p.venv);
  const stamp = runtimeStamp(options.lockFile);
  if (existsSync(python) && existsSync(p.stamp) && readFileSync(p.stamp, 'utf8') === stamp) return { ok: true, python, installed: false };

  for (const dir of [p.root, p.home, join(p.home, 'temp'), p.uvCache]) mkdirSync(dir, { recursive: true });
  rmSync(p.stamp, { force: true });
  writeFileSync(p.output, '');
  const env = {
    ...options.platform.baseEnv(p.home),
    UV_CACHE_DIR: p.uvCache, UV_PYTHON_INSTALL_DIR: p.pythonDir, UV_NO_CONFIG: '1', UV_PYTHON_PREFERENCE: 'only-managed', UV_NO_PROGRESS: '1',
    // 不在家目錄放 python 的執行檔、不寫 Windows 的登錄檔（不動電腦上原本的 Python）。
    UV_PYTHON_INSTALL_BIN: '0', UV_PYTHON_INSTALL_REGISTRY: '0',
  };
  if (await run(uv.path, ['python', 'install', PYTHON_VERSION], env, p.output, options.signal) !== 0) return { ok: false, reason: 'python' };
  rmSync(p.venv, { recursive: true, force: true });
  if (await run(uv.path, ['venv', p.venv, '--python', PYTHON_VERSION], env, p.output, options.signal) !== 0) return { ok: false, reason: 'venv' };
  if (await run(uv.path, ['pip', 'sync', '--require-hashes', '--python', python, options.lockFile], env, p.output, options.signal) !== 0) return { ok: false, reason: 'packages' };
  writeFileSync(p.stamp, stamp);
  return { ok: true, python, installed: true };
}
