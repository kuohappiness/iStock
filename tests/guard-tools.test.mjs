// .claude/hooks/guard-tools.mjs（規則在 tool-rules.mjs）的測試：GitHub 工具直接寫檔、改 .git 裡的檔要擋，其餘放行（docs/decisions/D-002.md）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProblems } from '../.claude/hooks/tool-rules.mjs';

const HOOK = fileURLToPath(new URL('../.claude/hooks/guard-tools.mjs', import.meta.url));
const call = (tool_name, tool_input = {}) => findProblems({ tool_name, tool_input });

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
  ];
  for (const [name, input] of allowed) test(name, () => assert.deepEqual(call(name, input), []));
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
