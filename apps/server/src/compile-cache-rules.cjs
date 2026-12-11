'use strict';
// 把 Node 轉好的 TypeScript 與編好的程式存起來，下次啟動直接用（Node 的 compile cache；記憶體那一串，
// docs/tasks/server-memory.md 3.3）。伺服器直接跑 .ts，每次啟動主執行緒與兩個儲存的背景執行緒都要各載入一次 Node 去掉型別的工具
// （WebAssembly）再轉一次全部的程式，三個加起來多佔約 30～40 MB，而且載入之後放不掉。存起來之後只有程式改過的那幾個檔要重轉。
//
// 這個檔是一般的 JS（CommonJS）：服務的啟動參數用 --require 在 main.ts 之前載入 compile-cache-preload.cjs，先檢查、再開，
// main.ts 自己也就不必轉（連 Node 去掉型別的工具都不用載入，比載入 main.ts 之後才開少約 15 MB）。不用環境變數 NODE_COMPILE_CACHE 開：
// 那會在任何檢查之前就生效（獨立查核第一到四輪）。
// - 放在伺服器資料夾（--data-dir）的 cache/compile/。沒給 --data-dir、資料夾還不存在（第一次啟動）、在 git 的工作樹裡（開發時）、
//   自我檢查，都不開，照原本的方式跑。
// - cache/、cache/compile/ 與裡面的每一層都不能是連結（符號連結、目錄連結點；Windows 的目錄連結點 lstat 也當成符號連結），
//   真正的位置要就在伺服器資料夾裡：連到別處的話，寫得進那裡的人就能換掉伺服器要跑的程式。不是的話不開。
// - 信任的範圍：伺服器資料夾只有服務帳號、SYSTEM、Administrators 寫得進去（installer/dev-service.ps1 鎖的）；服務跑的 repo 本身
//   使用者自己的帳號就改得動（安裝腳本〈開發用的限制〉），放在伺服器資料夾裡的轉好的程式不會比它更容易被換掉。
// - 背景執行緒照 Node 的預設共用 process.env：開成之後把 NODE_COMPILE_CACHE 設成同一個資料夾，背景執行緒啟動時就用（已經檢查過的）。
// - Node 自己比對每個檔的內容：程式改過的檔不會用到舊的；換了 Node 的版本會另開一個子資料夾（舊的留著，一份約 3 MB）。
// - 任何一步出錯都不開、不影響啟動。啟動時 main.ts 再用 checkActive 對一次 Node 實際用的資料夾（外面設了環境變數也擋得到）。
const nodeModule = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

/** 伺服器資料夾裡放的位置。 */
const CACHE_PARTS = ['cache', 'compile'];

/** 參數裡的伺服器資料夾：最後一個 --data-dir（伺服器讀參數也是後面的算）；沒有是 undefined。 */
function dataDirArg(argv) {
  let found;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length) found = argv[++i];
    else if (arg.startsWith('--data-dir=')) found = arg.slice('--data-dir='.length);
  }
  return found;
}

/** 伺服器資料夾的真正位置：完整的路徑、已經存在、不在 git 的工作樹裡（往上每一層都沒有 .git）才回傳。 */
function realDataDir(dir) {
  if (!dir || !path.isAbsolute(dir) || !fs.existsSync(dir)) return undefined;
  const real = fs.realpathSync.native(dir);
  for (let p = real; ; p = path.dirname(p)) {
    if (fs.existsSync(path.join(p, '.git'))) return undefined;
    if (path.dirname(p) === p) break;
  }
  return real;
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

/** 伺服器資料夾（真正的路徑）底下的 cache/compile 能不能用；還不存在的部分不算（Node 開的時候自己建）。 */
function cleanCacheTree(dataDir) {
  const cache = path.join(dataDir, CACHE_PARTS[0]);
  const compile = path.join(cache, CACHE_PARTS[1]);
  const top = plainDirectory(cache);
  if (top === 'missing') return true;
  if (top !== true) return false;
  const inner = plainDirectory(compile);
  if (inner === 'missing') return true;
  if (inner !== true || !noLinksInside(compile)) return false;
  // 伺服器資料夾已經是真正的路徑（realpath.native 給的是磁碟上的寫法）：底下這兩層沒經過連結，真正的路徑就一字不差。
  return fs.realpathSync.native(compile) === compile;
}

/** 照參數找存的位置：能用才回傳（不建立）。自我檢查（CI 在乾淨的部署上跑）不寫任何東西：不回傳。出錯是 undefined。 */
function cacheDirFor(argv) {
  try {
    if (argv.includes('--self-check')) return undefined;
    const dataDir = realDataDir(dataDirArg(argv));
    return dataDir && cleanCacheTree(dataDir) ? path.join(dataDir, ...CACHE_PARTS) : undefined;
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

const ACTIVE_PROBLEM = '轉好的程式存的資料夾不是伺服器資料夾的 cache\\compile，或路上、裡面有連結：不啟動。'
  + '服務設定裡如果有環境變數 NODE_COMPILE_CACHE，拿掉它再啟動服務';

/**
 * Node 已經開了（active 是 Node 實際用的版本資料夾）：看那個路徑本身 cache、compile、版本資料夾每一層都不是連結、compile 裡面也沒有
 * 連結，compile 的真正路徑就是參數給的伺服器資料夾的 cache/compile（Windows 的短檔名、大小寫不同的寫法換成真正的路徑再比；
 * 伺服器資料夾那一層本身是連到同一個地方的連結也一樣，位置相同）。自我檢查也照樣看。
 * 對不上、或檢查出錯，回傳原因（main.ts 印出來、不啟動：存的程式可能被換過，已經載入的不能收回）；沒開或對得上是 undefined。
 */
function checkActive(argv, active) {
  if (!active) return undefined;
  try {
    const dataDir = realDataDir(dataDirArg(argv));
    const compile = path.dirname(active);
    const cache = path.dirname(compile);
    const ok = dataDir !== undefined
      && [cache, compile, active].every((p) => plainDirectory(p) === true)
      && noLinksInside(compile)
      && fs.realpathSync.native(compile) === path.join(dataDir, ...CACHE_PARTS);
    return ok ? undefined : ACTIVE_PROBLEM;
  } catch {
    return ACTIVE_PROBLEM;
  }
}

module.exports = { CACHE_PARTS, cacheDirFor, checkActive, enable };
