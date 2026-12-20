// Gemini 用的 git commit、push、merge、pull：讓提交前的檢查（.githooks/）真的跑（D-002、D-015）。
// 為什麼要這支：Gemini CLI 0.74 的 run_shell_command 每次都用環境變數 GIT_CONFIG_COUNT／KEY／VALUE 把 core.hooksPath 設成空的
// （還有 credential.helper、core.sshCommand、編輯器），所以 Gemini 直接跑 git commit 時 pre-commit、commit-msg 都不跑，
// git push 時 pre-push 不跑、也拿不到登入。這支拿掉那些覆寫、確認 core.hooksPath 是 .githooks 之後才叫 git。
// 用法（給 Gemini）：node tools/gemini-git.mjs commit -m "訊息"、node tools/gemini-git.mjs push -u origin 分支
// 只收 commit、push、merge、pull；--no-verify、commit 的 -n、force push 這裡也擋（Gemini 的 hook 與規則檔另外擋，這是第三道）。
// 只用 Node 內建的模組。
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'pull']);

/** 拿掉 Gemini 加的 git 設定覆寫，換回只關編輯器與分頁的那幾條（不碰 core.hooksPath 與登入）。 */
export function cleanEnv(env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(name)) continue;
    out[name] = value;
  }
  const overrides = [['core.editor', ''], ['sequence.editor', ''], ['core.pager', 'cat'], ['core.fsmonitor', '']];
  overrides.forEach(([key, value], i) => { out[`GIT_CONFIG_KEY_${i}`] = key; out[`GIT_CONFIG_VALUE_${i}`] = value; });
  out.GIT_CONFIG_COUNT = String(overrides.length);
  out.GIT_TERMINAL_PROMPT = '0';
  return out;
}

/** 這次的參數有沒有問題：回傳原因，沒問題回傳 undefined。 */
export function argsProblem(args) {
  const [sub, ...rest] = args;
  if (!SUBCOMMANDS.has(sub)) return `只收 ${[...SUBCOMMANDS].join('、')}；其他 git 指令照常直接跑 git`;
  const options = [];
  for (const word of rest) {
    if (word === '--') break;
    options.push(word);
  }
  if (options.some((word) => /^--no-veri/i.test(word))) return '不用 --no-verify 跳過提交前的檢查（AGENTS.md 底線）';
  if (sub === 'commit' && options.some((word) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(word))) return '不用 commit -n 跳過提交前的檢查（AGENTS.md 底線）';
  if (sub === 'push') {
    if (options.some((word) => /^--(for|mi)/i.test(word) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(word))) return '不使用 force push（AGENTS.md 底線）';
    if (rest.some((word) => word.startsWith('+'))) return '不用 + 開頭的分支 force push（AGENTS.md 底線）';
  }
  return undefined;
}

function main() {
  const args = process.argv.slice(2);
  const problem = argsProblem(args);
  if (problem) { console.error(`已擋下：${problem}。`); process.exit(2); }
  const env = cleanEnv(process.env);
  const hooks = spawnSync('git', ['config', '--get', 'core.hooksPath'], { env, encoding: 'utf8' });
  if (hooks.status !== 0 || hooks.stdout.trim() !== '.githooks') {
    console.error('已擋下：這個資料夾的 core.hooksPath 不是 .githooks，提交前的檢查不會跑。請使用者在這個資料夾跑 git config core.hooksPath .githooks。');
    process.exit(2);
  }
  const result = spawnSync('git', args, { env, stdio: 'inherit' });
  if (result.error) { console.error(`git 開不起來：${result.error.message}`); process.exit(2); }
  process.exit(result.status ?? 1);
}

// 兩邊都換成真正的路徑再比：經符號連結或 junction 執行時照樣跑。
let direct = false;
try { direct = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { direct = false; }
if (direct) main();
