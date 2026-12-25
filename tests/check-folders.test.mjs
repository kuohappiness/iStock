// tools/check.mjs 第 8 項的測試：最上層的資料夾都要寫進 docs/workflow.md〈資料夾總表〉。
// 在暫存資料夾建一個小 repo，用真的 check.mjs 跑，看整個 repo 與看暫存區兩種都測。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = ['check.mjs', 'ci-scope.mjs', 'leak-scan.mjs', 'commit-progress.mjs', 'cloud-guard/paths.mjs', 'toolchain.mjs'];
const HEAD = '# 工作流程\n\n## 資料夾總表\n\n| 資料夾 | 用途 |\n|---|---|\n';
const ROWS = '| [`docs/`](../docs/) | 文件 |\n| [`tools/`](../tools/) | 工具 |\n';
const skip = process.platform === 'win32';

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'istock-folders-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // 私人字詞清單用工作樹裡的空檔，就是使用者電腦上的情況。
  const env = { ...process.env, CLAUDE_CODE_REMOTE: '', GITHUB_ACTIONS: 'true' };
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  for (const name of CHECK) {
    mkdirSync(dirname(join(root, 'tools', name)), { recursive: true });
    cpSync(join(REPO, 'tools', name), join(root, 'tools', name));
  }
  put('.local/private-words.txt', '# 測試用的空清單\n');
  const check = (...args) => spawnSync(process.execPath, ['tools/check.mjs', ...args], { cwd: root, env, encoding: 'utf8' });
  const passes = (why) => { for (const args of [[], ['--staged']]) { const r = check(...args); assert.equal(r.status, 0, `${why}：${r.stderr}`); } };
  const blocks = (pattern, why) => { for (const args of [[], ['--staged']]) { const r = check(...args); assert.equal(r.status, 1, why); assert.match(r.stderr, pattern, why); } };
  return { put, git, check, passes, blocks };
}

test('都寫進表就通過；多一個沒寫的最上層資料夾就擋，補一列之後放行', { skip }, (t) => {
  const { put, git, passes, blocks } = repo(t);
  put('docs/workflow.md', HEAD + ROWS);
  put('docs/deep/a.md', '# 甲\n');
  put('README.md', '# 最上層的檔不是資料夾\n');
  git('add', '--', 'docs', 'tools', 'README.md');
  passes('docs、tools 都在表裡，下一層的資料夾不查');

  put('scripts/a.txt', 'a\n');
  put('.config/b.txt', 'b\n');
  git('add', '--', 'scripts', '.config');
  blocks(/^scripts\/ {2}最上層的資料夾沒有寫進 docs\/workflow\.md〈資料夾總表〉/m, 'scripts 沒寫');
  blocks(/^\.config\/ {2}最上層的資料夾/m, '點開頭的也要寫');

  put('docs/workflow.md', `${HEAD}${ROWS}| [\`scripts/\`](../scripts/) | 腳本 |\n| \`.config/\` | 設定 |\n`);
  git('add', '--', 'docs');
  passes('補了兩列');
});

test('只有第一格算：寫在用途裡、只寫子資料夾、寫在別的節都不算', { skip }, (t) => {
  const { put, git, blocks } = repo(t);
  put('scripts/a.txt', 'a\n');
  const missing = /^scripts\/ {2}最上層的資料夾/m;
  for (const [why, text] of [
    ['寫在用途那一格', `${HEAD}${ROWS.replace('文件 |', '文件，不含 `scripts/` |')}`],
    ['寫在表外的句子', `${HEAD}${ROWS}\n\`scripts/\` 放腳本。\n`],
    ['只寫子資料夾', `${HEAD}${ROWS}| \`scripts/sub/\` | 腳本 |\n`],
    ['寫在下一節的表', `${HEAD}${ROWS}\n## 別的\n\n| \`scripts/\` | 腳本 |\n`],
    ['寫在前一節的表', `| \`scripts/\` | 腳本 |\n\n${HEAD}${ROWS}`],
  ]) {
    put('docs/workflow.md', text);
    git('add', '--', 'docs', 'tools', 'scripts');
    blocks(missing, why);
  }
});

test('--staged 看暫存區的表，不看工作樹裡還沒 add 的', { skip }, (t) => {
  const { put, git, check } = repo(t);
  put('docs/workflow.md', HEAD + ROWS);
  put('scripts/a.txt', 'a\n');
  git('add', '--', 'docs', 'tools', 'scripts');
  put('docs/workflow.md', `${HEAD}${ROWS}| \`scripts/\` | 腳本 |\n`);
  assert.equal(check('--staged').status, 1);
  assert.equal(check().status, 0);
});

test('那一節的標題不見了就擋；表裡寫的資料夾不在，由連結的檢查擋', { skip }, (t) => {
  const { put, git, blocks } = repo(t);
  put('docs/workflow.md', (HEAD + ROWS).replace('資料夾總表', '資料夾'));
  git('add', '--', 'docs', 'tools');
  blocks(/找不到「## 資料夾總表」這一節/, '標題改名');
  put('docs/workflow.md', `${HEAD}${ROWS}| [\`gone/\`](../gone/) | 不在了 |\n`);
  git('add', '--', 'docs');
  blocks(/連結 \.\.\/gone\/ 找不到檔案/, '資料夾不在了');
});
