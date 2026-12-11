// 把 Node 轉好的 TypeScript 與編好的程式存起來，下次啟動直接用（Node 的 module.enableCompileCache；記憶體那一串，
// docs/tasks/results/server-memory.md）：伺服器直接跑 .ts，每次啟動主執行緒與兩個儲存的背景執行緒都要各載入一次 Node 去掉型別的工具
// （WebAssembly）再轉一次全部的程式，三個加起來多佔約 30～40 MB，而且載入之後放不掉。存起來之後只有程式改過的那幾個檔要重轉。
// - 放在伺服器資料夾的 cache/compile/：那個資料夾只有伺服器的帳號讀寫得到（裝成服務時 installer/dev-service.ps1 鎖起來的）。
//   不放共用的暫存資料夾：寫得進去的人就能換掉伺服器要跑的程式。
// - 資料夾還不存在（第一次啟動）、不能用（在 git 的工作樹裡之類，run.ts 會說原因、不啟動）就不開，照原本的方式跑。
// - 背景執行緒用環境變數 NODE_COMPILE_CACHE 接到同一個資料夾（Worker 照 Node 的預設共用 process.env）。
// - Node 自己比對每個檔的內容：程式改過的檔不會用到舊的；換了 Node 的版本會另開一個子資料夾（舊的留著，一份約 3 MB）。
// - 開不開得成都不影響啟動：失敗就照原本的方式跑。
import module from 'node:module';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  return checked.ok ? join(checked.dir, ...COMPILE_CACHE_DIR) : undefined;
}

/** 開啟存起來重用（主執行緒，加上之後開的背景執行緒）。回傳用的資料夾；沒開是 undefined。 */
export function enableServerCompileCache(argv: readonly string[], env: Record<string, string | undefined> = process.env): string | undefined {
  // 啟動時就給了環境變數：Node 已經照它開了，不另外改。
  if (env.NODE_COMPILE_CACHE) return undefined;
  const dir = compileCacheDir(argv, { env, home: homedir(), platform: currentPlatform() });
  if (!dir) return undefined;
  const result = module.enableCompileCache(dir);
  const { ENABLED, ALREADY_ENABLED } = module.constants.compileCacheStatus;
  if ((result.status !== ENABLED && result.status !== ALREADY_ENABLED) || !result.directory) return undefined;
  env.NODE_COMPILE_CACHE = result.directory;
  return result.directory;
}
