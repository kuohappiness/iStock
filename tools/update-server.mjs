// 伺服器那台的一鍵更新（D-008 第 6 點：開發期間先做的那一塊；正式的自動更新、簽章與自動退回開放給其他人之前做）。
// 用法（在 repo 的資料夾，先接好 toolchain 的 PATH）：pnpm istock-update [--service <服務名稱>] [--yes] [--dry-run]
// 做的事：
// 1. 只在 main 分支、追蹤的檔沒有改動時做；不然停下、什麼都不動（不碰使用者自己的修改）。
// 2. 抓 origin 的 main，看「上次做完的那一版」到最新版改到哪些檔，決定要做哪幾步（plan()）。
//    上次做完的那一版記在 .git/istock-update.json（每份 clone 自己一份，不進 repo）；中間有人手動 git pull 也照樣補做。
//    沒有紀錄（第一次用）或紀錄不在新版的歷史裡時，三步都做。全部做完才記下新的這一版，失敗了下次再補：
//    - 套件的清單改了 → pnpm install --frozen-lockfile
//    - 網頁 App 用到的檔改了 → pnpm build:web（伺服器每個請求都從打包結果讀，不用重開；開著的 App 會出現「點一下更新」）
//    - 伺服器用到的檔改了 → 重開 Windows 服務：先用自己的帳號（dev-service.ps1 給了伺服器的管理者重開這個服務的權限），
//      不行而且有人在電腦前，才改用系統管理員身分（跳出一次 Windows 的確認視窗）
// 3. 要重開而現在是盤中（台北時間週一到週五 08:30～13:45）：先問一次；不重開就整個不更新（不拉、不打包），收盤後再跑。
//    只更新一半的話，下次再跑時看不出伺服器還沒重開。
// 4. 用 fast-forward 合進來（git merge --ff-only），不改寫歷史。
// --yes：盤中也不問，直接重開。--dry-run：只印要做的步驟，不拉、不跑。
// 沒有人在電腦前（stdin 不是終端機，例如從別的裝置遠端操作電腦時）：不問、不跳確認視窗；盤中要重開時沒加 --yes 就不更新。
// 只用 Node 內建的模組。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE_NAME = /^istock[a-z0-9-]{0,30}$/;

