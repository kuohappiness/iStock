// 用 API 金鑰跑一次獨立審查（docs/agents/quality.md〈角色〉的獨立查核者）：扣 API 額度，不扣對話的用量。
// 用法：node tools/api-review.mjs --prompt-file <檔> [--model claude-fable-5-2] [--effort high] [--budget 60] [--out <檔>]
// - 金鑰只從環境變數 ISTOCK_REVIEW_API_KEY 讀，只交給子程式的 ANTHROPIC_API_KEY；不印出、不寫進檔案，輸出裡出現就換成 [redacted]。
// - 子程式只拿到白名單裡的環境變數：登入用的 OAuth token、私人字詞清單（LEAK_SCAN_WORDS）都不給。
// - 用 claude --bare：只認 ANTHROPIC_API_KEY，不會退回用帳號登入（那樣會改扣對話的用量）；--bare 不跑 hook，
//   所以只准讀檔與看 git 的工具，Edit、Write、網路與 .local 資料夾（私人字詞清單的檔）一律不給。--bare 也不自動讀 CLAUDE.md，提示裡要叫它先讀 AGENTS.md。
// - --budget 是這一次最多花多少美元（claude --max-budget-usd），超過就停。
// 結束碼：0 審完；2 參數錯；3 沒有金鑰（改用子代理審，照舊扣用量）；1 claude 失敗。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const KEY_VAR = 'ISTOCK_REVIEW_API_KEY';
const DEFAULTS = { model: 'claude-fable-5-2', effort: 'high', budget: '60' };
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
// 子程式要的環境變數：執行、語系、暫存資料夾、經過代理與憑證才連得到 API。
const PASS_ENV = /^(PATH|HOME|USER|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|(HTTPS?|NO|ALL)_PROXY|(https?|no|all)_proxy)$/;
export const ALLOWED_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)', 'Bash(git status:*)'];

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i];
    const value = argv[i + 1];
    const key = { '--prompt-file': 'promptFile', '--model': 'model', '--effort': 'effort', '--budget': 'budget', '--out': 'out' }[name];
    if (!key || value === undefined || value.startsWith('--')) return { error: `看不懂的參數：${name}` };
    opts[key] = value;
    i += 1;
  }
  if (!opts.promptFile) return { error: '要給 --prompt-file' };
  if (!EFFORTS.has(opts.effort)) return { error: `--effort 只能是 ${[...EFFORTS].join('、')}` };
  if (!/^\d+(\.\d+)?$/.test(opts.budget) || Number(opts.budget) <= 0) return { error: '--budget 要是大於 0 的美元數' };
  if (!/^[a-z0-9.-]+$/.test(opts.model)) return { error: '--model 格式不對' };
  return { opts };
}

/** 子程式的環境：白名單裡的變數加上金鑰。 */
export function childEnv(env, key) {
  const out = {};
  for (const [name, value] of Object.entries(env)) if (PASS_ENV.test(name)) out[name] = value;
  out.ANTHROPIC_API_KEY = key;
  return out;
}

export function claudeArgs(opts) {
  return ['--bare', '-p', '--output-format', 'json', '--model', opts.model, '--effort', opts.effort,
    '--max-budget-usd', opts.budget, '--allowedTools', ...ALLOWED_TOOLS, '--disallowedTools', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Read(**/.local/**)'];
}

const redact = (text, key) => (key ? String(text).split(key).join('[redacted]') : String(text));

export function main(argv, { env = process.env, bin = 'claude', cwd = process.cwd(), prefix = [] } = {}) {
  const { opts, error } = parseArgs(argv);
  if (error) { console.error(`api-review：${error}`); return 2; }
  const key = env[KEY_VAR];
  if (!key) { console.error(`api-review：沒有環境變數 ${KEY_VAR}，改用子代理審（照舊扣用量）。`); return 3; }
  if (!key.startsWith('sk-ant-')) { console.error(`api-review：${KEY_VAR} 的格式不像 API 金鑰（值不印出）。`); return 3; }
  const prompt = readFileSync(opts.promptFile, 'utf8');
  const run = spawnSync(bin, [...prefix, ...claudeArgs(opts)], { cwd, env: childEnv(env, key), input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error) { console.error(`api-review：叫不起 claude：${redact(run.error.message, key)}`); return 1; }
  let result;
  try { result = JSON.parse(run.stdout); } catch {
    console.error(`api-review：claude 沒有回 JSON（exit ${run.status}）：\n${redact(run.stdout, key)}\n${redact(run.stderr, key)}`);
    return 1;
  }
  const text = redact(result.result ?? '', key);
  const cost = typeof result.total_cost_usd === 'number' ? `${result.total_cost_usd.toFixed(2)} 美元` : '不明';
  console.error(`api-review：${opts.model} ${opts.effort}，花費約 ${cost}，${result.num_turns ?? '?'} 輪；Console 的 Cost 頁才是準的。`);
  if (opts.out) writeFileSync(opts.out, `${text}\n`);
  else console.log(text);
  if (result.is_error || run.status !== 0) { console.error(`api-review：claude 回報失敗（exit ${run.status}）。`); return 1; }
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
