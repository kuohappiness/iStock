// tools/feature-map-sync.mjs 的測試：功能地圖每列的狀態和管它的規格（入口的狀態行或入口裡一節的狀態行）對不上時報錯。
// 起因：骨架第 5 段合併時功能地圖沒改，總覽的五項一直標著進行中（docs/backlog.md〈已轉出〉）。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, main, sections, segmentProgress, slug } from '../tools/feature-map-sync.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const SPECS = {
  'docs/tasks/skel.md': [
    '# 骨架', '', '狀態：實作中｜下一步：第 2 段｜等誰：AI', '',
    '### 第 1 段：外殼', '', '狀態：已合併｜PR #1', '', '要做的事。', '',
    '### 第 2 段：K 線', '', '狀態：實作中', '',
    '### 第 3 段：沒寫狀態', '', '要做的事。', '',
    '### 第 4 段：怪狀態', '', '狀態：做完了', '',
    '```', '### 第 5 段：程式碼裡的', '狀態：已合併', '```', '',
    '## 結果', '', '### 第 1 段', '', '量到的數字。', '',
  ].join('\n'),
  'docs/tasks/done.md': '# 做完的\n\n狀態：已合併｜完成：好了｜等誰：—\n',
  'docs/tasks/closed.md': '# 收掉的\n\n狀態：已結案 → 別的規格｜完成：不做了｜等誰：—\n',
  'docs/plans/later.md': '# 之後的計畫\n\n狀態：等觸發點｜下一步：時間到了｜等誰：—\n',
};
const read = (path) => SPECS[path];

/** 一份功能地圖：rows 是功能表的列（不含表頭），milestone 是里程碑那一列的狀態與入口。 */
function map(rows, milestone = '進行中 | —') {
  return [
    '# 測試專案', '', '## 里程碑', '',
    '| 編號 | 里程碑 | 完成的樣子 | 狀態 | 入口 |', '|---|---|---|---|---|', `| M1 | 骨架 | 能動 | ${milestone} |`, '',
    '## 畫面', '', '畫面的功能。', '',
    '| 功能 | 狀態 | 里程碑 | 進度 | 說明 |', '|---|---|---|---|---|', ...rows, '',
  ].join('\n');
}

test('錨點照 GitHub 的寫法：去掉標點、小寫、空白換成連字號', () => {
  assert.equal(slug('第 5 段：網頁 App 與畫面模組'), '第-5-段網頁-app-與畫面模組');
  assert.equal(slug('第 7 段：經 Tailscale 在 iPhone、iPad 上量'), '第-7-段經-tailscale-在-iphoneipad-上量');
  assert.equal(slug('3.7 核對指令（P2 寫、P3 跑；2026-12-07 刪掉）'), '37-核對指令p2-寫p3-跑2026-12-07-刪掉');
  assert.equal(slug('`shioaji` 的 snake_case'), 'shioaji-的-snake_case');
});

test('標題與它下面第一個非空行：重複的加 -1，程式碼區塊裡的不算', () => {
  const found = sections(SPECS['docs/tasks/skel.md']);
  assert.equal(found.get('第-1-段外殼'), '狀態：已合併｜PR #1');
  assert.equal(found.get('第-1-段'), '量到的數字。');
  assert.equal(found.get('第-3-段沒寫狀態'), '要做的事。');
  assert.equal(found.has('第-5-段程式碼裡的'), false);
  const dup = sections('## 結果\n\n一\n\n## 結果\n\n二\n\n## 結果\n\n### 子\n');
  assert.deepEqual([...dup], [['結果', '一'], ['結果-1', '二'], ['結果-2', ''], ['子', '']]);
});

test('那一節已合併、功能地圖還標進行中：報錯（骨架第 5 段漏改的那種）', () => {
  const problems = check(map(['| 外殼 | 進行中 | M1 | — | [第 1 段](tasks/skel.md#第-1-段外殼)（1a） |']), read);
  assert.deepEqual(problems, ['第 15 行「外殼」是「進行中」，docs/tasks/skel.md#第-1-段外殼 是「已合併」：規格已合併，這一列要改成「已完成」']);
});

