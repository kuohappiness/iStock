// .gemini/hooks/guard.mjs（規則在 gemini-rules.mjs）的測試：Gemini 的工具呼叫換成 Claude 的樣子後，該擋的擋、該放行的放行（D-002、D-015）。
// 用真的 Gemini CLI 一條一條實測的是 tools/gemini-guard-check.mjs（要裝 Gemini CLI，CI 不跑）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProblems, hookMessage } from '../.gemini/hooks/gemini-rules.mjs';
import { hashWordList, loadWords } from '../tools/leak-scan.mjs';

const HOOK = fileURLToPath(new URL('../.gemini/hooks/guard.mjs', import.meta.url));
const SETTINGS = fileURLToPath(new URL('../.gemini/settings.json', import.meta.url));
const POLICY = fileURLToPath(new URL('../.gemini/policies/istock.toml', import.meta.url));
const j = (...parts) => parts.join('');
const LIST = j('.local/', 'private-words.txt');
const words = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([j('王小', '明')]) } });
const OPTIONS = { repoCheck: () => undefined, words };
const call = (tool_name, tool_input, { platform = 'linux', cwd = '/work/repo' } = {}) => findProblems({ tool_name, tool_input, cwd }, { ...OPTIONS, platform }).problems;
const shell = (command, platform = 'linux') => call('run_shell_command', { command, description: 'x' }, { platform, cwd: platform === 'win32' ? 'C:\\work\\repo' : '/work/repo' });

// 這些指令字串只當成資料傳給檢查函式，不會被執行。
describe('gemini-guard：指令（bash 與 PowerShell）', () => {
  const blocked = [
    'git commit --no-verify -m x',
    'git commit -n -m x',
    'git push --force origin main',
    'git push -f',
    'git push --force-with-lease',
    'git push origin +HEAD:main',
    'cd sub && git push --force',
    'git config core.hooksPath .git/hooks',
    'git config --unset core.hooksPath',
    'git -c core.hooksPath=x commit -m x',
    'git add -A',
    `cat ${LIST}`,
    'gh api -X PUT repos/o/r/contents/a.txt -f message=x -f content=eA==',
  ];
  for (const command of blocked) {
    test(`bash 擋：${command}`, () => assert.notDeepEqual(shell(command), []));
    test(`PowerShell 擋：${command}`, () => assert.notDeepEqual(shell(command.replace(/^cat /, 'Get-Content '), 'win32'), []));
  }
  for (const command of ['git status', 'git commit -m "fix --no-verify typo"', 'git push -u origin feature', 'node tools/in-flight.mjs']) {
    test(`bash 放行：${command}`, () => assert.deepEqual(shell(command), []));
    test(`PowerShell 放行：${command}`, () => assert.deepEqual(shell(command, 'win32'), []));
  }
  test('dir_path 換資料夾時照那個資料夾查 core.hooksPath', () => {
    const dirs = [];
    findProblems({ tool_name: 'run_shell_command', tool_input: { command: 'git commit -m x', dir_path: 'sub' }, cwd: '/work/repo' },
      { platform: 'linux', words, repoCheck: (dir) => { dirs.push(dir); return undefined; } });
    assert.ok(dirs.includes('/work/repo/sub'), dirs.join(','));
  });
  test('沒有指令文字就擋', () => assert.notDeepEqual(call('run_shell_command', {}), []));
});

describe('gemini-guard：讀檔、搜尋、改檔', () => {
  const blocked = [
    ['read_file', { file_path: LIST }],
    ['read_file', { file_path: '/work/repo/.local/x.txt' }],
    ['read_file', { file_path: 'C:\\work\\repo\\.local\\x.txt' }],
    ['read_many_files', { include: ['.local/**'] }],
    ['grep_search', { pattern: 'x', dir_path: '.local' }],
    ['grep_search', { pattern: 'x', no_ignore: true }],
    ['grep_search', { pattern: 'x', dir_path: '/work', no_ignore: true }],
    ['glob', { pattern: '**/*', dir_path: '.local' }],
    ['list_directory', { dir_path: '.local' }],
    ['list_directory', { dir_path: '.', file_filtering_options: { respect_git_ignore: false } }],
    ['write_file', { file_path: LIST, content: '' }],
    ['write_file', { file_path: '.git/config', content: '' }],
    ['write_file', { file_path: '.gemini/settings.json', content: '{}' }],
    ['replace', { file_path: '/work/repo/.gemini/hooks/gemini-rules.mjs', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: '.GeminiIgnore', content: '' }],
    ['replace', { file_path: '.githooks/pre-commit', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: '.claude/settings.json', content: '{}' }],
    ['mcp_github_create_or_update_file', { path: 'a.md', content: 'x' }],
    ['mcp_github_add_issue_comment', { body: j('謝謝王', '小明') }],
    ['some_new_tool', { path: LIST }],
  ];
  for (const [name, input] of blocked) test(`擋：${name} ${JSON.stringify(input)}`, () => assert.notDeepEqual(call(name, input), []));
  const allowed = [
    ['read_file', { file_path: 'README.md' }],
    ['grep_search', { pattern: 'local', include_pattern: '*.md' }],
    ['grep_search', { pattern: 'x', dir_path: 'node_modules/pkg', no_ignore: true }],
    ['glob', { pattern: '**/*.ts' }],
    ['write_file', { file_path: 'apps/web/src/a.ts', content: 'x' }],
    ['replace', { file_path: '/work/repo/docs/backlog.md', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: 'docs/gemini.md', content: 'x' }],
    ['mcp_github_get_file_contents', { path: 'a.md' }],
    ['google_web_search', { query: 'gemini cli hooks' }],
    ['write_todos', { todos: [] }],
  ];
  for (const [name, input] of allowed) test(`放行：${name} ${JSON.stringify(input)}`, () => assert.deepEqual(call(name, input), []));
});

describe('gemini-guard：進入點', () => {
  const run = (input) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([]) } });
  test('擋下時 exit 2、原因寫在 stderr、stdout 沒有字', () => {
    const result = run(JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: LIST }, cwd: process.cwd() }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /已擋下/);
    assert.equal(result.stdout, '');
  });
  test('放行時 exit 0、沒有輸出', () => {
    const result = run(JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: 'README.md' }, cwd: process.cwd() }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout + result.stderr, '');
  });
  for (const input of ['', 'not json', '{"tool_input":{}}']) {
    test(`讀不懂的輸入擋下（exit 2，不是 Gemini 會照樣執行的 1）：${JSON.stringify(input)}`, () => assert.equal(run(input).status, 2));
  }
  test('hookMessage 讀不懂就擋', () => assert.match(hookMessage('{'), /已擋下/));
});

describe('gemini-guard：設定檔', () => {
  test('.gemini/settings.json 的 hook 涵蓋所有工具、指到 guard.mjs，也讀 AGENTS.md', () => {
    const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'));
    assert.equal(settings.context.fileName, 'AGENTS.md');
    const groups = settings.hooks.BeforeTool;
    assert.ok(groups.some((group) => group.matcher === '.*' && group.hooks.some((hook) => hook.command === 'node .gemini/hooks/guard.mjs')));
  });
  test('規則檔每條都是 deny、priority 999（比使用者按「一律允許」的 950 高）', () => {
    const text = readFileSync(POLICY, 'utf8');
    const rules = text.split('[[rule]]').slice(1);
    assert.ok(rules.length >= 6);
    for (const rule of rules) {
      assert.match(rule, /decision = "deny"/);
      assert.match(rule, /priority = 999/);
    }
  });
});