const INSTALL = [/^pnpm-lock\.yaml$/, /^pnpm-workspace\.yaml$/, /(^|\/)package\.json$/];
const WEB = [/^apps\/web\//, /^modules\//, /^packages\//, /^assets\/icons\//];
const SERVER = [/^apps\/server\//, /^adapters\//, /^packages\//];

/** 這次改到的檔 → 要做哪幾步。套件的清單改了，打包與伺服器都可能受影響，兩個都做。 */
export function plan(files) {
  const any = (patterns) => files.some((f) => patterns.some((p) => p.test(f)));
  const install = any(INSTALL);
  return { install, buildWeb: install || any(WEB), restart: install || any(SERVER) };
}

/** 台北時間的盤中（週一到週五 08:30～13:45，前後各留一點）；休市日不另外算，只是多問一次。 */
export function inTradingHours(date) {
  const taipei = new Date(date.getTime() + 8 * 3600_000);
  const day = taipei.getUTCDay();
  const minutes = taipei.getUTCHours() * 60 + taipei.getUTCMinutes();
  return day >= 1 && day <= 5 && minutes >= 8 * 60 + 30 && minutes < 13 * 60 + 45;
}

function defaultRun(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  return result.status ?? 1;
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失敗：${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}

const ALL_STEPS = { install: true, buildWeb: true, restart: true };

/** 記錄檔的位置：.git 資料夾裡（git rev-parse --git-dir 照 cwd 算）。 */
function stateFile(cwd) {
  return join(resolve(cwd, git(cwd, ['rev-parse', '--git-dir'])), 'istock-update.json');
}

/** 上次全部做完的那一版；沒有紀錄或讀不懂就是 undefined。 */
function lastApplied(cwd) {
  const file = stateFile(cwd);
  if (!existsSync(file)) return undefined;
  try {
    const applied = JSON.parse(readFileSync(file, 'utf8')).applied;
    return typeof applied === 'string' && /^[0-9a-f]{40,64}$/.test(applied) ? applied : undefined;
  } catch { return undefined; }
}

const isAncestor = (cwd, a, b) => spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd }).status === 0;

/**
 * Windows：重開服務，回傳服務現在是不是在跑。
 * 1. 先用自己的帳號重開：installer/dev-service.ps1 給了伺服器的管理者（--operator-sid）啟動、停止這個服務的權限，
 *    不跳視窗，從別的裝置遠端操作電腦時也能更新。
 * 2. 沒有權限（舊的安裝沒跑過 -Update）或沒重開成功，而且有人在電腦前（prompt）：改用系統管理員身分，跳出一次 Windows 的確認視窗。
 */
function restartWindowsService(name, run, prompt, log) {
  const running = `if ((Get-Service -Name ${name}).Status -ne 'Running') { exit 1 }`;
  // 沒權限時 Restart-Service 的錯誤訊息很長、看起來像壞掉：接住，只回結束代碼。
  const direct = run('powershell.exe', ['-NoProfile', '-Command',
    `try { Restart-Service -Name ${name} -ErrorAction Stop } catch { exit 2 }; ${running}`]);
  if (direct === 0) return true;
  if (!prompt) return false;
  log('你的帳號還沒有重開這個服務的權限（或沒重開成功）：改用系統管理員身分，請在 Windows 的確認視窗按「是」。');
  // 確認視窗按「否」時 Start-Process 丟錯：Stop 讓它變成 exit 1，不會往下看到舊的服務還在跑就當成功。
  const code = run('powershell.exe', ['-NoProfile', '-Command',
    `$ErrorActionPreference = 'Stop'; ` +
    `$p = Start-Process -FilePath powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile','-Command','Restart-Service -Name ${name}'; ` +
    `if ($p.ExitCode -ne 0) { exit 1 }; ${running}`]);
  return code === 0;
}

/**
 * 更新一次。測試會換掉 run（執行 pnpm 與重開服務）、ask（盤中的確認）、now 與 platform；git 照真的跑。
 * interactive：有人在電腦前（指令列直接跑的時候看 stdin 是不是終端機）。沒有人時不問、不跳確認視窗：
 * 盤中要重開就要加 --yes，重開只用自己帳號的權限（從別的裝置遠端操作電腦時）。
 * 回傳做了什麼：{ status: 'refused' | 'latest' | 'postponed' | 'dry-run' | 'updated' | 'failed', ... }。
 */
export async function update({
  cwd = REPO, service = 'istock', yes = false, dryRun = false, interactive = true, now = new Date(), platform = process.platform,
  run = defaultRun, ask = askYesNo, log = (line) => console.log(line),
} = {}) {
  if (!SERVICE_NAME.test(service)) { log(`服務名稱不對：${service}（要是 istock 開頭的小寫英數字與 -）`); return { status: 'refused' }; }
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'main') { log(`現在在 ${branch} 分支，一鍵更新只在 main 上做；先切回 main（git switch main）。`); return { status: 'refused' }; }
  if (git(cwd, ['status', '--porcelain', '--untracked-files=no'])) {
    log('repo 裡有還沒提交的修改，一鍵更新不動它們；先自己處理（git status 看是哪些檔）。');
    return { status: 'refused' };
  }
  git(cwd, ['fetch', '--quiet', 'origin', 'main']);
  const from = git(cwd, ['rev-parse', 'HEAD']);
  const to = git(cwd, ['rev-parse', 'FETCH_HEAD']);
  if (!isAncestor(cwd, from, to)) {
    log('本機的 main 有 origin 沒有的 commit，沒辦法直接快轉；先自己看一下（git log origin/main..main）。');
    return { status: 'refused' };
  }
  const applied = lastApplied(cwd);
  if (applied === to) { log('已經是最新版。'); return { status: 'latest' }; }
  const known = applied !== undefined && isAncestor(cwd, applied, to);
  const files = known ? git(cwd, ['diff', '--name-only', applied, to]).split('\n').filter(Boolean) : [];
  const steps = known ? plan(files) : ALL_STEPS;
  const todo = [from !== to && '拉新版', steps.install && '裝套件', steps.buildWeb && '打包網頁 App', steps.restart && '重開伺服器'].filter(Boolean);
  log(known
    ? `有新版：從上次更新到現在 ${files.length} 個檔改了。要做：${todo.join('、') || '不用做什麼'}。`
    : `第一次用一鍵更新（或找不到上次更新到哪一版），全部做一次：${todo.join('、')}。`);
  if (dryRun) return { status: 'dry-run', files, steps };
  if (steps.restart && inTradingHours(now) && !yes) {
    if (!interactive) {
      log('現在是盤中，要重開伺服器（行情會斷幾秒），沒有更新。確定現在要更新的話加 --yes 再跑一次。');
      return { status: 'postponed', files, steps };
    }
    const ok = await ask('現在是盤中，重開伺服器時行情會斷幾秒。現在更新嗎？(y/N) ');
    if (!ok) { log('沒有更新。收盤後再跑一次 pnpm istock-update。'); return { status: 'postponed', files, steps }; }
  }
  if (from !== to) git(cwd, ['merge', '--ff-only', '--quiet', to]);
  if (steps.install && run('pnpm', ['install', '--frozen-lockfile'], cwd) !== 0) {
    log('裝套件失敗。新版的程式已經拉下來了，伺服器還在跑舊的；修好再跑 pnpm install --frozen-lockfile。');
    return { status: 'failed', files, steps };
  }
  if (steps.buildWeb && run('pnpm', ['build:web'], cwd) !== 0) {
    log('打包網頁 App 失敗；修好再跑 pnpm build:web。');
    return { status: 'failed', files, steps };
  }
  if (steps.restart) {
    if (platform !== 'win32') {
      log(`伺服器的程式改了，請自己重開伺服器（Windows 上是系統管理員的 PowerShell：Restart-Service ${service}）。`);
    } else if (!restartWindowsService(service, run, interactive, log)) {
      log(interactive
        ? `伺服器沒有重開成功（Windows 的確認視窗按了「否」，或服務起不來）。請用系統管理員的 PowerShell 跑 Restart-Service ${service}。`
        : `伺服器沒有重開成功（你的帳號沒有重開這個服務的權限，或服務起不來）。給權限：在電腦前用系統管理員的 PowerShell 跑一次 ` +
          `installer\\dev-service.ps1 -Name ${service} -Update；或直接跑 Restart-Service ${service}。`);
      return { status: 'failed', files, steps };
    }
  }
  writeFileSync(stateFile(cwd), `${JSON.stringify({ applied: to, at: now.toISOString() })}\n`);
  log(`更新好了。${steps.buildWeb ? '手機、平板上開著的 App 切回來時會出現「有新版本，點一下更新」。' : ''}`);
  return { status: 'updated', files, steps };
}

async function askYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

function parseArgs(argv) {
  const options = { service: 'istock', yes: false, dryRun: false, interactive: process.stdin.isTTY === true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--yes') options.yes = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--service' && argv[i + 1]) options.service = argv[++i];
    else throw new Error(`不認得的參數：${arg}（用法：pnpm istock-update [--service <名稱>] [--yes] [--dry-run]）`);
  }
  return options;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const result = await update(parseArgs(process.argv.slice(2)));
    process.exitCode = result.status === 'refused' || result.status === 'failed' ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