test('對得上的組合都不報錯', () => {
  const problems = check(map([
    '| 外殼 | 已完成 | M1 | — | [第 1 段](tasks/skel.md#第-1-段外殼) |',
    '| K 線 | 進行中 | M1 | 1/3 | [第 2 段](tasks/skel.md#第-2-段k-線)：還在做 |',
    '| 還沒開工 | 未開始 | M1 | — | [第 2 段](tasks/skel.md#第-2-段k-線) |',
    '| 做完的 | 已完成 | — | — | [規格](tasks/done.md) |',
    '| 收掉的 | 擱置 | — | — | [規格](./tasks/closed.md) |',
    '| 收掉也做完的 | 已完成 | M1 | — | [規格](<tasks/closed.md>) |',
    '| 等時間的 | 未開始 | — | — | [計畫](plans/later.md) A1 |',
    '| 只是參考 | 已完成 | — | — | 自己做完；參考[計畫](plans/later.md) |',
    '| 沒排里程碑 | 已完成 | — | — | `tools/x.mjs` |',
    '| 未開始的 | 未開始 | M1 | — | — |',
    '| 連到決定 | 構想 | — | — | [D-001](decisions/D-001.md) |',
  ], '進行中 | [規格](tasks/skel.md)'), read);
  assert.deepEqual(problems, []);
});

test('反過來：功能地圖已完成、規格還沒結束，報錯；已結案的不能是進行中', () => {
  const problems = check(map([
    '| K 線 | 已完成 | M1 | — | [第 2 段](tasks/skel.md#第-2-段k-線) |',
    '| 計畫 | 已完成 | — | — | [計畫](plans/later.md) |',
    '| 收掉的 | 進行中 | — | — | [規格](tasks/closed.md) |',
    '| 構想 | 構想 | — | — | [規格](tasks/done.md) |',
  ]), read);
  assert.deepEqual(problems, [
    '第 15 行「K 線」是「已完成」，docs/tasks/skel.md#第-2-段k-線 是「實作中」：規格還沒結束，這一列不能是「已完成」：先把規格的狀態改成已合併',
    '第 16 行「計畫」是「已完成」，docs/plans/later.md 是「等觸發點」：規格還沒結束，這一列不能是「已完成」：先把規格的狀態改成已合併',
    '第 17 行「收掉的」是「進行中」，docs/tasks/closed.md 是「已結案 → 別的規格」：規格已結案，這一列要改成「已完成」或「擱置」',
    '第 18 行「構想」是「構想」，docs/tasks/done.md 是「已合併」：規格已合併，這一列要改成「已完成」',
  ]);
});

test('里程碑的入口也比對', () => {
  assert.deepEqual(check(map(['| 外殼 | 已完成 | M1 | — | [第 1 段](tasks/skel.md#第-1-段外殼) |'], '已完成 | [規格](tasks/skel.md)'), read), [
    '第 7 行「M1」是「已完成」，docs/tasks/skel.md 是「實作中」：規格還沒結束，這一列不能是「已完成」：先把規格的狀態改成已合併',
  ]);
  assert.deepEqual(check(map(['| 外殼 | 已完成 | M1 | — | [規格](tasks/done.md) |'], '進行中 | [規格](tasks/done.md)'), read), [
    '第 7 行「M1」是「進行中」，docs/tasks/done.md 是「已合併」：規格已合併，這一列要改成「已完成」',
  ]);
});

test('排進里程碑、進行中或已完成的功能，說明欄一定要以連到規格的連結開頭', () => {
  const problems = check(map([
    '| 沒連結 | 進行中 | M1 | — | 骨架第 1 段 |',
    '| 連結不在開頭 | 已完成 | M1 | — | 見[第 1 段](tasks/skel.md#第-1-段外殼) |',
    '| 連到決定 | 已完成 | M1 | — | [D-001](decisions/D-001.md) |',
    '| 連到 README | 已完成 | M1 | — | [說明](tasks/README.md) |',
    '| 連到網址 | 進行中 | M1 | — | [網頁](https://example.com/tasks/skel.md) |',
    '| 空的 | 已完成 | M1 | — | — |',
  ]), read);
  assert.deepEqual(problems.map((problem) => problem.replace(/：說明欄.*$/, '')), [
    '第 15 行「沒連結」排進 M1、是「進行中」',
    '第 16 行「連結不在開頭」排進 M1、是「已完成」',
    '第 17 行「連到決定」排進 M1、是「已完成」',
    '第 18 行「連到 README」排進 M1、是「已完成」',
    '第 19 行「連到網址」排進 M1、是「進行中」',
    '第 20 行「空的」排進 M1、是「已完成」',
  ]);
});

