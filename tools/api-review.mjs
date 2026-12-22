// 用 API 金鑰跑「只看修正的再審」或 leak-read（docs/agents/quality.md〈用 API 金鑰審查〉）：扣 API 額度，不扣對話的用量。
// 用法：node tools/api-review.mjs --kind recheck|leak-read --prompt-file <檔> [--budget <美元>] [--out <檔>]
// - 只收這兩種（使用者 2026-12-03 選定）：第一輪全審照舊開子代理。模型與推理等級跟著種類固定，不能自己改。
// - 金鑰只從環境變數 ISTOCK_REVIEW_API_KEY 讀，只交給子程式的 ANTHROPIC_API_KEY；不印出、不寫進檔案，輸出裡出現就換成 [redacted]。
// - 子程式只拿到白名單裡的環境變數：登入用的 OAuth token、私人字詞清單（LEAK_SCAN_WORDS）都不給。
// - 用 claude --bare：只認 ANTHROPIC_API_KEY，不會退回用帳號登入（那樣會改扣對話的用量）。--bare 不跑 hook，所以工具鎖死成
//   Read、Grep、Glob（--tools），不給 Bash：git diff/log/show 收 --output 能寫檔、--no-index 能讀任何檔。要審的 diff 由呼叫的人先存成檔。
//   讀檔只准工作資料夾與提示檔所在的資料夾（--add-dir；不給 --allowedTools，其他地方一律被拒，/proc 也讀不到），
//   .local 資料夾（私人字詞清單的檔）不准讀；skill、slash 指令、MCP、設定檔都不載入，提示檔叫不出別的模型。
//   --bare 也不自動讀 CLAUDE.md，提示裡要叫它先讀 AGENTS.md。
// - --budget 是這一次最多花多少美元（claude --max-budget-usd），超過就停；不給就用種類的預設，也不能超過種類的上限。
// - --out：一開始就先寫「沒有完成」（參數錯以外的任何失敗都不留上一次的結果），寫不進去就不跑；不能和 --prompt-file 同一個檔。
// 結束碼：0 審完；2 參數錯；3 沒有金鑰（改用子代理審，照舊扣用量）；1 claude 失敗（額度用完、到上限或出錯）。
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KEY_VAR = 'ISTOCK_REVIEW_API_KEY';
// 每種用途的模型、推理等級、預設與最高的單次花費（美元）。
// leak-read 寫系列名，跟著最新的 Sonnet；官方出新的 Sonnet 時，照 leak-read skill〈試跑紀錄〉用假改動重測一次。
export const KINDS = {
  recheck: { model: 'claude-fable-5-2', effort: 'high', budget: 15, maxBudget: 30 },
  'leak-read': { model: 'sonnet', effort: 'medium', budget: 2, maxBudget: 5 },
};
const FLAGS = { '--kind': 'kind', '--prompt-file': 'promptFile', '--budget': 'budget', '--out': 'out' };
// 子程式要的環境變數：執行、語系、暫存資料夾、經過代理與憑證才連得到 API。不分大小寫：Windows 上是 Path、SystemRoot。
const PASS_ENV = /^(PATH|HOME|USER|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|(HTTPS?|NO|ALL)_PROXY)$/i;
export const TOOLS = ['Read', 'Grep', 'Glob'];
const NOT_DONE = '（審查沒有完成：看 api-review 的錯誤訊息）\n';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!Object.hasOwn(FLAGS, name) || value === undefined || value.startsWith('--')) return { error: `看不懂的參數：${name}` };
    if (Object.hasOwn(opts, FLAGS[name])) return { error: `參數重複：${name}` };
    opts[FLAGS[name]] = value;
  }
  const kind = Object.hasOwn(KINDS, opts.kind ?? '') ? KINDS[opts.kind] : null;
  if (!kind) return { error: `--kind 只能是 ${Object.keys(KINDS).join('、')}（第一輪全審請開子代理）` };
  if (!opts.promptFile) return { error: '要給 --prompt-file' };
  const budget = opts.budget ?? String(kind.budget);
  if (!/^\d+(\.\d+)?$/.test(budget) || Number(budget) <= 0) return { error: '--budget 要是大於 0 的美元數' };
  if (Number(budget) > kind.maxBudget) return { error: `--budget 不能超過 ${kind.maxBudget}（${opts.kind}）` };
  if (opts.out && resolve(opts.out) === resolve(opts.promptFile)) return { error: '--out 不能和 --prompt-file 同一個檔' };
  const promptDir = dirname(resolve(opts.promptFile));
  if (promptDir === parse(promptDir).root) return { error: '提示檔要放在專用的資料夾，不能放在根目錄（那個資料夾整個都會被讀得到）' };
  return { opts: { ...opts, model: kind.model, effort: kind.effort, budget, promptDir } };
}

