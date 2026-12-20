// Gemini 用的 git commit、push、merge、pull：讓提交前的檢查（.githooks/）真的跑（D-002、D-015）。
// 為什麼要這支：Gemini CLI 0.74 的 run_shell_command 每次都用環境變數 GIT_CONFIG_COUNT／KEY／VALUE 把 core.hooksPath 設成空的
// （還有 credential.helper、core.sshCommand、編輯器），也設 GIT_CONFIG_NOSYSTEM，所以 Gemini 直接跑 git commit 時 pre-commit、
// commit-msg 都不跑，git push 時 pre-push 不跑、也拿不到登入。這支：
// - 拿掉 GIT_ 開頭的環境變數（Gemini 的覆寫，與 GIT_DIR、GIT_CONFIG 這類讓 git 看別的 repo、別的設定檔的），換回只關編輯器、
//   分頁與 SSH 指令的幾條；登入照使用者自己的 git 設定（含 Git for Windows 系統層的 Git Credential Manager）。
// - 確認這個 repo 的 core.hooksPath 是 .githooks、這次會用到的 hook 檔都在，push、pull 只連設好的遠端、遠端是 GitHub 的 https 網址、
//   遠端沒設成鏡像或強制更新，才叫 git。
// - 擋 --no-verify（含縮寫）、commit 的 -n（含合在一起的短選項）、force push、+ 開頭的分支。Gemini 的 hook 會把這支換回 git
//   交給 Claude 的規則再查一次，規則檔另外擋 --no-verify 與 force push；這裡是只剩規則檔時的那一道。
// 用法（給 Gemini）：node tools/gemini-git.mjs commit -m "訊息"、node tools/gemini-git.mjs push -u origin 分支
// 只用 Node 內建的模組。
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'pull']);
/** 每個指令會跑的 hook：缺一個檔，git 就靜靜地跳過那一項檢查。 */
const HOOKS = { commit: ['pre-commit', 'commit-msg'], merge: ['pre-merge-commit', 'commit-msg'], pull: ['pre-merge-commit', 'commit-msg'], push: ['pre-push'] };
/** 短選項裡會吃值的字母（後面的字或下一個參數是值，不是旗標）。 */
const VALUE_SHORT = { commit: 'mFcCt', push: 'o', merge: 'mFsX', pull: 'sXo' };
/** 短選項裡值可有可無的字母（後面的字是值，不吃下一個參數）：commit -uno、-S<金鑰>。 */
const OPTIONAL_SHORT = { commit: 'uS', push: '', merge: 'S', pull: 'S' };
/** 每個指令擋的短選項：commit -n 是 --no-verify，push -f 是 --force（merge -n、push -n 是別的意思）。 */
const BAD_SHORT = { commit: 'n', push: 'f', merge: '', pull: 'f' };

/** 拿掉 GIT_ 開頭的環境變數（Gemini 的覆寫與指到別處的），換回只關編輯器、分頁與 SSH 指令的幾條。 */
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
  return out;
}

/** word 是不是 full 的縮寫（git 接受夠長、不會和別的選項混淆的縮寫）。 */
const abbrev = (word, full, min) => word.split('=')[0].length >= min && full.startsWith(word.split('=')[0]);

/** 這次的參數有沒有問題：回傳原因，沒問題回傳 undefined。 */
export function argsProblem(args) {
  const [sub, ...rest] = args;
  if (!SUBCOMMANDS.has(sub)) return `只收 ${[...SUBCOMMANDS].join('、')}；其他 git 指令照常直接跑 git`;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === '--') { positional.push(...rest.slice(i + 1)); break; }
    if (word.startsWith('--')) {
      // --no-verify 與它的縮寫（--no-verify-signatures 是別的選項，不算）。
      if (abbrev(word, '--no-verify', 6)) return '不用 --no-verify 跳過提交前的檢查（AGENTS.md 底線）';
      if ((sub === 'push' || sub === 'pull') && (abbrev(word, '--force', 5) || word.startsWith('--force') || abbrev(word, '--mirror', 4))) return '不使用 force push（AGENTS.md 底線）';
      if ((sub === 'push' || sub === 'pull') && ['--repo', '--receive-pack', '--exec', '--upload-pack'].some((full) => abbrev(word, full, 4))) return '只連設好的遠端，不用 --repo、--receive-pack 這類改連線對象或遠端指令的選項';
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      for (let j = 1; j < word.length; j++) {
        const letter = word[j];
        if (BAD_SHORT[sub].includes(letter)) return sub === 'commit' ? '不用 commit -n 跳過提交前的檢查（AGENTS.md 底線）' : '不使用 force push（AGENTS.md 底線）';
        if (VALUE_SHORT[sub].includes(letter)) { if (j === word.length - 1) i++; break; }
        if (OPTIONAL_SHORT[sub].includes(letter)) break;
      }
      continue;
    }
    positional.push(word);
  }
  if ((sub === 'push' || sub === 'pull') && positional.some((word) => word.startsWith('+') || word.includes(':+'))) return '不用 + 開頭的分支 force push（AGENTS.md 底線）';
  return undefined;
}

