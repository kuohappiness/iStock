// 把 Node 轉好的 TypeScript 與編好的程式存起來，下次啟動直接用（Node 的 module.enableCompileCache；記憶體那一串，
// docs/tasks/results/server-memory.md）：伺服器直接跑 .ts，每次啟動主執行緒與兩個儲存的背景執行緒都要各載入一次 Node 去掉型別的工具
// （WebAssembly）再轉一次全部的程式，三個加起來多佔約 30～40 MB，而且載入之後放不掉。存起來之後只有程式改過的那幾個檔要重轉。
// - 放在伺服器資料夾的 cache/compile/：那個資料夾只有伺服器的帳號讀寫得到（裝成服務時 installer/dev-service.ps1 鎖起來的）。
//   不放共用的暫存資料夾：寫得進去的人就能換掉伺服器要跑的程式。同樣的理由，cache/、cache/compile/ 與底下的版本資料夾都不能是
//   連結（符號連結、目錄連結點），真正的位置要就在伺服器資料夾裡（獨立查核第 1 點）；不是的話不開。
// - 裝成服務時由服務設定的環境變數 NODE_COMPILE_CACHE 開（node 一啟動就開，連 main.ts 都不必再轉，比伺服器檢查資料夾還早）：
//   安裝腳本寫進去之前先檢查過；啟動時 main.ts 再用 checkActiveCompileCache 對一次，對不上就不啟動。
// - 資料夾還不存在（第一次啟動）、不能用（在 git 的工作樹裡之類，run.ts 會說原因、不啟動）就不開，照原本的方式跑。
// - 背景執行緒用環境變數 NODE_COMPILE_CACHE 接到同一個資料夾（Worker 照 Node 的預設共用 process.env）。
// - Node 自己比對每個檔的內容：程式改過的檔不會用到舊的；換了 Node 的版本會另開一個子資料夾（舊的留著，一份約 3 MB）。
// - 開不開得成都不影響啟動：失敗就照原本的方式跑。
import module from 'node:module';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { currentPlatform } from './platform/index.ts';
import type { Platform } from './platform/index.ts';
import { checkDataDir } from './storage/data-dir.ts';

/** 伺服器資料夾裡放的位置。 */
export const COMPILE_CACHE_DIR = ['cache', 'compile'] as const;

/** 照啟動參數找伺服器的資料夾：已經存在、能用才回傳（不建立）。 */
export function compileCacheDir(argv: readonly string[], options: { env: Readonly<Record<string, string | undefined>>; home: string; platform: Platform }): string | undefined {
  let configured: string | undefined;
  try {
    const { values } = parseArgs({ args: [...argv], strict: false, options: { 'data-dir': { type: 'string' }, 'self-check': { type: 'boolean' } } });
    // 自我檢查（CI 在乾淨的部署上跑）不寫任何東西。
    if (values['self-check']) return undefined;
    configured = typeof values['data-dir'] === 'string' ? values['data-dir'] : undefined;
  } catch {
    return undefined;
  }
  let dir: string;
  try {
    dir = configured ?? options.platform.defaultDataDir(options.env, options.home);
  } catch {
    return undefined;
  }
  if (!existsSync(dir)) return undefined;
  const checked = checkDataDir(dir, options.platform);
  if (!checked.ok) return undefined;
  const cache = join(checked.dir, ...COMPILE_CACHE_DIR);
  return realDirectory(checked.dir, COMPILE_CACHE_DIR, options.platform, true) ? cache : undefined;
}

/**
 * 伺服器資料夾（已經換成真正的路徑）底下的這幾層：每一層都不是連結（Windows 的目錄連結點 lstat 也當成符號連結）、是資料夾，
 * 真正的位置就是這裡。allowMissing：還不存在的部分不算（Node 開的時候自己建）。
 */
function realDirectory(dataDir: string, parts: readonly string[], platform: Platform, allowMissing: boolean): boolean {
  let path = dataDir;
  for (const part of parts) {
    path = join(path, part);
    let st;
    try {
      st = lstatSync(path);
    } catch (error) {
      if (allowMissing && (error as { code?: unknown }).code === 'ENOENT') return true;
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  try {
    return platform.pathKey(realpathSync.native(path)) === platform.pathKey(path);
  } catch {
    return false;
  }
}

/**
 * Node 已經開了（服務設定的環境變數，node 一啟動就開）：用的資料夾要是照參數找到的那一個（cache/compile/ 底下 Node 的版本資料夾），
 * 路上沒有連結。對不上回傳原因（main.ts 印出來、不啟動：存的程式可能被換過，已經載入的不能收回）；沒開或對得上是 undefined。
 */
export function checkActiveCompileCache(argv: readonly string[], active: string | undefined, options: { env: Readonly<Record<string, string | undefined>>; home: string; platform: Platform }): string | undefined {
  if (!active) return undefined;
  const expected = compileCacheDir(argv, options);
  let real: string | undefined;
  try {
    // 換成真正的路徑再比（Windows 的短檔名、大小寫不同的寫法）；經過連結到別處的，真正的路徑就不一樣。
    real = realpathSync.native(dirname(active));
  } catch {
    real = undefined;
  }
  const ok = expected !== undefined && real !== undefined
    && options.platform.pathKey(real) === options.platform.pathKey(expected)
    && realDirectory(dirname(dirname(expected)), [...COMPILE_CACHE_DIR, basename(active)], options.platform, false);
  return ok ? undefined
    : '轉好的程式存的資料夾（環境變數 NODE_COMPILE_CACHE）不是伺服器資料夾的 cache\\compile，或路上有連結：不啟動。用系統管理員身分跑一次服務安裝腳本的 -Update（會檢查並改好），再啟動服務';
}

/** main.ts 啟動時對 Node 已經開的（module.getCompileCacheDir）。 */
export function checkStartupCompileCache(argv: readonly string[]): string | undefined {
  return checkActiveCompileCache(argv, module.getCompileCacheDir(), { env: process.env, home: homedir(), platform: currentPlatform() });
}

/** 開啟存起來重用（主執行緒，加上之後開的背景執行緒）。回傳用的資料夾；沒開是 undefined。 */
export function enableServerCompileCache(argv: readonly string[], env: Record<string, string | undefined> = process.env): string | undefined {
  // 啟動時就給了環境變數：Node 已經照它開了（main.ts 用 checkActiveCompileCache 對過），不另外改。
  if (env.NODE_COMPILE_CACHE) return undefined;
  const dir = compileCacheDir(argv, { env, home: homedir(), platform: currentPlatform() });
  if (!dir) return undefined;
  const result = module.enableCompileCache(dir);
  const { ENABLED, ALREADY_ENABLED } = module.constants.compileCacheStatus;
  if ((result.status !== ENABLED && result.status !== ALREADY_ENABLED) || !result.directory) return undefined;
  env.NODE_COMPILE_CACHE = result.directory;
  return result.directory;
}
