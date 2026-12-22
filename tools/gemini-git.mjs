// Gemini 用的 git commit、push、merge、pull：讓提交前的檢查（.githooks/）真的跑（D-002、D-015）。
// 為什麼要這支：Gemini CLI 0.74 的 run_shell_command 每次都用環境變數 GIT_CONFIG_COUNT／KEY／VALUE 把 core.hooksPath 設成空的
// （還有 credential.helper、core.sshCommand、編輯器），也設 GIT_CONFIG_NOSYSTEM，所以 Gemini 直接跑 git commit 時 pre-commit、
// commit-msg 都不跑，git push 時 pre-push 不跑、也拿不到登入。這支：
// - 拿掉 GIT_ 開頭的環境變數（Gemini 的覆寫，與 GIT_DIR、GIT_CONFIG 這類讓 git 看別的 repo、別的設定檔的），換回只關編輯器、
//   分頁與 SSH 指令的幾條；登入照使用者自己的 git 設定（含 Git for Windows 系統層的 Git Credential Manager）。
// - 確認這個 repo 的 core.hooksPath 是 .githooks、這次會用到的 hook 檔都在（不是空的；Linux、macOS 上可以執行）、提交前的檢查用到的
//   檔沒有沒提交的修改；push、pull 只連設好的遠端、遠端是 GitHub 的 https 網址、遠端沒設成鏡像或強制更新、登入只用內建的幾種，才叫 git。
// - 擋 --no-verify（含縮寫）、commit 的 -n（含合在一起的短選項）、force push、+ 開頭的分支。Gemini 的 hook 會把這支換回 git
//   交給 Claude 的規則再查一次，規則檔另外擋 --no-verify 與 force push；這裡是只剩規則檔時的那一道。
// 用法（給 Gemini）：node tools/gemini-git.mjs commit -m "訊息"、node tools/gemini-git.mjs push -u origin 分支
// 只用 Node 內建的模組。
import { spawnSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'pull']);
/** 每個指令會跑的 hook：缺一個檔，git 就靜靜地跳過那一項檢查。 */
const HOOKS = { commit: ['pre-commit', 'commit-msg'], merge: ['pre-merge-commit', 'commit-msg'], pull: ['pre-merge-commit', 'commit-msg'], push: ['pre-push'] };
/** 提交前的檢查用到的檔（.githooks 叫 tools/ 底下這幾支）：有沒提交的修改時不叫 git，改了看起來設定沒變、檢查卻變了。 */
const CHECK_FILES = ['.githooks', 'tools/check.mjs', 'tools/leak-scan.mjs', 'tools/commit-progress.mjs', 'tools/status-board.mjs', 'tools/toolchain.mjs', 'tools/gemini-git.mjs'];
/** 短選項裡會吃值的字母（後面的字或下一個參數是值，不是旗標）。 */
const VALUE_SHORT = { commit: 'mFcCt', push: 'o', merge: 'mFsX', pull: 'sXo' };
/** 短選項裡值可有可無的字母（後面的字是值，不吃下一個參數）：commit -uno、-S<金鑰>。 */
const OPTIONAL_SHORT = { commit: 'uS', push: '', merge: 'S', pull: 'S' };
/** 長選項裡沒寫 = 時吃下一個參數當值的（git 2.52 的定義）；值可有可無的（--gpg-sign）只認 = 的寫法，不在這裡。 */
const VALUE_LONG = {
  commit: ['--message', '--file', '--author', '--date', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--template', '--cleanup', '--trailer', '--pathspec-from-file'],
  push: ['--push-option', '--receive-pack', '--exec', '--repo'],
  merge: ['--message', '--file', '--strategy', '--strategy-option', '--into-name', '--cleanup'],
  pull: ['--strategy', '--strategy-option', '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--upload-pack', '--negotiation-tip', '--server-option'],
};
/** 每個指令擋的短選項：commit -n 是 --no-verify，push -f 是 --force（merge -n、push -n 是別的意思）。 */
const BAD_SHORT = { commit: 'n', push: 'f', merge: '', pull: 'f' };
/** push、pull 時准用的登入方式：git 內建與 Git Credential Manager。別的（! 開頭的指令、自訂程式）會在 Gemini 的規則外面跑程式。 */
/** 選項的值只准字母、數字與 . _ : / \ -：git 經 shell 跑登入程式，其他符號（; | $ ` 引號）能接上別的指令。 */
const HELPERS = /^(manager|manager-core|wincred|osxkeychain|libsecret|cache|store)( --[a-z-]+(=[\w.:\/\\-]+)?)*$/i;

/**
 * 拿掉 GIT_ 開頭的環境變數（Gemini 的覆寫與指到別處的），換回只關編輯器、分頁與 SSH 指令的幾條。
 * ISTOCK_GIT_NOSYSTEM=1 時不讀系統的 git 設定（實測與測試用；只會少讀設定，Gemini 的指令工具不會設）。
 */
export function cleanEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (/^GIT_/i.test(name)) continue;
    out[name] = value;
  }
  const overrides = [['core.editor', ''], ['sequence.editor', ''], ['core.pager', 'cat'], ['core.fsmonitor', ''], ['core.sshCommand', '']];
  overrides.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${i}`] = key; out[`GIT_CONFIG_VALUE_${i}`] = value; });
  out.GIT_CONFIG_COUNT = String(overrides.length);
  out.GIT_TERMINAL_PROMPT = '0';
  if (env.ISTOCK_GIT_NOSYSTEM === '1') out.GIT_CONFIG_NOSYSTEM = '1';
  return out;
}

/** word 是不是 full 的縮寫（git 接受夠長、不會和別的選項混淆的縮寫）。 */
const abbrev = (word, full, min) => word.split('=')[0].length >= min && full.startsWith(word.split('=')[0]);

/** 照 git 的方式拆參數：回傳 { problem, positional }。 */
function parse(sub, rest) {
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === '--') { positional.push(...rest.slice(i + 1)); break; }
    if (word.startsWith('--')) {
      // --no-verify 與它的縮寫（--no-verify-signatures 是別的選項，不算）。
      // 縮寫照 git 的規則：只要不會和別的選項混淆就算，最短 --m 這種三個字。--no-v、--no-ver 和 --no-verbose 混淆，git 不認。
      if (abbrev(word, '--no-verify', 6)) return { problem: '不用 --no-verify 跳過提交前的檢查（AGENTS.md 底線）' };
      if ((sub === 'push' || sub === 'pull') && (abbrev(word, '--force', 5) || word.startsWith('--force') || abbrev(word, '--mirror', 3))) return { problem: '不使用 force push（AGENTS.md 底線）' };
      if ((sub === 'push' || sub === 'pull') && ['--repo', '--receive-pack', '--exec', '--upload-pack'].some((full) => abbrev(word, full, 3))) return { problem: '只連設好的遠端，不用 --repo、--receive-pack 這類改連線對象或遠端指令的選項' };
      if (!word.includes('=') && VALUE_LONG[sub].some((full) => abbrev(word, full, 3))) i++;
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      for (let j = 1; j < word.length; j++) {
        const letter = word[j];
        if (BAD_SHORT[sub].includes(letter)) return { problem: sub === 'commit' ? '不用 commit -n 跳過提交前的檢查（AGENTS.md 底線）' : '不使用 force push（AGENTS.md 底線）' };
        if (VALUE_SHORT[sub].includes(letter)) { if (j === word.length - 1) i++; break; }
        if (OPTIONAL_SHORT[sub].includes(letter)) break;
      }
      continue;
    }
    positional.push(word);
  }
  if ((sub === 'push' || sub === 'pull') && positional.some((word) => word.startsWith('+') || word.includes(':+'))) return { problem: '不用 + 開頭的分支 force push（AGENTS.md 底線）' };
  return { positional };
}

/** 這次的參數有沒有問題：回傳原因，沒問題回傳 undefined。 */
export function argsProblem(args) {
  const [sub, ...rest] = args;
  if (!SUBCOMMANDS.has(sub)) return `只收 ${[...SUBCOMMANDS].join('、')}；其他 git 指令照常直接跑 git`;
  return parse(sub, rest).problem;
}

/**
 * git config --get-regexp 的輸出拆成 [鍵, 值]：鍵和值之間隔一個空格。只寫鍵（布林的 true）時整行沒有空格，值是 undefined；
 * 寫了 key = （空值，布林的 false）時鍵後面有空格、值是空字串，所以行尾的空白不能先修掉。
 */
function configLines(text) {
  return (text ?? '').split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.trim()).map((line) => {
    const at = line.indexOf(' ');
    return at < 0 ? [line, undefined] : [line.slice(0, at), line.slice(at + 1)];
  });
}
/** git 的布林：只寫鍵、true、yes、on、非 0 的數字都算真。 */
const truthy = (value) => value === undefined || !/^(false|no|off|0*)$/i.test(value);

/**
 * 這個 repo 的狀態有沒有問題（hook、遠端、登入）：回傳原因，沒問題回傳 undefined。
 * git(args) 回傳 spawnSync 的結果；stat(path) 回傳檔案的 fs.Stats（測試用假的）。
 */
export function repoProblem(args, git, { stat = statSync, windows = process.platform === 'win32' } = {}) {
  const sub = args[0];
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return '這裡不是 git 的資料夾';
  const hooks = git(['config', '--get', 'core.hooksPath']);
  if (hooks.status !== 0 || hooks.stdout.trim() !== '.githooks') return '這個資料夾的 core.hooksPath 不是 .githooks，提交前的檢查不會跑。請使用者在這個資料夾跑 git config core.hooksPath .githooks';
  const root = top.stdout.trim();
  for (const name of HOOKS[sub]) {
    let info;
    try { info = stat(join(root, '.githooks', name)); } catch { info = undefined; }
    if (!info?.isFile() || info.size === 0) return `.githooks/${name} 不見了或是空的，git 會靜靜地跳過那一項檢查。請使用者從 GitHub 重新取得`;
    if (!windows && (info.mode & 0o111) === 0) return `.githooks/${name} 不能執行，git 會靜靜地跳過那一項檢查。請使用者跑 chmod +x .githooks/${name}`;
  }
  const changed = git(['status', '--porcelain', '--untracked-files=no', '--', ...CHECK_FILES]);
  if (changed.status !== 0 || changed.stdout.trim()) return '提交前的檢查用到的檔（.githooks、tools/check.mjs 這幾支）有沒提交的修改，檢查可能被改過。請使用者看過再處理';
  if (sub !== 'push' && sub !== 'pull') return undefined;

  for (const [key, value] of configLines(git(['config', '--get-regexp', '^credential\\.']).stdout)) {
    if (/\.helper$/i.test(key) && value && !HELPERS.test(value)) return `登入設定 ${key} 不是 git 內建或 Git Credential Manager：會在 Gemini 的規則外面跑程式。請使用者自己推`;
  }
  if (git(['config', '--get', 'core.askPass']).stdout?.trim()) return '設了 core.askPass：會在 Gemini 的規則外面跑程式。請使用者自己推';
  for (const [key] of configLines(git(['config', '--get-regexp', '^url\\.']).stdout)) {
    if (/\.(push)?insteadof$/i.test(key)) return '設定裡有 url.*.insteadOf，會把 GitHub 的網址換成別的地方';
  }
  const remotes = new Map();
  for (const [key, value] of configLines(git(['config', '--get-regexp', '^remote\\.']).stdout)) {
    const match = /^remote\.(.+)\.([a-z]+)$/i.exec(key);
    if (!match) continue;
    if (!remotes.has(match[1])) remotes.set(match[1], []);
    remotes.get(match[1]).push([match[2].toLowerCase(), value]);
  }
  const { positional = [] } = parse(sub, args.slice(1));
  const remote = positional[0];
  if (remote !== undefined && !remotes.has(remote)) return `${remote} 不是設好的遠端名稱：只連設好的遠端（例如 origin），不直接寫網址或路徑`;
  // 寫了遠端就只看那一個；沒寫時 git 照設定挑，每個都看。
  for (const [name, entries] of remotes) {
    if (remote !== undefined && name !== remote) continue;
    for (const [key, value] of entries) {
      if ((key === 'url' || key === 'pushurl') && !/^https:\/\/github\.com\//i.test(value ?? '')) return `遠端 ${name} 不是 GitHub 的 https 網址：只連 GitHub`;
      if (key === 'mirror' && truthy(value)) return `遠端 ${name} 設成鏡像（mirror），推送會蓋掉或刪掉遠端的分支`;
      if (key === 'push' && (value ?? '').startsWith('+')) return `遠端 ${name} 的 push 設定是強制更新（+ 開頭）`;
      if (key === 'receivepack' || key === 'uploadpack' || key === 'vcs') return `遠端 ${name} 設了 ${key}，會在遠端或本機跑別的程式`;
    }
  }
  return undefined;
}

function main() {
  const args = process.argv.slice(2);
  const problem = argsProblem(args);
  if (problem) { console.error(`已擋下：${problem}。`); process.exit(2); }
  const env = cleanEnv(process.env);
  const repo = repoProblem(args, (rest) => spawnSync('git', rest, { env, encoding: 'utf8' }));
  if (repo) { console.error(`已擋下：${repo}。`); process.exit(2); }
  const result = spawnSync('git', args, { env, stdio: 'inherit' });
  if (result.error) { console.error(`git 開不起來：${result.error.message}`); process.exit(2); }
  process.exit(result.status ?? 1);
}

// 兩邊都換成真正的路徑再比：經符號連結或 junction 執行時照樣跑。
let direct = false;
try { direct = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { direct = false; }
if (direct) main();
