// 外層腳本的共用位置與「有沒有在用」的判斷（docs/agents/hooks-and-tools.md〈Gemini 雲端的外層腳本〉）。
// 提交前的檢查（tools/check.mjs、tools/leak-scan.mjs）與接力卡（tools/relay.mjs）都從這裡知道：這裡該裝外層腳本、卻沒經過它，就擋下。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

export const INSTALL = 'node tools/cloud-guard/install.mjs';
/** 外層腳本叫真的 git 時帶的環境變數，git 會傳給 git hook：hook 看得出這次有沒有經過外層腳本（用完整路徑叫 git 就沒有）。 */
export const MARK = 'ISTOCK_CLOUD_GUARD';

/** 一定要包的兩支；下面兩支有裝才包（只擋寫 GitHub 的 API，抓網頁照樣能用）。 */
export const TOOLS = ['git', 'gh'];
export const HTTP_TOOLS = ['curl', 'wget'];

/** 裝到家目錄的檔：外層腳本跑起來要用到的。 */
export const APP = ['.claude/hooks', 'tools/cloud-guard', 'tools/leak-scan.mjs', 'tools/commit-progress.mjs'];

export const guardHome = (env = process.env) => join(env.HOME || homedir(), '.istock-guard');
export const binDir = (home) => join(home, 'bin');
export const readManifest = (home) => { try { return JSON.parse(readFileSync(join(home, 'manifest.json'), 'utf8')); } catch { return undefined; } };

/**
 * 這裡是不是一定要經過外層腳本。不去認「這是哪一家的雲端」（認錯就靜靜地放行），反過來只認已經有別的攔截、或本來就不用的：
 * Claude（自己的 hook）、GitHub Actions、Windows 與 Mac。其他的 Linux 一律要。
 */
export function needsGuard({ env = process.env, platform = process.platform } = {}) {
  return platform === 'linux' && env.CLAUDE_CODE_REMOTE !== 'true' && !env.CLAUDECODE && env.GITHUB_ACTIONS !== 'true';
}

const HOW = `在這個 repo 跑 ${INSTALL}，再開一個新的指令重做`;

/** git hook 用：這次的 git 有沒有經過外層腳本。沒問題回傳 undefined，不然回傳原因與怎麼做。 */
export function hookGuardProblem({ env = process.env, platform = process.platform } = {}) {
  if (!needsGuard({ env, platform })) return undefined;
  const id = readManifest(guardHome(env))?.id;
  if (id && env[MARK] === id) return undefined;
  return id
    ? `這次的 git 沒有經過外層腳本（用了完整路徑，或 PATH 不對），執行前的攔截沒有跑。直接打 git，不要寫完整路徑；還是不行就${HOW}`
    : `這裡還沒裝 git、gh 的外層腳本，執行前的攔截沒有跑。${HOW}`;
}

/** PATH 上第一個叫這個名字的檔（換成真正的路徑）；skip 是不看的資料夾。 */
export function findOnPath(name, { env = process.env, skip } = {}) {
  const real = (path) => { try { return realpathSync(path); } catch { return path; } };
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir || (skip && real(dir) === real(skip))) continue;
    // 沒有執行權限的，shell 會跳過它找下一個。
    try { accessSync(join(dir, name), constants.X_OK); return join(real(dir), name); } catch { /* 下一個資料夾 */ }
  }
  return undefined;
}

/** 接力卡用：打 git、gh 時會不會走到外層腳本。沒問題回傳 undefined。 */
export function shellGuardProblem({ env = process.env, platform = process.platform } = {}) {
  if (!needsGuard({ env, platform })) return undefined;
  const home = guardHome(env);
  let bin = binDir(home);
  try { bin = realpathSync(bin); } catch { return `這裡還沒裝 git、gh 的外層腳本，先不要動手。${HOW}`; }
  const wrapped = Object.keys(readManifest(home)?.real ?? {});
  const missed = [...new Set([...TOOLS, ...wrapped])].filter((name) => dirname(findOnPath(name, { env }) ?? '') !== bin);
  if (!readManifest(home)?.id || missed.length) return `外層腳本裝了卻沒在用（${missed.join('、') || '設定檔讀不了'}），先不要動手。${HOW}`;
  return undefined;
}