/** 子程式的環境：白名單裡的變數加上金鑰。 */
export function childEnv(env, key) {
  const out = {};
  for (const [name, value] of Object.entries(env)) if (PASS_ENV.test(name)) out[name] = value;
  out.ANTHROPIC_API_KEY = key;
  return out;
}

export function claudeArgs(opts) {
  return ['--bare', '-p', '--output-format', 'json', '--model', opts.model, '--effort', opts.effort, '--max-budget-usd', opts.budget,
    '--tools', TOOLS.join(','), '--disable-slash-commands', '--strict-mcp-config', '--setting-sources', '',
    '--add-dir', opts.promptDir, '--disallowedTools', 'Read(**/.local/**)'];
}

const redact = (text, key) => (key ? String(text).split(key).join('[redacted]') : String(text));

export function main(argv, { env = process.env, bin = 'claude', cwd = process.cwd(), prefix = [] } = {}) {
  const { opts, error } = parseArgs(argv);
  if (error) { console.error(`api-review：${error}`); return 2; }
  try { if (opts.out) writeFileSync(opts.out, NOT_DONE); } catch (err) { console.error(`api-review：結果檔寫不進去：${err.message}`); return 2; }
  const key = (env[KEY_VAR] ?? '').trim();
  if (!key) { console.error(`api-review：沒有環境變數 ${KEY_VAR}，改用子代理審（照舊扣用量）。`); return 3; }
  if (!key.startsWith('sk-ant-')) { console.error(`api-review：${KEY_VAR} 的格式不像 API 金鑰（值不印出）。`); return 3; }
  let prompt;
  try { prompt = readFileSync(opts.promptFile, 'utf8'); } catch (err) { console.error(`api-review：${err.message}`); return 2; }
  const run = spawnSync(bin, [...prefix, ...claudeArgs(opts)], { cwd, env: childEnv(env, key), input: prompt, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error) { console.error(`api-review：叫不起 claude：${redact(run.error.message, key)}`); return 1; }
  let result;
  try { result = JSON.parse(run.stdout); } catch {
    console.error(`api-review：claude 沒有回 JSON（exit ${run.status}）：\n${redact(run.stdout, key)}\n${redact(run.stderr, key)}`);
    return 1;
  }
  if (!result || typeof result !== 'object') { console.error(`api-review：claude 回的 JSON 不對（exit ${run.status}）。`); return 1; }
  const text = redact(result.result ?? '', key);
  const cost = typeof result.total_cost_usd === 'number' ? `${result.total_cost_usd.toFixed(2)} 美元` : '不明';
  console.error(`api-review：${opts.model} ${opts.effort}，花費約 ${cost}，${result.num_turns ?? '?'} 輪；Console 的 Cost 頁才是準的。`);
  if (result.is_error || run.status !== 0 || !text.trim()) {
    console.error(`api-review：claude 回報失敗（exit ${run.status}）：${text}`);
    return 1;
  }
  if (opts.out) writeFileSync(opts.out, `${text}\n`);
  else console.log(text);
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
