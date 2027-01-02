// tools/doc-tree.mjs 的測試：子文件和主文件少了任何一邊的連結就報錯（docs/workflow.md〈連結〉）。
// 起因：交易分析匯出的規格合併之後，帳務與交易分析的主文件都沒有連到它（2027-01-02）。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, main, tree } from '../tools/doc-tree.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const BASE = {
  'AGENTS.md': '# 規則\n',
  '.claude/skills/x/SKILL.md': '# skill\n',
  'docs/workflow.md': '# 流程\n\n[決定](decisions/README.md)、[參考](references/README.md)、[品質](agents/quality.md)、[backlog](backlog.md)\n',
  'docs/backlog.md': '# Backlog\n\n見 [流程](workflow.md)\n  → [帳務](tasks/books.md)（2027-01-01）\n',
  'docs/agents/quality.md': '# 品質\n\n見 [流程](../workflow.md)\n',
  'docs/decisions/README.md': '# 決定\n\n見 [流程](../workflow.md)\n\n| [D-001](D-001.md) |\n',
  'docs/decisions/D-001.md': '# D-001\n',
  'docs/references/README.md': '# 參考\n\n見 [流程](../workflow.md)\n\n| [src/](src/README.md) |\n',
  'docs/references/src/README.md': '# 來源\n\n- 目錄：[參考](../README.md)\n\n[評估](evaluation.md)\n',
  'docs/references/src/evaluation.md': '# 評估\n\n見 [README](README.md)\n',
  'docs/plans/product-vision.md': '# 藍圖\n\n- 帳務（[規格](../tasks/books.md#1-設計)）\n',
  'docs/tasks/books.md': '# 帳務\n\n狀態：實作中\n\n來自：[藍圖](../plans/product-vision.md)、[backlog](../backlog.md)\n\n→ [分析](stats.md)（2027-01-01）\n\n[結果](results/books.md)、[格式](../../packages/books/FORMAT.md)\n',
  'docs/tasks/stats.md': '# 分析\n\n狀態：實作中\n\n來自：使用者提出、[帳務〈設計〉](books.md#1-設計)\n',
  'docs/tasks/results/books.md': '# 結果\n\n規格在 [books.md](../books.md)\n',
  'packages/books/FORMAT.md': '# 格式\n\n來自：[帳務](../../docs/tasks/books.md)\n',
};
const run = (changes = {}) => {
  const files = new Map(Object.entries({ ...BASE, ...changes }).filter(([, text]) => text !== null));
  return check(files);
};
/** 改了之後只報一個問題，內容符合。 */
const only = (changes, pattern) => {
  const { problems } = run(changes);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], pattern);
};

test('兩邊都連好：沒有問題；skill 與 AGENTS.md 不查', () => {
  const { problems, parents } = run();
  assert.deepEqual(problems, []);
  assert.equal(parents.get('docs/tasks/stats.md'), 'docs/tasks/books.md');
  assert.equal(parents.get('docs/references/src/evaluation.md'), 'docs/references/src/README.md');
  assert.equal(parents.get('docs/tasks/results/books.md'), 'docs/tasks/books.md');
  assert.equal(parents.has('AGENTS.md'), false);
  assert.equal(parents.has('.claude/skills/x/SKILL.md'), false);
  assert.match(tree(parents), /^ {2}docs\/tasks\/books\.md\n(?: {4}.+\n)* {4}docs\/tasks\/stats\.md$/m);
  assert.match(tree(parents), /docs\/decisions\/README\.md（1 條決定）/);
});

test('主文件沒有連到子文件：報錯（2027-01-02 漏掉的那種）', () => {
  only({ 'docs/tasks/books.md': BASE['docs/tasks/books.md'].replace('→ [分析](stats.md)（2027-01-01）', '') }, /^docs\/tasks\/stats\.md：主文件 docs\/tasks\/books\.md 沒有連到它/);
  only({ 'docs/decisions/D-002.md': '# D-002\n' }, /^docs\/decisions\/D-002\.md：主文件 docs\/decisions\/README\.md 沒有連到它/);
  only({ 'docs/agents/tools.md': '# 工具\n\n[流程](../workflow.md)\n' }, /^docs\/agents\/tools\.md：主文件 docs\/workflow\.md 沒有連到它/);
  // 程式碼裡的連結不算。
  only({ 'docs/tasks/books.md': BASE['docs/tasks/books.md'].replace('→ [分析](stats.md)（2027-01-01）', '```\n[分析](stats.md)\n```\n`[分析](stats.md)`') }, /stats\.md：主文件 .* 沒有連到它/);
});

