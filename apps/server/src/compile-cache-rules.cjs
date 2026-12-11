'use strict';
// 把 Node 轉好的 TypeScript 與編好的程式存起來，下次啟動直接用（Node 的 compile cache；記憶體那一串，
// docs/tasks/server-memory.md 3.3）。伺服器直接跑 .ts，每次啟動主執行緒與兩個儲存的背景執行緒都要各載入一次 Node 去掉型別的工具
// （WebAssembly）再轉一次全部的程式，三個加起來多佔約 30～40 MB，而且載入之後放不掉。存起來之後只有程式改過的那幾個檔要重轉。
//
// 這個檔是一般的 JS（CommonJS）：服務的啟動參數用 --require 在 main.ts 之前載入 compile-cache-preload.cjs，先檢查、再開，
// main.ts 自己也就不必轉（連 Node 去掉型別的工具都不用載入，比載入 main.ts 之後才開少約 15 MB）。不用環境變數 NODE_COMPILE_CACHE 開：
// 那會在任何檢查之前就生效（獨立查核第一到四輪）。
// - 存在參數 --compile-cache-dir 給的資料夾。服務的安裝腳本（installer/dev-service.ps1）給的是服務資料夾底下的 cache：
//   上一層只有 SYSTEM、Administrators 寫得進去，這一層多給服務帳號（Node 寫進去要用），別的帳號都寫不進去。不放在伺服器資料夾：
//   伺服器資料夾可以由使用者指定、可能是共用的磁碟或還原的備份，權限不一定是安裝腳本設的（獨立查核第五輪）。
// - 信任的範圍：寫得進這個資料夾的只有服務帳號自己、SYSTEM、Administrators，它們本來就能用服務帳號執行程式；參數本身在只有
//   系統管理員改得動的服務設定裡（和 --data-dir、--serve-status-dir 一樣）。
// - 沒給參數、資料夾不存在（不替它建：權限要由安裝腳本設）、不是完整的路徑、自我檢查，都不開，照原本的方式跑。
// - 資料夾本身與裡面的每一層都不能是連結（符號連結、目錄連結點；Windows 的目錄連結點 lstat 也當成符號連結）：
//   連到別處的話，寫得進那裡的人就能換掉伺服器要跑的程式。不是的話不開。
// - 背景執行緒照 Node 的預設共用 process.env：開成之後把 NODE_COMPILE_CACHE 設成同一個資料夾，背景執行緒啟動時就用（已經檢查過的）。
// - Node 自己比對每個檔的內容：程式改過的檔不會用到舊的；換了 Node 的版本會另開一個子資料夾（舊的留著，一份約 3 MB）。
// - 任何一步出錯都不開、不影響啟動。啟動時 main.ts 再用 checkActive 對一次 Node 實際用的資料夾（外面設了環境變數也擋得到）。
const nodeModule = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

/** 給存放位置的參數。 */
const CACHE_FLAG = '--compile-cache-dir';

/** 參數裡存放的位置：最後一個 --compile-cache-dir（伺服器讀參數也是後面的算；-- 之後的不是選項，不看）；沒有是 undefined。 */
function cacheDirArg(argv) {
  let found;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === CACHE_FLAG && i + 1 < argv.length) found = argv[++i];
    else if (arg.startsWith(`${CACHE_FLAG}=`)) found = arg.slice(CACHE_FLAG.length + 1);
  }
  return found;
}

/** 不是連結的資料夾：true；不存在：'missing'；其他（連結、檔案、讀不到）：false。 */
function plainDirectory(p) {
  try {
    const st = fs.lstatSync(p);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (error) {
    return error && error.code === 'ENOENT' ? 'missing' : false;
  }
}

/** 資料夾裡（一層一層往下，不跟著連結走）沒有任何連結。 */
function noLinksInside(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory() && !noLinksInside(path.join(dir, entry.name))) return false;
  }
  return true;
}

/**
 * 參數給的位置能不能用：完整的路徑（Windows 要有磁碟代號：只有 \ 開頭的是看目前的磁碟）、已經存在、本身與裡面都沒有連結，
 * 而且真正的位置就是這個寫法（上層經過連結的話，真正的位置會不一樣）。能用回傳那個路徑，不能是 undefined。
 */
function usableDir(argv) {
  const dir = cacheDirArg(argv);
  if (!dir || !path.isAbsolute(dir) || path.resolve(dir) !== dir) return undefined;
  const ok = plainDirectory(dir) === true && fs.realpathSync.native(dir) === dir && noLinksInside(dir);
  return ok ? dir : undefined;
}

/** 照參數找存的位置：能用才回傳（不建立）。自我檢查（CI 在乾淨的部署上跑）不寫任何東西：不回傳。出錯是 undefined。 */
function cacheDirFor(argv) {
  try {
    return argv.includes('--self-check') ? undefined : usableDir(argv);
  } catch {
    return undefined;
  }
}

/** 開（compile-cache-preload.cjs 叫）。回傳用的資料夾；沒開是 undefined。 */
function enable(argv, env) {
  // 外面已經開了（環境變數）：不另外開，main.ts 會檢查。
  if (nodeModule.getCompileCacheDir() || env.NODE_COMPILE_CACHE) return undefined;
  const dir = cacheDirFor(argv);
  if (!dir) return undefined;
  try {
    const result = nodeModule.enableCompileCache(dir);
    const { ENABLED, ALREADY_ENABLED } = nodeModule.constants.compileCacheStatus;
    if ((result.status !== ENABLED && result.status !== ALREADY_ENABLED) || !result.directory) return undefined;
    env.NODE_COMPILE_CACHE = result.directory;
    return result.directory;
  } catch {
    return undefined;
  }
}

const ACTIVE_PROBLEM = '轉好的程式存的資料夾不是參數 --compile-cache-dir 給的，或裡面有連結：不啟動。'
  + '服務設定或系統的環境變數裡如果有 NODE_COMPILE_CACHE，拿掉它再啟動服務';

/**
 * Node 已經開了（active 是 Node 實際用的版本資料夾）：參數給的位置要能用（同 usableDir），而且 active 的上一層一字不差就是它
 * （經過連結的別名也不算：連結之後可能被換掉）。自我檢查也照樣看。
 * 對不上、或檢查出錯，回傳原因（main.ts 印出來、不啟動：存的程式可能被換過，已經載入的不能收回）；沒開或對得上是 undefined。
 */
function checkActive(argv, active) {
  if (!active) return undefined;
  try {
    const dir = usableDir(argv);
    const ok = dir !== undefined
      && plainDirectory(active) === true
      && path.resolve(path.dirname(active)) === dir;
    return ok ? undefined : ACTIVE_PROBLEM;
  } catch {
    return ACTIVE_PROBLEM;
  }
}

module.exports = { CACHE_FLAG, cacheDirFor, checkActive, enable };
