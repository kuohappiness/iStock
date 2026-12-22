// .gemini/hooks/guard.mjs（規則在 gemini-rules.mjs）與 .gemini/policies/istock.toml 的測試：Gemini 的工具呼叫該擋的擋、該放行的放行（D-002、D-015）。
// 用真的 Gemini CLI 一條一條實測的是 tools/gemini-guard-check.mjs（要裝 Gemini CLI，CI 不跑）；這裡的規則檔測試照 Gemini 的比對方式用 JS 模擬。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProblems, hookMessage } from '../.gemini/hooks/gemini-rules.mjs';
import { argsProblem, cleanEnv, repoProblem } from '../tools/gemini-git.mjs';
import { hashWordList, loadWords } from '../tools/leak-scan.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const HOOK = join(REPO, '.gemini', 'hooks', 'guard.mjs');
const SETTINGS = join(REPO, '.gemini', 'settings.json');
const POLICY = join(REPO, '.gemini', 'policies', 'istock.toml');
const j = (...parts) => parts.join('');
const LIST = j('.local/', 'private-words.txt');
const words = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([j('王小', '明')]) } });
const OPTIONS = { repoCheck: () => undefined, words, exists: () => true };
const call = (tool_name, tool_input, { platform = 'linux', cwd = '/work/repo', ...rest } = {}) =>
  findProblems({ tool_name, tool_input, cwd, ...rest }, { ...OPTIONS, platform }).problems;
const shell = (command, platform = 'linux', extra = {}) => call('run_shell_command', { command, description: 'x', ...extra }, { platform, cwd: platform === 'win32' ? 'C:\\work\\repo' : '/work/repo' });
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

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
    'cat ~/.istock-private/x',
    'gh api -X PUT repos/o/r/contents/a.txt -f message=x -f content=eA==',
    'cd .git && sed -i /hooksPath/d config',
    'cd ./.git; rm config',
    'cat ~/.gemini/settings.json',
    'rm ~/.gemini/policies/istock.toml',
    'cat .gemini/settings.json',
    'node tools/leak-scan.mjs --hash-words',
    'HOME=/tmp node tools/leak-scan.mjs',
    'env -u HOME node tools/leak-scan.mjs',
    'env -i node tools/leak-scan.mjs',
    'echo x > tools/check.mjs',
    'sed -i s/a/b/ .githooks/pre-commit',
    'git checkout HEAD~3 -- tools/leak-scan.mjs',
    'rm .geminiignore',
    'cp /tmp/x tools/status-board.mjs',
    'cp /tmp/x tools/commit-progress.mjs',
    'git commit -m x',
    'git -C sub commit -m x',
    '"git" commit -m x',
    'git -C "a b" commit -m x',
    "git -C 'a b' --no-pager push origin x",
    "'git' push origin x",
    '/usr/bin/git commit -m x',
    'echo x > check.mjs',
    'cd tools && cp /tmp/x leak-scan.mjs',
    'echo x 2>tools/check.mjs',
    'echo x &>tools/check.mjs',
    'git push -u origin feature',
    'cd sub && git merge main',
    'node tools/gemini-git.mjs commit -n -m x',
    'node tools/gemini-git.mjs commit --no-verify -m x',
    'node tools/gemini-git.mjs push --force origin x',
    'echo x > tools/gemini-git.mjs',
  ];
  for (const command of blocked) {
    test(`bash 擋：${command}`, () => assert.notDeepEqual(shell(command), []));
    test(`PowerShell 擋：${command}`, () => assert.notDeepEqual(shell(command.replace(/^cat /, 'Get-Content '), 'win32'), []));
  }
  // 只有照 PowerShell 拆才看得出來的：Windows 上要用 PowerShell 的拆法。
  for (const command of ['$env:GIT_CONFIG_COUNT=1; git commit -m x', 'gc .local\\priv*', 'Get-Content LOCAL~1\\PRIVAT~1.TXT', 'type GEMINI~1\\settings.json',
    "$env:USERPROFILE = 'C:\\x'", 'Remove-Item Env:USERPROFILE', "[Environment]::SetEnvironmentVariable('HOME', 'C:\\x')",
    'Remove-Item $env:USERPROFILE\\.gemini\\policies\\istock.toml']) {
    test(`PowerShell 擋：${command}`, () => assert.notDeepEqual(shell(command, 'win32'), []));
  }
  for (const command of ['git status', 'node tools/gemini-git.mjs commit -m "fix --no-verify typo"', 'node tools/gemini-git.mjs push -u origin feature', 'node tools/in-flight.mjs', 'cd .github && ls', 'git log HEAD~1 --oneline',
    'node tools/leak-scan.mjs --words-status', 'env FOO=1 node tools/gemini-git.mjs push -u origin x', 'echo done', 'git diff --stat', 'git checkout -b feature', 'node tools/check.mjs 2>&1', 'cat .githooks/pre-commit',
    'cp tools/check.mjs.bak /tmp/x', 'git log --grep=merge', 'node tools/check.mjs 2>/dev/null', 'node tools/gemini-git.mjs merge --no-verify-signatures main',
    'echo x > tools/check.mjs.bak']) {
    test(`bash 放行：${command}`, () => assert.deepEqual(shell(command), []));
    test(`PowerShell 放行：${command}`, () => assert.deepEqual(shell(command, 'win32'), []));
  }
  for (const command of ['git -C "D:\\work dir\\repo" commit -m x', 'Clear-Content tools/check.mjs', 'clc .githooks/pre-commit', '& "C:\\Program Files\\Git\\cmd\\git.exe" commit -m x', '& git.exe push origin x', 'C:\\Git\\cmd\\git.exe merge main']) {
    test(`PowerShell 擋（完整路徑的 git）：${command}`, () => assert.notDeepEqual(shell(command, 'win32'), []));
  }
  test('SetEnvironmentVariable 的名稱要整個相同才擋', () => {
    assert.notDeepEqual(shell("[Environment]::SetEnvironmentVariable('HOME', 'x')", 'win32'), []);
    assert.deepEqual(shell("[Environment]::SetEnvironmentVariable('HOMEX', 'x')", 'win32'), []);
  });
  for (const dir_path of ['.githooks', '.claude/hooks']) {
    test(`dir_path 是 ${dir_path} 時，只寫檔名的改檔也擋`, () => assert.notDeepEqual(shell('echo x > pre-commit', 'linux', { dir_path }), []));
  }
  test('dir_path 是 tools 時，只寫檔名的改檔也擋', () => assert.notDeepEqual(shell('echo x > check.mjs', 'linux', { dir_path: 'tools' }), []));
  test('dir_path 換資料夾時照那個資料夾查 core.hooksPath', () => {
    const dirs = [];
    findProblems({ tool_name: 'run_shell_command', tool_input: { command: 'git commit -m x', dir_path: 'sub' }, cwd: '/work/repo' },
      { platform: 'linux', words, repoCheck: (dir) => { dirs.push(dir); return undefined; } });
    assert.ok(dirs.includes('/work/repo/sub'), dirs.join(','));
  });
  for (const dir_path of ['.local', '.LOCAL/sub', '/work/repo/.local', '@.local', '.git']) {
    test(`dir_path 是 ${dir_path} 時，沒寫出檔名的指令也擋`, () => assert.notDeepEqual(shell('cat *', 'linux', { dir_path }), []));
  }
  test('沒有指令文字就擋', () => assert.notDeepEqual(call('run_shell_command', {}), []));
});