test('連結的寫法：標題認得；HTML 註解、圖片、縮排的程式碼區塊不算', () => {
  const books = (link) => ({ 'docs/tasks/books.md': BASE['docs/tasks/books.md'].replace('→ [分析](stats.md)（2027-01-01）', link) });
  for (const link of ['[分析](stats.md "說明")', '[`分析`](stats.md)', '[分析 [一]](<stats.md>)']) assert.deepEqual(run(books(link)).problems, [], link);
  for (const link of ['<!-- [分析](stats.md) -->', '<!--\n[分析](stats.md)\n-->', '![分析](stats.md)', '- 例子\n\n    ```\n    [分析](stats.md)\n    ```']) only(books(link), /stats\.md：主文件 .* 沒有連到它/);
});

test('子文件沒有寫主文件、或沒有連回去：報錯', () => {
  only({ 'docs/tasks/stats.md': '# 分析\n\n狀態：實作中\n\n來自：使用者提出\n' }, /^docs\/tasks\/stats\.md：開頭少了「來自：/);
  only({ 'packages/books/FORMAT.md': '# 格式\n\n[帳務](../../docs/tasks/books.md)\n' }, /^packages\/books\/FORMAT\.md：開頭少了「來自：/);
  only({ 'docs/tasks/stats.md': `# 分析\n${'\n字\n'.repeat(20)}\n來自：[帳務](books.md)\n` }, /開頭少了「來自：/);
  only({ 'docs/tasks/results/books.md': '# 結果\n' }, /沒有連回它的主文件 docs\/tasks\/books\.md/);
  only({ 'docs/agents/quality.md': '# 品質\n' }, /沒有連回它的主文件 docs\/workflow\.md/);
  only({ 'modules/m/README.md': '# 模組\n' }, /^modules\/m\/README\.md：開頭少了「來自：/);
  only({ 'docs/references/src/README.md': '# 來源\n\n[評估](evaluation.md)\n' }, /沒有連回它的主文件 docs\/references\/README\.md/);
});

test('「來自」的第一個連結不能是 backlog、決定這類紀錄，也不能指到不存在的檔或自己', () => {
  const stats = (from) => ({ 'docs/tasks/stats.md': `# 分析\n\n來自：${from}、[帳務](books.md)\n` });
  only(stats('[backlog](../backlog.md)'), /第一個連結是 docs\/backlog\.md，那是紀錄/);
  for (const path of ['docs/feature-map.md', 'docs/roadmap.md']) {
    only({ [path]: '# 表\n\n[流程](workflow.md)\n', 'docs/workflow.md': `${BASE['docs/workflow.md']}[表](${path.slice(5)})\n`, ...stats(`[表](../${path.slice(5)})`) }, /那是紀錄/);
  }
  only(stats('[結果](results/books.md)'), /那是紀錄/);
  only(stats('[D-001](../decisions/D-001.md)'), /那是紀錄/);
  only(stats('[評估](../references/src/evaluation.md)'), /那是紀錄/);
  only(stats('[沒有](gone.md)'), /主文件 docs\/tasks\/gone\.md 不存在/);
  only(stats('[自己](stats.md)'), /主文件寫成自己/);
  // 網址與同一份的錨點不算連結到文件。
  assert.deepEqual(run(stats('[網站](https://example.com/a.md)、[本節](#一)')).problems, []);
});

test('繞成一圈、走不到最上面：報錯', () => {
  const { problems } = run({
    'docs/tasks/a.md': '# 甲\n\n來自：[乙](b.md)\n',
    'docs/tasks/b.md': '# 乙\n\n來自：[甲](a.md)\n',
  });
  assert.equal(problems.length, 2);
  for (const problem of problems) assert.match(problem, /一路往上繞成一圈/);
});

test('最上面的主文件不見了：報錯', () => {
  assert.ok(run({ 'docs/workflow.md': null }).problems.some((problem) => problem.startsWith('找不到最上面的主文件 docs/workflow.md')));
});

test('這個 repo 自己通過；直接執行時 exit code 對', () => {
  const ok = spawnSync(process.execPath, [join(REPO, 'tools', 'doc-tree.mjs'), '--check'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const root = mkdtempSync(join(tmpdir(), 'doc-tree-'));
  temps.push(root);
  for (const [path, text] of Object.entries({ ...BASE, 'docs/tasks/lost.md': '# 漏掉的\n' })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  spawnSync('git', ['init', '-q'], { cwd: root });
  spawnSync('git', ['add', '--', '.'], { cwd: root });
  // 直接執行：CI 看的就是這個 exit code。
  const direct = () => spawnSync(process.execPath, [join(REPO, 'tools', 'doc-tree.mjs'), '--check'], { cwd: root, encoding: 'utf8' });
  const bad = direct();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /1 個：\ndocs\/tasks\/lost\.md/);
  assert.equal(main(root, ['--wat']), 1);
  // 還沒 git add 的新檔也查。
  spawnSync('git', ['rm', '-q', '--cached', '--', 'docs/tasks/lost.md'], { cwd: root });
  assert.equal(direct().status, 1);
  rmSync(join(root, 'docs/tasks/lost.md'));
  assert.equal(direct().status, 0);
});