test('連到的檔、那一節或狀態行有問題：報錯', () => {
  const problems = check(map([
    '| 沒這個檔 | 未開始 | — | — | [規格](tasks/nope.md) |',
    '| 沒這一節 | 未開始 | — | — | [規格](tasks/skel.md#第-9-段) |',
    '| 沒寫狀態 | 未開始 | — | — | [規格](tasks/skel.md#第-3-段沒寫狀態) |',
    '| 怪狀態 | 未開始 | — | — | [規格](tasks/skel.md#第-4-段怪狀態) |',
    '| 程式碼裡的 | 未開始 | — | — | [規格](tasks/skel.md#第-5-段程式碼裡的) |',
    '| 編碼過的錨點 | 已完成 | — | — | [規格](tasks/skel.md#%E7%AC%AC-1-%E6%AE%B5%E5%A4%96%E6%AE%BC) |',
  ]), read);
  assert.deepEqual(problems, [
    '第 15 行「沒這個檔」：連到的 docs/tasks/nope.md 不存在',
    '第 16 行「沒這一節」：docs/tasks/skel.md 裡找不到 #第-9-段 這一節',
    '第 17 行「沒寫狀態」：docs/tasks/skel.md#第-3-段沒寫狀態 的標題下第一個非空行要是「狀態：<值>」',
    '第 18 行「怪狀態」：docs/tasks/skel.md#第-4-段怪狀態 的狀態「做完了」不認得：用入口狀態行的值（實作中、已合併、已結案…）',
    '第 19 行「程式碼裡的」：docs/tasks/skel.md 裡找不到 #第-5-段程式碼裡的 這一節',
  ]);
});

test('進度：連到整份入口時，等於寫了狀態的節裡已合併的節數；一級標題的狀態行、不認得的值、程式碼區塊裡的不算', () => {
  assert.deepEqual(segmentProgress(SPECS['docs/tasks/skel.md']), { done: 1, total: 2 });
  assert.equal(segmentProgress(SPECS['docs/tasks/done.md']), null);
  assert.deepEqual(segmentProgress('# 規格\n\n狀態：實作中｜下一步：x｜等誰：AI\n\n## 第 1 段\n\n狀態：已結案 → 別的\n\n## 第 2 段\n\n狀態：暫停（等資料）\n'), { done: 1, total: 2 });
  const problems = check(map([
    '| 對的 | 進行中 | M1 | 1/2 | [骨架](tasks/skel.md) |',
    '| 手填多了 | 進行中 | M1 | 2/2 | [骨架](tasks/skel.md)：做完了 |',
    '| 段數不對 | 進行中 | M1 | 1/3 | [骨架](tasks/skel.md) |',
    '| 連到一節的不算 | 進行中 | M1 | 0/5 | [第 2 段](tasks/skel.md#第-2-段k-線) |',
    '| 沒寫各段狀態的不算 | 已完成 | M1 | 3/3 | [規格](tasks/done.md) |',
    '| 沒寫進度的不算 | 進行中 | M1 | — | [骨架](tasks/skel.md) |',
  ]), read);
  assert.deepEqual(problems, [
    '第 16 行「手填多了」的進度是 2/2，docs/tasks/skel.md 寫了狀態的 2 段裡已合併 1 段：改成 1/2',
    '第 17 行「段數不對」的進度是 1/3，docs/tasks/skel.md 寫了狀態的 2 段裡已合併 1 段：改成 1/2',
  ]);
});

test('功能地圖本身格式錯時，先報格式', () => {
  const problems = check(map(['| 外殼 | 做完了 | — | — | [第 1 段](tasks/skel.md#第-1-段外殼) |']), read);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^功能地圖的格式：第 15 行：狀態「做完了」不認得/);
});

test('找不到功能地圖時 exit 1', () => {
  const root = mkdtempSync(join(tmpdir(), 'feature-map-sync-'));
  temps.push(root);
  const errors = [];
  const original = console.error;
  console.error = (message) => errors.push(String(message));
  try { assert.equal(main(root), 1); } finally { console.error = original; }
  assert.match(errors[0], /找不到 docs\/feature-map\.md/);
});

test('現在的 repo 通過（直接執行，CI 跑的就是這個）', () => {
  const result = spawnSync(process.execPath, [join(REPO, 'tools', 'feature-map-sync.mjs')], { cwd: REPO, encoding: 'utf8' });
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /對得上/);
});