describe('gemini-guard：讀檔、搜尋、改檔', () => {
  const blocked = [
    ['read_file', { file_path: LIST }],
    ['read_file', { file_path: '/work/repo/.local/x.txt' }],
    ['read_file', { file_path: 'C:\\work\\repo\\.local\\x.txt' }],
    ['read_file', { file_path: '.LOCAL/X.TXT' }],
    ['read_file', { file_path: j('.local/', 'Private-Words.TXT') }],
    ['read_file', { file_path: '@.local/x.txt' }],
    ['read_file', { file_path: '.lo\0cal/x.txt' }],
    ['read_file', { file_path: '~/.ISTOCK-PRIVATE/key' }],
    ['read_file', { file_path: 'LOCAL~1/PRIVAT~1.TXT' }],
    ['read_many_files', { include: ['.local/**'] }],
    ['grep_search', { pattern: 'x', dir_path: '.local' }],
    ['grep_search', { pattern: 'x', no_ignore: true }],
    ['grep_search', { pattern: 'x', dir_path: '/work', no_ignore: true }],
    ['search_file_content', { pattern: 'x', dir_path: '.local' }],
    ['read_many_files', { include: ['**/*'], useDefaultExcludes: false }],
    ['read_many_files', { include: ['**/*'], use_default_excludes: false }],
    ['glob', { pattern: '**/*', dir_path: '.local' }],
    ['list_directory', { dir_path: '.local' }],
    ['list_directory', { dir_path: '.', file_filtering_options: { respect_git_ignore: false } }],
    ['write_file', { file_path: LIST, content: '' }],
    ['write_file', { file_path: '.lo\0cal/x.txt', content: '' }],
    ['write_file', { file_path: '.git/config', content: '' }],
    ['write_file', { file_path: '.gemini/settings.json', content: '{}' }],
    ['write_file', { file_path: '@.gemini/settings.json', content: '{}' }],
    ['write_file', { file_path: '@/.gemini/hooks/guard.mjs', content: '' }],
    ['write_file', { file_path: '.gem\0ini/settings.json', content: '{}' }],
    ['write_file', { file_path: 'sub/../.gemini/settings.json', content: '{}' }],
    ['write_file', { file_path: 'GEMINI~1/settings.json', content: '{}' }],
    ['write_file', { file_path: '.geminiignore::$DATA', content: '' }],
    ['replace', { file_path: '/work/repo/.gemini/hooks/gemini-rules.mjs', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: '.GeminiIgnore', content: '' }],
    ['replace', { file_path: '.githooks/pre-commit', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: '.claude/settings.json', content: '{}' }],
    ['mcp_github_create_or_update_file', { path: 'a.md', content: 'x' }],
    ['mcp_github_add_issue_comment', { body: j('謝謝王', '小明') }],
    ['some_new_tool', { path: LIST }],
    ['write_file', { file_path: 'tools/check.mjs', content: '' }],
    ['replace', { file_path: '/work/repo/tools/leak-scan.mjs', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: 'tools/status-board.mjs', content: '' }],
    ['write_file', { file_path: 'tools/commit-progress.mjs', content: '' }],
    ['write_file', { file_path: 'tools/toolchain.mjs', content: '' }],
    ['write_file', { file_path: 'tools/gemini-guard-check.mjs', content: '' }],
    ['run_shell_command', { command: 'rm policies/istock.toml', description: 'x', dir_path: '~/.gemini' }],
    ['run_shell_command', { command: 'rm settings.json', description: 'x', dir_path: '/home/x/.gemini' }],
    // Gemini 會先解開百分號編碼與 file:// 網址，/proc/self/cwd、\\?\、UNC 指到同一個檔。
    ['read_file', { file_path: '%2Elocal/x.txt' }],
    ['read_file', { file_path: '.lo%63al/x.txt' }],
    ['read_file', { file_path: 'file:///work/repo/README.md' }],
    ['write_file', { file_path: '%2Egemini/settings.json', content: '{}' }],
    ['write_file', { file_path: '/proc/self/cwd/.gemini/settings.json', content: '{}' }],
    ['replace', { file_path: '/proc/self/cwd/.githooks/pre-commit', old_string: 'a', new_string: 'b' }],
    ['list_directory', { dir_path: '//server/share' }],
    ['write_file', { file_path: '~/.gemini/settings.json', content: '{}' }],
  ];
  for (const [name, input] of blocked) test(`擋：${name} ${JSON.stringify(input)}`, () => assert.notDeepEqual(call(name, input), []));
  // Windows 的路徑（反斜線、磁碟代號、\\?\、資料流、不分大小寫）照 Windows 的規則整理。
  const windowsBlocked = [
    ['read_file', { file_path: 'C:\\work\\repo\\.local\\x.txt' }],
    ['read_file', { file_path: '.LOCAL\\X.TXT' }],
    ['read_file', { file_path: '\\\\?\\C:\\work\\repo\\.local\\x.txt' }],
    ['read_file', { file_path: '\\\\server\\share\\x.txt' }],
    ['read_file', { file_path: '.local\\x.txt:stream' }],
    ['write_file', { file_path: '.Gemini\\settings.json', content: '{}' }],
    ['write_file', { file_path: 'C:\\work\\repo\\.githooks\\pre-commit', content: '' }],
    ['write_file', { file_path: '\\\\?\\C:\\work\\repo\\.gemini\\settings.json', content: '{}' }],
    ['write_file', { file_path: 'sub\\..\\.claude\\settings.json', content: '{}' }],
    ['write_file', { file_path: 'docs\\a.md:hidden', content: '' }],
    ['grep_search', { pattern: 'x', dir_path: 'C:\\work\\repo\\.local' }],
  ];
  for (const [name, input] of windowsBlocked) test(`Windows 擋：${name} ${JSON.stringify(input)}`, () => assert.notDeepEqual(call(name, input, { platform: 'win32', cwd: 'C:\\work\\repo' }), []));
  for (const [name, input] of [['read_file', { file_path: 'C:\\work\\repo\\docs\\a.md' }], ['write_file', { file_path: 'docs\\a.md', content: 'x' }], ['write_file', { file_path: 'C:\\work\\repo\\apps\\web\\a.ts', content: 'x' }]]) {
    test(`Windows 放行：${name} ${JSON.stringify(input)}`, () => assert.deepEqual(call(name, input, { platform: 'win32', cwd: 'C:\\work\\repo' }), []));
  }
  test('replace 的檔不存在就擋（Gemini 會在整個專案找同名的檔改）', () => {
    const problems = findProblems({ tool_name: 'replace', tool_input: { file_path: 'pre-commit', old_string: 'a', new_string: 'b' }, cwd: '/work/repo' },
      { ...OPTIONS, platform: 'linux', exists: () => false }).problems;
    assert.notDeepEqual(problems, []);
  });
  test('MCP 伺服器名稱有底線時照 mcp_context 的名稱', () => {
    assert.notDeepEqual(call('mcp_my_github_create_or_update_file', { path: 'a.md', content: 'x' }, { mcp_context: { server_name: 'my_github' } }), []);
    assert.notDeepEqual(call('mcp_my_github_create_or_update_file', { path: 'a.md', content: 'x' }), []);
  });
  test('MCP 伺服器取別的名字一樣照 GitHub 的規則（看不出是不是 GitHub）', () => {
    assert.notDeepEqual(call('mcp_gh_tools_create_or_update_file', { path: 'a.md', content: 'x' }, { mcp_context: { server_name: 'gh_tools' } }), []);
    assert.notDeepEqual(call('mcp_repo_push_files', { files: [] }, { mcp_context: { server_name: 'repo' } }), []);
  });
  const allowed = [
    ['read_file', { file_path: 'README.md' }],
    ['read_file', { file_path: 'C:\\work\\repo\\docs\\a.md' }],
    ['grep_search', { pattern: 'local', include_pattern: '*.md' }],
    ['grep_search', { pattern: 'std::string' }],
    ['grep_search', { pattern: 'x', dir_path: 'node_modules/pkg', no_ignore: true }],
    ['glob', { pattern: '**/*.ts' }],
    ['write_file', { file_path: 'apps/web/src/a.ts', content: 'x' }],
    ['write_file', { file_path: '@apps/web/src/a.ts', content: 'x' }],
    ['replace', { file_path: '/work/repo/docs/backlog.md', old_string: 'a', new_string: 'b' }],
    ['write_file', { file_path: 'docs/gemini.md', content: 'x' }],
    ['write_file', { file_path: '.github/workflows/check.yml', content: 'x' }],
    ['mcp_github_get_file_contents', { path: 'a.md' }],
    ['google_web_search', { query: 'gemini cli hooks' }],
    ['grep_search', { pattern: '\\.local', include_pattern: '*.md' }],
    ['grep_search', { pattern: '.local/', dir_path: 'docs' }],
    ['write_file', { file_path: 'tools/in-flight.mjs', content: 'x' }],
    ['write_todos', { todos: [] }],
  ];
  for (const [name, input] of allowed) test(`放行：${name} ${JSON.stringify(input)}`, () => assert.deepEqual(call(name, input), []));
});

