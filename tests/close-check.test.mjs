// tools/close-check.mjs 的測試：規格的一段改成已合併或已結案時，結果檔要有填好的〈對照〉表。
// 起因：骨架回顧的建議 1（第 8 段標成做完，〈先做〉第 1 項沒做、結果也沒寫）。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BEFORE, check, closingProblems, draft, units } from '../tools/close-check.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools/close-check.mjs');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const SPEC = [
  '# 分段的規格', '', '狀態：實作中｜下一步：第 2 段｜等誰：AI', '',
  '## 分段', '',
  '### 第 1 段：外殼', '', '狀態：已合併｜PR #1', '',
  '- 做一個外殼', '- 有測試', '',
  '| 關卡 | 怎麼驗 |', '|---|---|', '| 外殼打得開 | 測試 |', '',
  '#### 1a 細節', '', '1. 小事', '',
  '### 第 2 段：K 線', '', '狀態：實作中', '',
  '```', '### 第 3 段：程式碼裡的', '狀態：已合併', '```', '',
].join('\n');

const filled = (heading, result = '做了，測試 a') => `## 結果\n\n### 對照：${heading}\n\n| 規格寫的 | 結果 |\n|---|---|\n| 做一個外殼 | ${result} |\n`;

test('單位：有狀態行的段；一段都沒有就是整份入口；程式碼區塊裡的不算', () => {
  assert.deepEqual(units('docs/tasks/s.md', SPEC).map((u) => [u.key, u.status]), [
    ['docs/tasks/s.md#第-1-段外殼', '已合併'],
    ['docs/tasks/s.md#第-2-段k-線', '實作中'],
  ]);
  assert.deepEqual(units('docs/tasks/e.md', '# 整份\n\n狀態：已結案｜完成：不做了｜等誰：—\n'), [
    { key: 'docs/tasks/e.md', heading: '整份', status: '已結案' },
  ]);
});

test('對照表：沒有標題、沒有列、結果是空的或「待填」都算問題；填好的沒有問題', () => {
  assert.deepEqual(closingProblems(filled('第 1 段：外殼'), '第 1 段：外殼'), []);
  assert.deepEqual(closingProblems(filled('第 1 段：外殼', '沒做，原因：改到第 2 段'), '第 1 段：外殼'), []);
  assert.deepEqual(closingProblems(undefined, 'x'), ['結果檔不存在']);
  assert.match(closingProblems(filled('別的段'), '第 1 段：外殼')[0], /沒有「對照：第 1 段：外殼」這個標題/);
  assert.match(closingProblems('### 對照：A\n\n只有字。\n', 'A')[0], /底下沒有表/);
  assert.match(closingProblems(filled('A', '待填'), 'A')[0], /「做一個外殼」那一列沒寫結果/);
  assert.match(closingProblems(filled('A', ''), 'A')[0], /沒寫結果/);
  assert.deepEqual(closingProblems('### 對照：A\n\n| 規格寫的 | 結果 |\n|---|---|\n| `a \\| b` | 做了 |\n', 'A'), []);
  // 下一個標題之後的表不算這一段的
  assert.match(closingProblems('### 對照：A\n\n### 對照：B\n\n| x | y |\n|---|---|\n| a | 做了 |\n', 'A')[0], /底下沒有表/);
});

test('CI：已合併、已結案、不在 BEFORE 的才要；還在做的、BEFORE 裡的不要', () => {
  const files = {
    'docs/tasks/s.md': SPEC,
    'docs/tasks/closed.md': '# 收掉的\n\n狀態：已結案 → 別的規格｜完成：不做了｜等誰：—\n',
    'docs/tasks/results/closed.md': filled('收掉的'),
  };
  const read = (path) => files[path];
  const problems = check(['docs/tasks/s.md', 'docs/tasks/closed.md'], read);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^docs\/tasks\/s\.md#第-1-段外殼（已合併）：結果檔不存在。草稿：node tools\/close-check\.mjs docs\/tasks\/s\.md#第-1-段外殼$/);
  files['docs/tasks/results/s.md'] = filled('第 1 段：外殼');
  assert.deepEqual(check(['docs/tasks/s.md', 'docs/tasks/closed.md'], read), []);
  files['docs/tasks/results/closed.md'] = '# 沒有對照\n';
  assert.equal(check(['docs/tasks/closed.md'], read).length, 1);
  assert.ok(BEFORE.has('docs/tasks/skeleton.md#第-8-段接真的來源永豐的轉接器在基準機上量'));
});

