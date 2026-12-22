// .claude/hooks 進入點的測試：從符號連結、含空白與中文的路徑執行一樣會檢查；規則模組載入失敗或出錯時擋下，不放行（D-002）。
// 執行：node --test tests/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOKS_DIR = fileURLToPath(new URL('../.claude/hooks', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'hook-entry-'));
after(() => rmSync(root, { recursive: true, force: true }));

const BASH_BLOCKED = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: tmpdir() });
const BASH_ALLOWED = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: tmpdir() });
const TOOL_BLOCKED = JSON.stringify({ tool_name: 'mcp__github__push_files', tool_input: {} });
const TOOL_ALLOWED = JSON.stringify({ tool_name: 'mcp__github__get_me', tool_input: {} });
const ENTRIES = [['block-dangerous-git.mjs', BASH_BLOCKED, BASH_ALLOWED], ['guard-tools.mjs', TOOL_BLOCKED, TOOL_ALLOWED]];

const run = (file, input) => spawnSync(process.execPath, [file], { input, encoding: 'utf8', cwd: tmpdir() });
const TOOLS = ['leak-scan.mjs', 'commit-progress.mjs', 'cloud-guard/paths.mjs'].map((name) => [name, fileURLToPath(new URL(`../tools/${name}`, import.meta.url))]);
/** 把 .claude/hooks 整個抄到 root 底下的新資料夾（連同規則用到的 tools/leak-scan.mjs 與它載入的檔），回傳抄過去的 hooks 資料夾。 */
const copyHooks = (name) => {
  const dir = join(root, name, '.claude', 'hooks');
  mkdirSync(dir, { recursive: true });
  cpSync(HOOKS_DIR, dir, { recursive: true });
  mkdirSync(join(root, name, 'tools'), { recursive: true });
  for (const [tool, path] of TOOLS) cpSync(path, join(root, name, 'tools', tool));
  return dir;
};

describe('hook 進入點：路徑', () => {
  const linked = join(root, 'linked');
  mkdirSync(linked);
  const linkedDir = join(root, 'linked-dir');
  symlinkSync(HOOKS_DIR, linkedDir, 'dir');
  const spaced = copyHooks('有 空白 的資料夾');

  for (const [entry, blocked, allowed] of ENTRIES) {
    test(`${entry}：從指到檔案的符號連結執行`, () => {
      const link = join(linked, entry);
      symlinkSync(join(HOOKS_DIR, entry), link);
      assert.equal(run(link, blocked).status, 2);
      assert.equal(run(link, allowed).status, 0);
    });
    test(`${entry}：從指到資料夾的符號連結執行`, () => {
      assert.equal(run(join(linkedDir, entry), blocked).status, 2);
      assert.equal(run(join(linkedDir, entry), allowed).status, 0);
    });
    test(`${entry}：路徑有空白與中文`, () => {
      const result = run(join(spaced, entry), blocked);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /已擋下/);
      assert.equal(run(join(spaced, entry), allowed).status, 0);
    });
  }
});

describe('hook 進入點：出錯就擋', () => {
  const RULES = { 'block-dangerous-git.mjs': 'command-rules.mjs', 'guard-tools.mjs': 'tool-rules.mjs' };
  for (const [entry, , allowed] of ENTRIES) {
    test(`${entry}：規則模組有語法錯誤`, () => {
      const dir = copyHooks(`syntax-${entry}`);
      writeFileSync(join(dir, RULES[entry]), 'export function hookMessage( {\n');
      const result = run(join(dir, entry), allowed);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /安全檢查本身出錯，不放行/);
    });
    test(`${entry}：規則模組不見了`, () => {
      const dir = copyHooks(`missing-${entry}`);
      rmSync(join(dir, RULES[entry]));
      assert.equal(run(join(dir, entry), allowed).status, 2);
    });
    test(`${entry}：檢查本身丟出錯誤`, () => {
      const dir = copyHooks(`throws-${entry}`);
      writeFileSync(join(dir, RULES[entry]), "export function hookMessage() { throw new Error('壞了'); }\n");
      const result = run(join(dir, entry), allowed);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /壞了/);
    });
    test(`${entry}：hook-entry.mjs 不見了`, () => {
      const dir = copyHooks(`no-entry-${entry}`);
      rmSync(join(dir, 'hook-entry.mjs'));
      const result = run(join(dir, entry), allowed);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /載入失敗，不放行/);
    });
  }
});