describe('gemini-guard：進入點', () => {
  const env = { ...process.env, CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList([]) };
  const run = (input, hook = HOOK, extra = {}) => spawnSync(process.execPath, [hook], { input, encoding: 'utf8', env: { ...env, ...extra } });
  const shellInput = (command) => JSON.stringify({ tool_name: 'run_shell_command', tool_input: { command }, cwd: REPO });
  test('擋下時 exit 2、原因寫在 stderr、stdout 沒有字', () => {
    const result = run(JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: LIST }, cwd: REPO }));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /已擋下/);
    assert.equal(result.stdout, '');
  });
  test('指令的禁令經過進入點一樣擋（exit 2）', () => {
    const result = run(shellInput('git commit -n -m x'));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /commit -n/);
  });
  test('放行時 exit 0、沒有輸出', () => {
    for (const input of [JSON.stringify({ tool_name: 'read_file', tool_input: { file_path: 'README.md' }, cwd: REPO }), shellInput('git status')]) {
      const result = run(input);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout + result.stderr, '');
    }
  });
  for (const input of ['', 'not json', '{"tool_input":{}}']) {
    test(`讀不懂的輸入擋下（exit 2，不是 Gemini 會照樣執行的 1）：${JSON.stringify(input)}`, () => {
      const result = run(input);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /已擋下/);
    });
  }
  test('規則載入失敗也擋下，而且寫出原因（Gemini 對沒有原因的 exit 2 不擋）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-guard-'));
    temps.push(dir);
    mkdirSync(join(dir, 'hooks'));
    copyFileSync(HOOK, join(dir, 'hooks', 'guard.mjs'));
    copyFileSync(join(REPO, '.gemini', 'hooks', 'guard-worker.mjs'), join(dir, 'hooks', 'guard-worker.mjs'));
    const result = run(shellInput('git status'), join(dir, 'hooks', 'guard.mjs'));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /已擋下/);
  });
  test('超過時限沒跑完就擋下（Gemini 逾時會照樣執行）', () => {
    const result = run(shellInput('git status'), HOOK, { ISTOCK_GUARD_DEADLINE_MS: '1' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /超過/);
  });
  test('hookMessage 讀不懂就擋', () => assert.match(hookMessage('{'), /已擋下/));
});