test('草稿：那一段的清單與表格列（不含表頭）各一列，子標題底下的也算，結果欄是「待填」', () => {
  const out = draft(SPEC, 'docs/tasks/s.md', '第-1-段外殼');
  assert.match(out, /^### 對照：第 1 段：外殼\n/);
  const rows = out.split('\n').filter((line) => line.startsWith('| ') && line.endsWith(' | 待填 |'));
  assert.deepEqual(rows, ['| 做一個外殼 | 待填 |', '| 有測試 | 待填 |', '| 外殼打得開 | 待填 |', '| 小事 | 待填 |']);
  assert.doesNotMatch(out, /K 線/);
  assert.equal(draft(SPEC, 'docs/tasks/s.md', '第-9-段'), null);
  assert.match(draft('# 整份\n\n狀態：實作中｜下一步：x｜等誰：AI\n\n- 一件事\n', 'docs/tasks/e.md', ''), /### 對照：整份[\s\S]*\| 一件事 \| 待填 \|/);
});

test('這個 repo 的規格通過 --check', () => {
  const specs = readdirSync(join(REPO, 'docs/tasks')).filter((name) => name.endsWith('.md') && name !== 'README.md').map((name) => `docs/tasks/${name}`);
  const read = (path) => { try { return readFileSync(join(REPO, path), 'utf8'); } catch { return undefined; } };
  assert.deepEqual(check(specs, read), []);
});

test('對照表：只有表頭、格子裡的 \\| 不拆、「待填」換個寫法或放在中間那欄、清單裡縮排的標題', () => {
  assert.match(closingProblems('### 對照：A\n\n| 規格寫的 | 結果 |\n|---|---|\n', 'A')[0], /底下沒有表，或表裡沒有列/);
  assert.match(closingProblems('### 對照：A\n\n| 規格寫的 | 結果 |\n|---|---|\n| 只有一格 \\| 還是一格 |\n', 'A')[0], /沒寫結果/);
  assert.match(closingProblems(filled('A', '**待填**'), 'A')[0], /沒寫結果/);
  assert.match(closingProblems(filled('A', '。'), 'A')[0], /沒寫結果/);
  assert.match(closingProblems('### 對照：A\n\n| 規格寫的 | 狀態 | 結果 |\n|---|---|---|\n| x | 待填 | 做了 |\n', 'A')[0], /沒寫結果/);
  assert.deepEqual(closingProblems('10. 第十項\n\n    #### 對照：A\n\n    | 規格寫的 | 結果 |\n    |---|---|\n    | x | 做了 |\n', 'A'), []);
});

test('CI：段的狀態不認得也報出來（不是靜靜略過）', () => {
  const files = { 'docs/tasks/s.md': '# 規格\n\n### 第 1 段：外殼\n\n狀態：已合併 PR #5\n' };
  const problems = check(['docs/tasks/s.md'], (path) => files[path]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /狀態「已合併 PR #5」不認得/);
});

test('直接執行：--check 的結束代碼；沒有規格算失敗；草稿與用法', () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-close-check-'));
  temps.push(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(run('--check').status, 1);
  mkdirSync(join(dir, 'docs/tasks/results'), { recursive: true });
  writeFileSync(join(dir, 'docs/tasks/README.md'), '# 說明\n\n狀態：已合併 隨便寫\n');
  writeFileSync(join(dir, 'docs/tasks/s.md'), SPEC);
  let out = run('--check');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /第-1-段外殼（已合併）：結果檔不存在/);
  writeFileSync(join(dir, 'docs/tasks/results/s.md'), filled('第 1 段：外殼'));
  out = run('--check');
  assert.equal(out.status, 0, out.stderr);
  out = run('docs/tasks/s.md#第-1-段外殼');
  assert.equal(out.status, 0);
  assert.match(out.stdout, /^### 對照：第 1 段：外殼/);
  assert.equal(run('docs/tasks/s.md#沒有這段').status, 1);
  assert.equal(run().status, 2);
});
