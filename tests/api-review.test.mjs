// tools/api-review.mjs 的測試：金鑰只進子程式的 ANTHROPIC_API_KEY、不出現在輸出；登入 token 與私人字詞清單不交給子程式；
// 一定用 --bare（不退回帳號登入）、只准讀檔與看 git；只收 recheck 與 leak-read 兩種，模型與推理等級跟著種類固定；
// 沒有金鑰時 exit 3，讓呼叫的人改用子代理。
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
const promptFile = join(dir, 'prompt.md');
writeFileSync(promptFile, '請審這個 PR。');
const seen = join(dir, 'seen.json');
// 假的 claude：記下拿到的參數、環境與 stdin，回一段把金鑰原樣帶出的結果，看工具會不會遮掉。
const fake = join(dir, 'fake-claude.mjs');
writeFileSync(fake, `
import { readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, input }));
process.stdout.write(JSON.stringify({ result: 'OK ' + process.env.ANTHROPIC_API_KEY, total_cost_usd: 1.5, num_turns: 3, is_error: false }));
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

test('金鑰只交給子程式，輸出裡遮掉；token 與私人字詞清單不給', () => {
  const env = { ...baseEnv, ISTOCK_REVIEW_API_KEY: KEY, CLAUDE_CODE_OAUTH_TOKEN: 'oauth', ANTHROPIC_AUTH_TOKEN: 'auth', LEAK_SCAN_WORDS: 'words', HTTPS_PROXY: 'http://proxy' };
  const r = run(['--kind', 'recheck', '--prompt-file', promptFile, '--budget', '20'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'OK [redacted]');
  assert.ok(!r.stderr.includes(KEY));
  assert.match(r.stderr, /1\.50 美元/);
  const s = JSON.parse(readFileSync(seen, 'utf8'));
  assert.equal(s.env.ANTHROPIC_API_KEY, KEY);
  for (const name of ['ISTOCK_REVIEW_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'LEAK_SCAN_WORDS']) assert.equal(s.env[name], undefined, name);
  assert.equal(s.env.HTTPS_PROXY, 'http://proxy');
  assert.equal(s.input, '請審這個 PR。');
  assert.equal(s.args[0], '--bare');
  const at = (flag) => s.args[s.args.indexOf(flag) + 1];
  assert.equal(at('--model'), 'claude-fable-5-2');
  assert.equal(at('--effort'), 'high');
  assert.equal(at('--max-budget-usd'), '20');
  const allowed = s.args.slice(s.args.indexOf('--allowedTools') + 1, s.args.indexOf('--disallowedTools'));
  assert.deepEqual(allowed.filter((t) => !/^(Read|Grep|Glob|Bash\(git (diff|log|show|status):\*\))$/.test(t)), []);
  for (const tool of ['Edit', 'Write', 'WebFetch', 'Read(**/.local/**)']) assert.ok(s.args.slice(s.args.indexOf('--disallowedTools')).includes(tool), tool);
});

test('--out 寫檔時也遮掉金鑰', () => {
  const out = join(dir, 'review.md');
  const r = run(['--kind', 'leak-read', '--prompt-file', promptFile, '--out', out], { ...baseEnv, ISTOCK_REVIEW_API_KEY: KEY });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(out, 'utf8'), 'OK [redacted]\n');
  const s = JSON.parse(readFileSync(seen, 'utf8'));
  const at = (flag) => s.args[s.args.indexOf(flag) + 1];
  assert.equal(at('--model'), 'claude-sonnet-5-5');
  assert.equal(at('--effort'), 'medium');
  assert.equal(at('--max-budget-usd'), '2');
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
  const env = { ...baseEnv, ISTOCK_REVIEW_API_KEY: KEY };
  assert.equal(run([], env).code, 2);
  assert.equal(run(['--prompt-file', promptFile], env).code, 2, '沒給 --kind');
  for (const kind of ['full', 'toString', '__proto__']) assert.equal(run(['--kind', kind, '--prompt-file', promptFile], env).code, 2, kind);
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile, '--model', 'claude-fable-5-2'], env).code, 2, '不能自己指定模型');
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile, '--effort', 'xhigh'], env).code, 2, '不能自己指定推理等級');
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile, '--budget', '-1'], env).code, 2);
  assert.equal(run(['--kind', 'recheck', '--prompt-file', promptFile, '--budget', '31'], env).code, 2, '超過上限');
  assert.equal(run(['--kind', 'leak-read', '--prompt-file', promptFile, '--budget', '6'], env).code, 2, '超過上限');
  assert.equal(run(['--kind', 'recheck', '--prompt-file'], env).code, 2);
});