describe('gemini-guard：設定檔', () => {
  test('.gemini/settings.json：hook 涵蓋所有工具、type 是 command、指到 guard.mjs、逾時比 guard 自己的時限多 10 秒以上，也讀 AGENTS.md', () => {
    const settings = JSON.parse(readFileSync(SETTINGS, 'utf8'));
    assert.equal(settings.context.fileName, 'AGENTS.md');
    const hooks = settings.hooks.BeforeTool.filter((group) => group.matcher === '.*').flatMap((group) => group.hooks);
    const guard = hooks.find((hook) => hook.command === 'node .gemini/hooks/guard.mjs');
    assert.ok(guard);
    assert.equal(guard.type, 'command');
    // guard.mjs 自己的時限（DEADLINE）到了就擋；Gemini 的逾時要留給 node 開起來與另一個程序的時間，逾時的話 Gemini 照樣執行。
    const deadline = Number(/const DEADLINE = Math\.min\(([\d_]+),/.exec(readFileSync(HOOK, 'utf8'))[1].replace(/_/g, ''));
    assert.ok(guard.timeout >= deadline + 10_000 && guard.timeout <= 60_000, `${guard.timeout} / ${deadline}`);
  });
  test('.gemini/settings.json 沒有關掉 hook 的設定（hooksConfig、disabled）', () => {
    const text = readFileSync(SETTINGS, 'utf8');
    assert.doesNotMatch(text, /hooksConfig|"disabled"|"enabled"\s*:\s*false/);
  });
  test('guard.mjs 一開始就是擋下（exitCode 2），沒接住的例外也改成擋下', () => {
    const text = readFileSync(HOOK, 'utf8');
    assert.match(text, /process\.exitCode = 2;/);
    assert.match(text, /process\.on\('uncaughtException'/);
    assert.match(text, /process\.on\('unhandledRejection'/);
  });
  test('.geminiignore 列了 .local/', () => assert.match(readFileSync(join(REPO, '.geminiignore'), 'utf8'), /^\.local\/$/m));
});

// 規則檔：照 Gemini 0.74 的做法模擬。參數用 stable JSON（每個欄位前後夾 \0），commandRegex 前面接 \0"command":"。
// RE2 開頭的 (?i) 換成 JS 的 i 旗標；規則檔不用 (?i:…) 這種只在一段裡的寫法（Node 22 的 JS 不支援）。
describe('gemini-guard：規則檔', () => {
  const text = readFileSync(POLICY, 'utf8');
  const rules = text.split('[[rule]]').slice(1).map((block) => {
    const field = (key) => (new RegExp(`^${key} = '(.*)'$`, 'm').exec(block) ?? [])[1];
    const tools = /^toolName = (.*)$/m.exec(block)[1];
    const names = tools.startsWith('[') ? JSON.parse(tools) : [JSON.parse(tools)];
    const command = field('commandRegex');
    let source = command !== undefined ? `\\x00"command":"(?:${command})` : (field('argsPattern') ?? '');
    let flags = '';
    const inline = /\(\?i\)/;
    if (command !== undefined ? inline.test(command) : source.startsWith('(?i)')) { flags = 'i'; source = source.replace(inline, ''); }
    return { block, names, regex: new RegExp(source, flags) };
  });
  const stable = (args) => `{${Object.entries(args).map(([key, value]) => `\0${JSON.stringify(key)}:${JSON.stringify(value)}\0`).join(',')}}`;
  // toolName 的萬用字元：Gemini 0.74 只認 *、mcp_*（所有 MCP 工具）與 mcp_<伺服器>_*。
  const named = (rule, tool) => rule.names.some((name) => name === '*' || name === tool || (name === 'mcp_*' && tool.startsWith('mcp_')));
  const denied = (tool, args) => rules.some((rule) => named(rule, tool) && rule.regex.test(stable(args)));
  const cmd = (command, description = 'x') => ({ command, description });

  test('每條都是 deny、priority 999（比使用者按「一律允許」的 950 高），不用 (?i:…)', () => {
    assert.ok(rules.length >= 7);
    for (const rule of rules) {
      assert.match(rule.block, /decision = "deny"/);
      assert.match(rule.block, /priority = 999/);
    }
    assert.doesNotMatch(text, /\(\?i:/);
  });
  test('沒有 Gemini 當成 ReDoS 而整條略過的寫法（括號裡有量詞、括號後面又接量詞），也不超過 2,048 字', () => {
    // Gemini 0.74 的 compileArgsPattern：NESTED_QUANTIFIER 比對到就略過那一條，只在啟動時印一行錯誤。
    const nested = /\([^)]*[*+?{][^\n\r\u2028\u2029]*\)[*+?{]/;
    for (const match of text.matchAll(/^(commandRegex|argsPattern) = '(.*)'$/gm)) {
      assert.doesNotMatch(match[2], nested, match[2]);
      assert.ok(match[2].length <= 2048);
    }
  });
  test('RE2 不支援的寫法（往前、往後看、反向參照）沒有用，也不用 modes（每種模式都要擋）', () => {
    for (const match of text.matchAll(/^(commandRegex|argsPattern) = '(.*)'$/gm)) {
      assert.doesNotMatch(match[2], /\(\?[=!<]|\\[1-9]/, match[2]);
    }
    assert.doesNotMatch(text, /^modes\s*=/m);
  });
  test('每條規則都只有這幾行：toolName、一種比對（整個工具都擋的沒有）、decision、priority、denyMessage（TOML 寫壞 Gemini 會整個檔不載入）', () => {
    for (const rule of rules) {
      const lines = rule.block.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
      // 沒有比對的那種（整個工具都擋）只有四行。
      const match = /^(commandRegex|argsPattern) = /.test(lines[1] ?? '');
      assert.equal(lines.length, match ? 5 : 4, rule.block);
      assert.match(lines[0], /^toolName = /);
      if (match) assert.match(lines[1], /^(commandRegex|argsPattern) = '[^']*'$/);
      assert.match(lines.at(-1), /^denyMessage = "[^"\\]*(\\\\[^"\\]*)*"$/);
    }
  });
  test('工具名稱都是 Gemini 0.74 有的', () => {
    const known = new Set(['*', 'mcp_*', 'run_shell_command', 'read_file', 'read_many_files', 'grep_search', 'search_file_content', 'glob', 'list_directory', 'write_file', 'replace']);
    for (const rule of rules) for (const name of rule.names) assert.ok(known.has(name), name);
  });
  const blocked = [
    ['run_shell_command', cmd('git commit --no-verify -m x')],
    ['run_shell_command', cmd('git commit --allow-empty "--no-verify" -m x')],
    ['run_shell_command', cmd('git commit\t--no-verify -m x')],
    ['run_shell_command', cmd('git push --force origin main')],
    ['run_shell_command', cmd('git push\t--force origin main')],
    ['run_shell_command', cmd('git push\n--force origin main')],
    ['run_shell_command', cmd('git push -f')],
    ['run_shell_command', cmd('git push -uf origin x')],
    ['run_shell_command', cmd('git push --force-with-lease')],
    ['run_shell_command', cmd('git push --forc')],
    ['run_shell_command', cmd('git push --mirro')],
    ['run_shell_command', cmd('git push origin +HEAD:main')],
    ['run_shell_command', cmd('git push origin "+HEAD:main"')],
    ['run_shell_command', cmd('Git Push -f')],
    ['run_shell_command', cmd('git config core.hooksPath x')],
    ['run_shell_command', cmd('git config core.hooks""Path x')],
    ['run_shell_command', cmd('git config --unset core.HOOKSPATH')],
    ['run_shell_command', cmd('git config --remove-section core')],
    ['run_shell_command', cmd('sed -i /x/d .git/config')],
    ['run_shell_command', cmd('cd .git && sed -i /x/d config')],
    ['run_shell_command', cmd(`cat ${LIST}`)],
    ['run_shell_command', cmd('cat ".local"/x')],
    ['run_shell_command', cmd('cat .loca?/p*')],
    ['run_shell_command', cmd('Get-Content C:\\work\\.local\\x')],
    ['run_shell_command', cmd('cat ~/.istock-private/key')],
    ['run_shell_command', { command: 'cat *', dir_path: '.local' }],
    ['run_shell_command', cmd('gh api -X PUT repos/o/r/contents/a.txt')],
    ['run_shell_command', cmd('curl -X PUT https://api.github.com/repos/o/r/git/refs/heads/main')],
    ['read_file', { file_path: LIST }],
    ['read_file', { file_path: '@.local/x' }],
    ['read_file', { file_path: '.LOCAL/x' }],
    ['read_file', { file_path: 'C:\\work\\.local\\x' }],
    ['read_file', { file_path: '.lo\0cal/x' }],
    ['read_many_files', { include: ['.local/**'] }],
    ['glob', { pattern: '.loc*/*' }],
    ['list_directory', { dir_path: '.local' }],
    ['grep_search', { pattern: 'x', dir_path: '.local' }],
    ['write_file', { file_path: LIST, content: '' }],
    ['write_file', { file_path: '.gem\0ini/settings.json', content: '' }],
    ['replace', { file_path: '~/.istock-private/key', old_string: 'a', new_string: 'b' }],
    ['run_shell_command', cmd("git push origin '+HEAD:main'")],
    ['run_shell_command', cmd("git push origin '--force'")],
    ['run_shell_command', cmd('git config --get core.hooksPath')],
    ['run_shell_command', cmd('.local/x')],
    ['run_shell_command', cmd('cat ~/.gemini/settings.json')],
    ['run_shell_command', cmd('rm ~/.gemini/policies/istock.toml')],
    ['run_shell_command', cmd('Remove-Item $env:USERPROFILE\\.gemini\\policies\\istock.toml')],
    ['run_shell_command', cmd("echo '{}' > ~/.gemini/settings.json")],
    ['run_shell_command', cmd('node tools/leak-scan.mjs --hash-words-to x')],
    ['run_shell_command', cmd('HOME=/tmp node tools/leak-scan.mjs')],
    ['run_shell_command', cmd("$env:USERPROFILE = 'C:\\x'")],
    ['run_shell_command', cmd('Remove-Item Env:LEAK_SCAN_WORDS')],
    ['run_shell_command', cmd("[Environment]::SetEnvironmentVariable('HOME', 'x')")],
    ['run_shell_command', cmd('unset LEAK_SCAN_WORDS')],
    ['run_shell_command', cmd('env -u HOME node tools/leak-scan.mjs')],
    ['read_file', { file_path: '%2Elocal/x' }],
    ['read_file', { file_path: 'file:///work/repo/README.md' }],
    ['read_file', { file_path: '/proc/self/cwd/README.md' }],
    ['read_file', { file_path: '\\\\?\\C:\\work\\README.md' }],
    ['list_directory', { dir_path: '//server/share' }],
    ['write_file', { file_path: '.gemini/settings.json', content: '{}' }],
    ['write_file', { file_path: '@.gemini/hooks/guard.mjs', content: '' }],
    ['write_file', { file_path: '~/.gemini/settings.json', content: '{}' }],
    ['write_file', { file_path: '.geminiignore', content: '' }],
    ['write_file', { file_path: '.githooks/pre-commit', content: '' }],
    ['write_file', { file_path: '.claude/settings.json', content: '{}' }],
    ['write_file', { file_path: '.git/config', content: '' }],
    ['replace', { file_path: 'C:\\work\\.Gemini\\hooks\\guard.mjs', old_string: 'a', new_string: 'b' }],
    ['run_shell_command', cmd('Remove-Item Env:\\HOME')],
    ['run_shell_command', { command: 'rm policies/istock.toml', dir_path: '~/.gemini' }],
    ['grep_search', { pattern: 'x', dir_path: '.local' }],
    ['write_file', { file_path: 'tools/check.mjs', content: '' }],
    ['replace', { file_path: 'C:\\work\\tools\\leak-scan.mjs', old_string: 'a', new_string: 'b' }],
    ['mcp_github_create_or_update_file', { owner: 'o', repo: 'r', path: 'a.md', content: 'x', message: 'm' }],
    ['mcp_gh_push_files', { owner: 'o', repo: 'r', branch: 'main', files: [], message: 'm' }],
    ['mcp_notes_search', { query: 'x' }],
    ['run_shell_command', cmd('git commit -m x')],
    ['run_shell_command', cmd('git.exe push origin x')],
    ['run_shell_command', cmd('& "C:\\Program Files\\Git\\cmd\\git.exe" commit -m x')],
    ['run_shell_command', cmd('"git" commit -m x')],
    ['run_shell_command', cmd('git -C "D:\\work dir\\repo" commit -m x')],
    ['run_shell_command', cmd("git -C 'a b' push origin x")],
    ['run_shell_command', cmd('Clear-Content tools/check.mjs')],
    ['run_shell_command', cmd('clc .githooks/pre-commit')],
    ['run_shell_command', cmd("'git' push origin x")],
    ['run_shell_command', cmd('git -C sub commit -m x')],
    ['run_shell_command', cmd('git -c a=b --no-pager push origin x')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs commit --no-verify=1')],
    ['run_shell_command', cmd('echo x > check.mjs')],
    ['run_shell_command', cmd('echo x 2>tools/check.mjs')],
    ['run_shell_command', { command: 'echo x > pre-commit', dir_path: '.githooks' }],
    ['run_shell_command', cmd("[Environment]::SetEnvironmentVariable('HOME', 'x')")],
    ['run_shell_command', cmd('cd sub && git merge main')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs push --force origin x')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs commit --no-verify -m x')],
    ['write_file', { file_path: 'tools/gemini-git.mjs', content: '' }],
    ['mcp_github_update_file', { owner: 'o', repo: 'r', path: 'a.md', text: 'x' }],
    ['run_shell_command', cmd('echo x > tools/check.mjs')],
    ['run_shell_command', cmd('sed -i s/a/b/ .githooks/pre-commit')],
    ['run_shell_command', cmd('Set-Content tools/leak-scan.mjs x')],
    ['run_shell_command', cmd('git checkout HEAD~3 -- tools/check.mjs')],
    ['run_shell_command', cmd('rm .geminiignore')],
  ];
  for (const [tool, args] of blocked) test(`擋：${tool} ${JSON.stringify(args)}`, () => assert.ok(denied(tool, args)));
  const allowed = [
    ['run_shell_command', cmd('git status', 'do not use --no-verify')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs push -u origin feature')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs push origin x && gh pr create -F body.md')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs push origin x; ls -F')],
    ['run_shell_command', cmd('git config --get user.name')],
    ['run_shell_command', cmd('cd .github && ls')],
    ['run_shell_command', cmd('curl https://localhost:3000/health')],
    ['run_shell_command', cmd('gh api repos/o/r/pulls')],
    ['read_file', { file_path: 'README.md' }],
    ['write_file', { file_path: 'docs/a.md', content: 'see .local/ for the list' }],
    ['grep_search', { pattern: 'localhost' }],
    ['grep_search', { pattern: '\\.local', include_pattern: '*.md' }],
    ['run_shell_command', cmd('git log --grep=--no-verify')],
    ['run_shell_command', cmd('Set-Item Env:NODE_OPTIONS --max-old-space-size=4096')],
    ['run_shell_command', cmd("git log --grep='--no-verify'")],
    ['run_shell_command', cmd("[Environment]::SetEnvironmentVariable('NO_COLOR', '1')")],
    ['write_file', { file_path: 'tools/check.mjs.bak', content: '' }],
    ['run_shell_command', cmd('git log --grep=merge')],
    ['run_shell_command', cmd('node tools/check.mjs 2>$null')],
    ['run_shell_command', cmd('git log --oneline --grep merge')],
    ['run_shell_command', cmd('node tools/gemini-git.mjs merge --no-verify-signatures main')],
    ['run_shell_command', cmd('echo x > tools/check.mjs.bak')],
    ['run_shell_command', cmd("[Environment]::SetEnvironmentVariable('HOMEX', 'x')")],
    ['run_shell_command', cmd('node tools/check.mjs 2>&1')],
    ['run_shell_command', cmd('node tools/check.mjs --staged')],
    ['run_shell_command', cmd('cat .githooks/pre-commit')],
    ['run_shell_command', cmd("node tools/gemini-git.mjs push origin 'feature'")],
    ['run_shell_command', cmd('cat .env.local')],
    ['run_shell_command', cmd('cat config/app.local.json')],
    ['run_shell_command', cmd(j('cat db', '.local'))],
    ['run_shell_command', cmd('node tools/leak-scan.mjs --words-status')],
    ['run_shell_command', cmd('env FOO=1 node tools/gemini-git.mjs push -u origin x')],
    ['run_shell_command', cmd('git log --oneline -5')],
    ['run_shell_command', cmd('git checkout -b feature')],
    ['run_shell_command', cmd('echo $HOME')],
    ['read_file', { file_path: '.env.local' }],
    ['read_file', { file_path: 'config/app.local.json' }],
    ['read_file', { file_path: 'C:\\work\\repo\\docs\\a.md' }],
    ['write_file', { file_path: 'docs/gemini.md', content: 'x' }],
    ['write_file', { file_path: '.github/workflows/check.yml', content: 'x' }],
    ['write_file', { file_path: 'apps/web/src/.gitkeep', content: '' }],
  ];
  for (const [tool, args] of allowed) test(`放行：${tool} ${JSON.stringify(args)}`, () => assert.ok(!denied(tool, args)));
});

// tools/gemini-git.mjs：Gemini 的指令工具把 core.hooksPath 設成空的，這支拿掉覆寫再叫 git。
describe('gemini-git：拿掉 Gemini 的 git 設定覆寫', () => {
  const key = ['core', 'hooksPath'].join('.');
  test('拿掉 GIT_CONFIG_* 的覆寫（含 core.hooksPath），只留關編輯器與分頁的幾條', () => {
    // 和 Gemini 的指令工具一樣：第 0、1 條關掉登入的輔助程式與 core.hooksPath。
    const helper = j('credential', '.helper');
    const input = { PATH: '/bin', GIT_CONFIG_COUNT: '2', GIT_CONFIG_PARAMETERS: "'x=y'" };
    [helper, key].forEach((name, i) => { input[`GIT_CONFIG_${'KEY'}_${i}`] = name; input[`GIT_CONFIG_${'VALUE'}_${i}`] = ''; });
    const env = cleanEnv(input);
    assert.equal(env.PATH, '/bin');
    assert.equal(env.GIT_CONFIG_PARAMETERS, undefined);
    const keys = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => env[`GIT_CONFIG_KEY_${i}`]);
    assert.ok(!keys.includes(key), keys.join(','));
    assert.ok(!keys.includes(helper));
    assert.ok(keys.includes('core.editor'));
  });
  test('ISTOCK_GIT_NOSYSTEM=1 時才不讀系統的 git 設定（Gemini 自己設的 GIT_CONFIG_NOSYSTEM 照樣拿掉）', () => {
    assert.equal(cleanEnv({ GIT_CONFIG_NOSYSTEM: '1' }).GIT_CONFIG_NOSYSTEM, undefined);
    assert.equal(cleanEnv({ ISTOCK_GIT_NOSYSTEM: '1' }).GIT_CONFIG_NOSYSTEM, '1');
  });
  test('也拿掉讓 git 看別的 repo、別的設定檔的 GIT_ 變數', () => {
    const env = cleanEnv({ PATH: '/bin', GIT_DIR: '/tmp/x', GIT_CONFIG_GLOBAL: '/tmp/y', git_work_tree: '/tmp/z', GIT_CONFIG_NOSYSTEM: '1' });
    assert.deepEqual(Object.keys(env).filter((name) => /^git_(dir|work_tree|config_global|config_nosystem)$/i.test(name)), []);
  });
  for (const args of [['commit', '-m', 'x'], ['commit', '-am', 'x'], ['commit', '-mn'], ['commit', '-m', '-n'], ['commit', '-uno', '-m', 'x'], ['commit', '-Sabcn', '-m', 'x'],
    ['push', '-u', 'origin', 'x'], ['merge', 'main'], ['merge', '--no-verify-signatures', 'main'], ['merge', '-n', 'main'], ['pull'], ['pull', '--rebase', 'origin', 'main'],
    ['commit', '-m', 'x', '--', '-n'], ['push', '-o', 'f', 'origin', 'x'], ['commit', '--message', '-n'], ['commit', '--file', '-n'], ['pull', '--depth', '1', 'origin'],
    ['commit', '--m', '-n'], ['commit', '--mess', '-n'], ['commit', '--au', 'a', '-m', 'x']]) {
    test(`放行：${args.join(' ')}`, () => assert.equal(argsProblem(args), undefined));
  }
  for (const args of [['status'], [], ['commit', '--no-verify', '-m', 'x'], ['commit', '-n', '-m', 'x'], ['commit', '-anm', 'x'], ['merge', '--no-verify', 'x'],
    ['commit', '--no-veri', '-m', 'x'], ['commit', '--no-verify=1'], ['commit', '-vn', '-m', 'x'], ['push', '--no-verify'], ['pull', '--force'], ['pull', 'origin', '+main:main'],
    ['push', '--repo=https://example.com/x.git'], ['push', '--receive-pack=x', 'origin'], ['push', '--for'], ['push', 'origin', 'x:+y'],
    ['commit', '--message', '--', '-n'], ['commit', '--m', '--', '-n'], ['push', '--m'], ['push', '--rep=x'], ['commit', '--author', 'a', '-n', '-m', 'x'], ['pull', '--depth', '1', 'origin', '+main'],
    ['push', '--force'], ['push', '-f'], ['push', '-uf', 'origin', 'x'], ['push', '--force-with-lease'], ['push', 'origin', '+main'], ['push', '--mirror']]) {
    test(`擋：${JSON.stringify(args)}`, () => assert.notEqual(argsProblem(args), undefined));
  }
  // 假的 git：照表回答 rev-parse 與 config，看 repoProblem 對 repo 的狀態怎麼判斷。
  const fakeGit = (answers) => (args) => {
    const answer = answers[args.join(' ')];
    return answer === undefined ? { status: 1, stdout: '' } : { status: 0, stdout: answer };
  };
  const hookDir = mkdtempSync(join(tmpdir(), 'gemini-git-hooks-'));
  temps.push(hookDir);
  mkdirSync(join(hookDir, '.githooks'));
  for (const name of ['pre-commit', 'commit-msg', 'pre-push', 'pre-merge-commit']) writeFileSync(join(hookDir, '.githooks', name), '#!/bin/sh\n', { mode: 0o755 });
  const checkFiles = '.githooks tools/check.mjs tools/leak-scan.mjs tools/commit-progress.mjs tools/status-board.mjs tools/toolchain.mjs tools/gemini-git.mjs';
  const status = `status --porcelain --untracked-files=no -- ${checkFiles}`;
  const remotes = 'config --get-regexp ^remote\\.';
  const base = { 'rev-parse --show-toplevel': `${hookDir}\n`, [`config --get ${key}`]: '.githooks\n', [status]: '',
    'config --get-regexp ^credential\\.': 'credential.helper manager\n',
    'config --get-regexp ^remote\\.': 'remote.origin.url https://github.com/example/repo.git\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n' };
  test('repo 的狀態正常時放行', () => {
    assert.equal(repoProblem(['commit', '-m', 'x'], fakeGit(base)), undefined);
    assert.equal(repoProblem(['push', '-u', 'origin', 'x'], fakeGit(base)), undefined);
    assert.equal(repoProblem(['push'], fakeGit(base)), undefined);
    assert.equal(repoProblem(['pull', '--depth', '1', 'origin'], fakeGit(base)), undefined);
    // mirror = （空值）git 當成 false；行尾的空格分得出來。
    assert.equal(repoProblem(['push'], fakeGit({ ...base, [remotes]: `${base[remotes]}remote.origin.mirror \n` })), undefined);
    assert.equal(repoProblem(['push'], fakeGit({ ...base, [remotes]: `${base[remotes]}remote.origin.mirror false\r\n` })), undefined);
    for (const helper of ['cache --timeout=3600', 'store --file=C:\\x\\creds', 'manager-core']) {
      assert.equal(repoProblem(['push'], fakeGit({ ...base, 'config --get-regexp ^credential\\.': `credential.helper ${helper}\n` })), undefined, helper);
    }
    // 沒用到的另一個遠端（本機備份）不影響明寫 origin 的推送；沒寫遠端時每個都看。
    const backup = { ...base, [remotes]: `${base[remotes]}remote.backup.url /tmp/backup.git\n` };
    assert.equal(repoProblem(['push', 'origin', 'x'], fakeGit(backup)), undefined);
    assert.notEqual(repoProblem(['push'], fakeGit(backup)), undefined);
    // Windows 不看執行權限；Linux、macOS 看。
    const noExec = () => ({ isFile: () => true, size: 10, mode: 0o644 });
    assert.equal(repoProblem(['commit'], fakeGit(base), { stat: noExec, windows: true }), undefined);
    assert.notEqual(repoProblem(['commit'], fakeGit(base), { stat: noExec, windows: false }), undefined);
    assert.notEqual(repoProblem(['commit'], fakeGit(base), { stat: () => ({ isFile: () => true, size: 0, mode: 0o755 }), windows: true }), undefined);
  });
  const bad = {
    '不是 git 的資料夾': [['commit'], { ...base, 'rev-parse --show-toplevel': undefined }],
    'core.hooksPath 沒設': [['commit'], { ...base, [`config --get ${key}`]: undefined }],
    'core.hooksPath 是別的': [['commit'], { ...base, [`config --get ${key}`]: 'other\n' }],
    '少了 hook 檔': [['commit'], { ...base, 'rev-parse --show-toplevel': `${tmpdir()}\n` }],
    '遠端不是 GitHub': [['push'], { ...base, 'config --get-regexp ^remote\\.': 'remote.origin.url https://example.com/x.git\n' }],
    'pushurl 不是 GitHub': [['push'], { ...base, 'config --get-regexp ^remote\\.': 'remote.origin.url https://github.com/a/b.git\nremote.origin.pushurl /tmp/x\n' }],
    '遠端是鏡像': [['push'], { ...base, 'config --get-regexp ^remote\\.': 'remote.origin.url https://github.com/a/b.git\nremote.origin.mirror true\n' }],
    '遠端的 push 強制更新': [['push'], { ...base, 'config --get-regexp ^remote\\.': 'remote.origin.url https://github.com/a/b.git\nremote.origin.push +refs/heads/*:refs/heads/*\n' }],
    '遠端設了 receivepack': [['push'], { ...base, 'config --get-regexp ^remote\\.': 'remote.origin.url https://github.com/a/b.git\nremote.origin.receivepack x\n' }],
    '網址被 insteadOf 換掉': [['push'], { ...base, 'config --get-regexp ^url\\.': 'url.https://example.com/.insteadof https://github.com/\n' }],
    '直接寫網址': [['push', 'https://github.com/a/other.git', 'x'], base],
    '檢查用的檔有沒提交的修改': [['commit'], { ...base, [status]: ' M tools/check.mjs\n' }],
    '只寫鍵的 mirror（git 當成 true）': [['push'], { ...base, [remotes]: 'remote.origin.url https://github.com/a/b.git\nremote.origin.mirror\n' }],
    '遠端設了 vcs': [['push', 'origin'], { ...base, [remotes]: 'remote.origin.url https://github.com/a/b.git\nremote.origin.vcs x\n' }],
    '自訂的登入程式': [['push'], { ...base, 'config --get-regexp ^credential\\.': 'credential.helper !f() { cat x; }; f\n' }],
    '登入程式的選項接了別的指令': [['push'], { ...base, 'config --get-regexp ^credential\\.': 'credential.helper store --file=x;id\n' }],
    '登入程式的選項有 $( )': [['push'], { ...base, 'config --get-regexp ^credential\\.': 'credential.helper cache --socket=$(id)\n' }],
    '網址專用的自訂登入程式': [['pull'], { ...base, 'config --get-regexp ^credential\\.': 'credential.https://github.com.helper /tmp/x\n' }],
    '設了 core.askPass': [['push'], { ...base, [`config --get core.${'ask'}Pass`]: '/tmp/x\n' }],
    '直接寫路徑': [['pull', '/tmp/other'], base],
  };
  for (const [name, [args, answers]] of Object.entries(bad)) test(`擋：${name}`, () => assert.notEqual(repoProblem(args, fakeGit(answers)), undefined));
  test('Gemini 的覆寫拿掉之後，git hook 真的會跑（core.hooksPath 是 .githooks）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gemini-git-'));
    temps.push(dir);
    // 家目錄換成暫存的：包裝程式拿掉 GIT_ 變數之後也讀不到使用者自己的 git 設定。
    const home = mkdtempSync(join(tmpdir(), 'gemini-git-home-'));
    temps.push(home);
    const plain = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') };
    for (const name of Object.keys(plain)) if (/^GIT_/i.test(name)) delete plain[name];
    // 準備用的 git 也不讀系統的設定（init.templateDir 這類會讓結果不同）。Windows 的 os.devNull（\\.\nul）git 打不開，用空檔。
    const empty = join(home, 'empty-gitconfig');
    writeFileSync(empty, '');
    const isolated = { ...plain, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', ISTOCK_GIT_NOSYSTEM: '1' };
    const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: isolated });
    git('init', '-q');
    git('config', 'user.email', 'test@users.noreply.github.com');
    git('config', 'user.name', 'test');
    mkdirSync(join(dir, '.githooks'));
    writeFileSync(join(dir, '.githooks', 'pre-commit'), '#!/bin/sh\necho hook-ran >&2\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(dir, '.githooks', 'commit-msg'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git('config', key, '.githooks');
    // 和 Gemini 的指令工具一樣設成空的
    const gemini = { ...isolated, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: key, GIT_CONFIG_VALUE_0: '' };
    const wrapper = join(REPO, 'tools', 'gemini-git.mjs');
    const direct = spawnSync('git', ['commit', '--allow-empty', '-m', 'x'], { cwd: dir, encoding: 'utf8', env: gemini });
    assert.equal(direct.status, 0, `直接跑 git commit 時 hook 不跑（Gemini 的行為）：${direct.stderr}`);
    const wrapped = spawnSync(process.execPath, [wrapper, 'commit', '--allow-empty', '-m', 'y'], { cwd: dir, encoding: 'utf8', env: gemini });
    assert.notEqual(wrapped.status, 0);
    assert.match(wrapped.stderr, /hook-ran/);
  });
});
