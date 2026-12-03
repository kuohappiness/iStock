// tools/api-review.mjs 的測試：金鑰只進子程式的 ANTHROPIC_API_KEY、成功或失敗都不出現在輸出；登入 token 與私人字詞清單不交給子程式；
// 一定用 --bare（不退回帳號登入）、工具鎖死成 Read、Grep、Glob（沒有 Bash）、不載入 skill 與設定；只收 recheck 與 leak-read 兩種，
// 模型、推理等級跟著種類固定，花費有預設與上限；沒有金鑰時 exit 3，讓呼叫的人改用子代理。
// 用假的 claude（node 跑的小腳本）代替真的，不連網、不花錢。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { main } from '../tools/api-review.mjs';

const dir = mkdtempSync(join(tmpdir(), 'api-review-'));
after(() => rmSync(dir, { recursive: true, force: true }));
// 組出來的假金鑰：原始碼裡不出現長得像金鑰的字串。
const KEY = ['sk', 'ant', 'test'].join('-') + '0'.repeat(24);
const prompt = (name, text) => { const path = join(dir, name); writeFileSync(path, text); return path; };
const promptFile = prompt('prompt.md', '請審這個 PR。');
const seen = join(dir, 'seen.json');
// 假的 claude：記下拿到的參數、環境與 stdin；照提示的內容回成功、失敗或不是 JSON，三種都把金鑰原樣帶出，看工具會不會遮掉。
const fake = join(dir, 'fake-claude.mjs');
writeFileSync(fake, `
import { readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
const key = process.env.ANTHROPIC_API_KEY;
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, input }));
if (input === 'MODE:is_error') { process.stdout.write(JSON.stringify({ result: 'bad ' + key, is_error: true })); process.exit(0); }
if (input === 'MODE:exit1') { process.stdout.write(JSON.stringify({ result: 'bad ' + key, is_error: false })); process.exit(1); }
if (input === 'MODE:nonjson') { process.stdout.write('oops ' + key); process.stderr.write('err ' + key); process.exit(1); }
if (input === 'MODE:empty') { process.stdout.write(JSON.stringify({ subtype: 'error_max_budget_usd', is_error: false })); process.exit(0); }
if (input === 'MODE:null') { process.stdout.write('null'); process.exit(0); }
process.stdout.write(JSON.stringify({ result: 'OK ' + key, total_cost_usd: 1.5, num_turns: 3, is_error: false }));
`);

function run(argv, env) {
  const out = []; const err = [];
  const log = console.log; const error = console.error;
  console.log = (s) => out.push(String(s)); console.error = (s) => err.push(String(s));
  try {
    const code = main(argv, { env, bin: process.execPath, prefix: [fake], cwd: dir });
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally { console.log = log; console.error = error; }
}

const baseEnv = { PATH: process.env.PATH ?? '', HOME: dir, SYSTEMROOT: process.env.SYSTEMROOT ?? '' };
const withKey = { ...baseEnv, ISTOCK_REVIEW_API_KEY: KEY };
const lastCall = () => {
  const s = JSON.parse(readFileSync(seen, 'utf8'));
  return { ...s, at: (flag) => s.args[s.args.indexOf(flag) + 1] };
};

test('金鑰只交給子程式，輸出裡遮掉；token 與私人字詞清單不給；工具鎖死', () => {
  const env = { ...withKey, ISTOCK_REVIEW_API_KEY: `${KEY} \n`, CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ANTHROPIC_AUTH_TOKEN: 'auth', LEAK_SCAN_WORDS: 'words', HTTPS_PROXY: 'http://proxy', SystemRoot: 'C:\\Windows' };
  const r = run(['--kind', 'recheck', '--prompt-file', promptFile], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'OK [redacted]', '金鑰前後的空白先去掉，遮得到');
  assert.ok(!r.stderr.includes(KEY));
  assert.match(r.stderr, /1\.50 美元/);
  const s = lastCall();
  assert.equal(s.env.ANTHROPIC_API_KEY, KEY);
  for (const name of ['ISTOCK_REVIEW_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'LEAK_SCAN_WORDS']) assert.equal(s.env[name], undefined, name);
  assert.equal(s.env.HTTPS_PROXY, 'http://proxy');
  if (process.platform !== 'win32') assert.equal(s.env.SystemRoot, 'C:\\Windows', '白名單不分大小寫');
  assert.equal(s.input, '請審這個 PR。');
  assert.equal(s.args[0], '--bare');
  assert.equal(s.at('--model'), 'claude-fable-5-2');
  assert.equal(s.at('--effort'), 'high');
  assert.equal(s.at('--max-budget-usd'), '15', 'recheck 的預設');
  assert.equal(s.at('--tools'), 'Read,Grep,Glob');
  assert.equal(s.at('--setting-sources'), '');
  for (const flag of ['--disable-slash-commands', '--strict-mcp-config']) assert.ok(s.args.includes(flag), flag);
  assert.ok(!s.args.some((a) => a.startsWith('Bash')), '不給 Bash');
  assert.ok(!s.args.includes('--allowedTools'), '不給 --allowedTools：讀檔範圍外的一律被拒');
  assert.equal(s.at('--add-dir'), dir, '只多開提示檔所在的資料夾');
  assert.equal(s.at('--disallowedTools'), 'Read(**/.local/**)');
});

test('leak-read：Sonnet medium，預設 2 美元；--out 寫檔時也遮掉', () => {
  const out = join(dir, 'review.md');
  const r = run(['--kind', 'leak-read', '--prompt-file', promptFile, '--out', out], withKey);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'OK [redacted]\n');
  const s = lastCall();
  assert.equal(s.at('--model'), 'claude-sonnet-5-5');
  assert.equal(s.at('--effort'), 'medium');
  assert.equal(s.at('--max-budget-usd'), '2');
});

const NOT_DONE = /^（審查沒有完成/;

test('claude 失敗：exit 1、金鑰遮掉、結果檔寫「沒有完成」', () => {
  const out = join(dir, 'fail-out.md');
  for (const mode of ['MODE:is_error', 'MODE:exit1', 'MODE:nonjson', 'MODE:empty', 'MODE:null']) {
    writeFileSync(out, '沒有發現\n');
    const r = run(['--kind', 'recheck', '--prompt-file', prompt('fail-prompt.md', mode), '--out', out], withKey);
    assert.equal(r.code, 1, mode);
    assert.ok(!(r.stdout + r.stderr).includes(KEY), mode);
    if (!['MODE:empty', 'MODE:null'].includes(mode)) assert.match(r.stderr, /\[redacted\]/, mode);
    assert.match(readFileSync(out, 'utf8'), NOT_DONE, mode);
  }
});

test('沒有金鑰、提示檔讀不到：結果檔也寫「沒有完成」', () => {
  const out = join(dir, 'stale-out.md');
  writeFileSync(out, '沒有發現\n');
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile, '--out', out], baseEnv).code, 3);
  assert.match(readFileSync(out, 'utf8'), NOT_DONE);
  writeFileSync(out, '沒有發現\n');
  assert.equal(run(['--kind', 'recheck', '--prompt-file', join(dir, 'missing.md'), '--out', out], withKey).code, 2);
  assert.match(readFileSync(out, 'utf8'), NOT_DONE);
});