/** push、pull 的第一個不是選項的參數（遠端）；沒寫時 undefined。 */
function remoteArg(sub, args) {
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === '--') return args[i + 1];
    if (word.startsWith('--')) continue;
    if (word.startsWith('-') && word.length > 1) {
      const at = [...word.slice(1)].findIndex((letter) => VALUE_SHORT[sub].includes(letter) || OPTIONAL_SHORT[sub].includes(letter));
      if (at === word.length - 2 && VALUE_SHORT[sub].includes(word.at(-1))) i++;
      continue;
    }
    return word;
  }
  return undefined;
}

/** 這個 repo 的狀態有沒有問題（hook、遠端）：回傳原因，沒問題回傳 undefined。git(args) 回傳 spawnSync 的結果。 */
export function repoProblem(args, git) {
  const sub = args[0];
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return '這裡不是 git 的資料夾';
  const hooks = git(['config', '--get', 'core.hooksPath']);
  if (hooks.status !== 0 || hooks.stdout.trim() !== '.githooks') return '這個資料夾的 core.hooksPath 不是 .githooks，提交前的檢查不會跑。請使用者在這個資料夾跑 git config core.hooksPath .githooks';
  const root = top.stdout.trim();
  const missing = HOOKS[sub].filter((name) => !existsSync(join(root, '.githooks', name)));
  if (missing.length) return `.githooks 少了 ${missing.join('、')}，git 會靜靜地跳過那幾項檢查。請使用者從 GitHub 重新取得`;
  if (sub !== 'push' && sub !== 'pull') return undefined;
  const remotes = new Map();
  for (const line of (git(['config', '--get-regexp', '^remote\\.']).stdout ?? '').split('\n')) {
    const match = /^remote\.(.+)\.([a-z]+)\s+(.*)$/i.exec(line.trim());
    if (!match) continue;
    if (!remotes.has(match[1])) remotes.set(match[1], []);
    remotes.get(match[1]).push([match[2].toLowerCase(), match[3]]);
  }
  for (const [name, entries] of remotes) {
    for (const [key, value] of entries) {
      if ((key === 'url' || key === 'pushurl') && !/^https:\/\/github\.com\//i.test(value)) return `遠端 ${name} 不是 GitHub 的 https 網址：只連 GitHub`;
      if (key === 'mirror' && /^(true|yes|on|1)$/i.test(value)) return `遠端 ${name} 設成鏡像（mirror），推送會蓋掉或刪掉遠端的分支`;
      if (key === 'push' && value.startsWith('+')) return `遠端 ${name} 的 push 設定是強制更新（+ 開頭）`;
      if (key === 'receivepack' || key === 'uploadpack') return `遠端 ${name} 設了 ${key}，會在遠端跑別的指令`;
    }
  }
  for (const line of (git(['config', '--get-regexp', '^url\\.']).stdout ?? '').split('\n')) {
    if (/\.(push)?insteadof\s/i.test(line.trim() + ' ')) return '設定裡有 url.*.insteadOf，會把 GitHub 的網址換成別的地方';
  }
  const remote = remoteArg(sub, args.slice(1));
  if (remote !== undefined && !remotes.has(remote)) return `${remote} 不是設好的遠端名稱：只連設好的遠端（例如 origin），不直接寫網址或路徑`;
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
