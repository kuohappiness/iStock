// .claude/hooks/guard-tools.mjs（規則在 tool-rules.mjs）的測試：GitHub 工具直接寫檔、改 .git 裡的檔要擋，其餘放行（docs/decisions/D-002.md）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProblems } from '../.claude/hooks/tool-rules.mjs';
import { hashWordList, loadWords } from '../tools/leak-scan.mjs';

const HOOK = fileURLToPath(new URL('../.claude/hooks/guard-tools.mjs', import.meta.url));
const j = (...parts) => parts.join('');
/** 雲端的私人字詞清單（環境變數的格式），用假的字。 */
const cloudWords = (words) => () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: hashWordList(words) } });
const WORDS = cloudWords([j('王小', '明')]);
const call = (tool_name, tool_input = {}, words = WORDS) => findProblems({ tool_name, tool_input }, { words });

describe('guard-tools：擋下', () => {
  const blocked = [
    ['mcp__github__create_or_update_file', { owner: 'o', repo: 'r', path: 'a.md', content: 'x' }],
    ['mcp__github__push_files', { files: [] }],
    ['mcp__github__delete_file', { path: 'a.md' }],
    ['mcp__GitHub__push_files', {}],
    ['mcp__plugin_github_github__create_or_update_file', {}],
    ['mcp__claude_ai_GitHub__create_gist', {}],
    ['mcp__github__upload_release_asset', {}],
    ['Edit', { file_path: '/work/repo/.git/config' }],
    ['Write', { file_path: '.git/hooks/pre-commit' }],
    ['MultiEdit', { file_path: 'C:\\work\\repo\\.git\\config' }],
    ['NotebookEdit', { notebook_path: '/work/repo/.git/x.ipynb' }],
    ['Write', { file_path: '/work/repo/sub/.git' }],
    ['Edit', { file_path: 'C:\\work\\repo\\.GIT\\config' }],
    ['Write', { file_path: '/work/repo/.Git/hooks/pre-commit' }],
    ['Write', { file_path: '/work/repo/.local/private-words.txt', content: '' }],
    ['Edit', { file_path: 'C:\\work\\repo\\.local\\Private-Words.TXT' }],
    ['Write', { file_path: '/work/gemini/.local/private-words.hashes', content: '' }],
    ['Write', { file_path: '/home/someone/.istock-private/private-words.key', content: '' }],
    ['Edit', { file_path: 'C:\\x\\.istock-private\\other' }],
    ['mcp__github__create_pull_request', { title: 't', body: j('問題回報給 someone', '@', 'gmail.com') }],
    ['mcp__github__add_issue_comment', { body: j('謝謝王', '小明') }],
    ['mcp__github__create_branch', { branch: j('fix/', '王小', '明') }],
    ['mcp__github__issue_write', { method: 'create', title: j('連不上 ', '192.168', '.1.5') }],
    ['mcp__github__pull_request_review_write', { comments: [{ body: j('路徑 C:', '\\Users\\', 'alice\\x') }] }],
    ['mcp__github__update_pull_request', { body: j('連不上 ', '192.168', '.1.5 leak-ok: PR 文字不接受') }],
    // 物件的欄位名稱一樣會送上 GitHub。
    ['mcp__github__issue_write', { method: 'update', fields: { [j('王小', '明')]: 'x' } }],
    ['mcp__github__create_pull_request', { title: 't', extra: [{ [j('someone', '@', 'gmail.com')]: 1 }] }],
  ];
  for (const [name, input] of blocked) test(name, () => assert.notDeepEqual(call(name, input), []));
});

describe('guard-tools：放行', () => {
  const allowed = [
    ['mcp__github__get_file_contents', { path: 'a.md' }],
    ['mcp__github__list_commits', {}],
    ['mcp__github__get_commit', {}],
    ['mcp__github__create_pull_request', { title: 't', body: 'b' }],
    ['mcp__github__create_branch', { branch: 'feature' }],
    ['mcp__github__pull_request_read', {}],
    ['mcp__hearthbot__post_message', { text: 'push_files' }],
    ['Edit', { file_path: '/work/repo/.github/workflows/check.yml' }],
    ['Write', { file_path: '/work/repo/.gitignore' }],
    ['Edit', { file_path: '/work/repo/.githooks/pre-commit' }],
    ['Read', { file_path: '/work/repo/.git/config' }],
    ['Write', { file_path: '/work/repo/docs/private-words.md' }],
    ['mcp__github__create_pull_request', { title: 'B2：偵測器', body: j('Co-Authored-By: Claude <noreply', '@', 'anthropic.com>\nhttps://claude.ai/code/session_x') }],
    ['mcp__github__add_issue_comment', { body: j('寫給王', '大明') }],
    ['mcp__github__search_issues', { query: j('王小', '明') }],
  ];
  for (const [name, input] of allowed) test(name, () => assert.deepEqual(call(name, input), []));
});

describe('guard-tools：私人字詞清單', () => {
  test('擋下的訊息不印出那個字', () => {
    const problems = call('mcp__github__add_issue_comment', { body: j('謝謝王', '小明') });
    assert.equal(problems.length, 1);
    assert.equal(problems[0].includes(j('王小', '明')), false);
  });
  test('缺清單：擋下（D-002 第 6 點）', () => {
    const missing = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true' } });
    const problems = call('mcp__github__create_pull_request', { title: 't' }, missing);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /找不到私人字詞清單，先不放行/);
  });
  test('清單格式不對：擋下', () => {
    const broken = () => loadWords({ root: '/nonexistent', env: { CLAUDE_CODE_REMOTE: 'true', LEAK_SCAN_WORDS: 'abc' } });
    assert.notDeepEqual(call('mcp__github__create_pull_request', { title: 't' }, broken), []);
  });
  test('只讀的工具不找清單', () => {
    for (const tool of ['get_me', 'list_commits', 'search_code', 'issue_read', 'pull_request_read', 'actions_get', 'actions_list']) {
      assert.deepEqual(call(`mcp__github__${tool}`, {}, () => { throw new Error('不該找清單'); }), [], tool);
    }
  });
});

describe('guard-tools：當成 hook 執行', () => {
  const runHook = (stdin) => spawnSync(process.execPath, [HOOK], { input: stdin, encoding: 'utf8' });
  test('擋下時 exit 2，放行時 exit 0', () => {
    assert.equal(runHook(JSON.stringify({ tool_name: 'mcp__github__push_files', tool_input: {} })).status, 2);
    assert.equal(runHook(JSON.stringify({ tool_name: 'mcp__github__get_me', tool_input: {} })).status, 0);
  });
  test('讀不懂的輸入：exit 2', () => {
    assert.equal(runHook('{').status, 2);
    assert.equal(runHook(JSON.stringify({ tool_input: {} })).status, 2);
  });
});

describe('Claude 的設定：不准讀私人字詞清單、雜湊檔與金鑰', () => {
  test('.claude/settings.json 的 Read 禁令', async () => {
    const { readFileSync } = await import('node:fs');
    const settings = JSON.parse(readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'));
    for (const rule of ['Read(**/.local/private-words.*)', 'Read(~/.istock-private/**)', 'Read(**/.istock-private/**)']) {
      assert.ok(settings.permissions.deny.includes(rule), rule);
    }
  });
});