test('--out 和 --prompt-file 同一個檔：exit 2，提示檔不被蓋掉', () => {
  const same = prompt('same.md', '請審');
  assert.equal(run(['--kind', 'recheck', '--prompt-file', same, '--out', same], withKey).code, 2);
  assert.equal(readFileSync(same, 'utf8'), '請審');
});

test('結果檔寫不進去：開跑前就停，不叫 claude', () => {
  rmSync(seen, { force: true });
  const r = run(['--kind', 'recheck', '--prompt-file', promptFile, '--out', join(dir, 'no-such-dir', 'out.md')], withKey);
  assert.equal(r.code, 2);
  assert.throws(() => readFileSync(seen));
});

test('沒有金鑰或格式不對：exit 3，不叫 claude，也不印出值', () => {
  rmSync(seen, { force: true });
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile], baseEnv).code, 3);
  const bad = run(['--kind', 'recheck', '--prompt-file', promptFile], { ...baseEnv, ISTOCK_REVIEW_API_KEY: 'not-a-key-value' });
  assert.equal(bad.code, 3);
  assert.ok(!bad.stderr.includes('not-a-key-value'));
  assert.throws(() => readFileSync(seen));
});

test('參數錯：exit 2', () => {
  const ok = (argv) => run(['--kind', 'recheck', '--prompt-file', promptFile, ...argv], withKey).code;
  assert.equal(run([], withKey).code, 2);
  assert.equal(run(['--prompt-file', promptFile], withKey).code, 2, '沒給 --kind');
  for (const kind of ['full', 'toString', '__proto__']) assert.equal(run(['--kind', kind, '--prompt-file', promptFile, '--budget', '1'], withKey).code, 2, kind);
  for (const flag of ['--model', '--effort', 'constructor', '__proto__', 'toString']) assert.equal(ok([flag, 'x']), 2, flag);
  assert.equal(ok(['--kind', 'leak-read']), 2, '參數重複');
  assert.equal(ok(['--budget', '-1']), 2);
  assert.equal(ok(['--budget', '30']), 0, '剛好到上限');
  assert.equal(ok(['--budget', '30.01']), 2, '超過上限');
  assert.equal(run(['--kind', 'leak-read', '--prompt-file', promptFile, '--budget', '5'], withKey).code, 0, '剛好到上限');
  assert.equal(run(['--kind', 'leak-read', '--prompt-file', promptFile, '--budget', '5.01'], withKey).code, 2, '超過上限');
  assert.equal(run(['--kind', 'recheck', '--prompt-file'], withKey).code, 2);
});
