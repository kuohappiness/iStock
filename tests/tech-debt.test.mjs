// tools/tech-debt.mjs 的測試：技術債的觸發點標籤看得懂、開工時只印到期與相關的列、CI 擋下指向已合併規格的列。
// 起因：骨架回顧的建議 1、7（觸發點寫了、到了沒人帶進來；整張表每次開工都要讀）。
// 執行：node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { check, dueReason, dueRows, eventReport, parseBacklog, parseTag, parseTrigger, readerAt, relatedTo, report, summary, taipeiToday } from '../tools/tech-debt.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools/tech-debt.mjs');
const temps = [];
after(() => { for (const dir of temps) rmSync(dir, { recursive: true, force: true }); });

const SPEC = [
  '# 一份規格', '', '狀態：實作中｜下一步：第 2 段｜等誰：AI', '',
  '### 第 1 段：做完的', '', '狀態：已合併｜PR #1', '',
  '### 第 2 段：在做的', '', '狀態：實作中', '',
  '### 第 3 段：還沒開工', '', '狀態：規劃中', '',
].join('\n');

const HEAD = ['| 項目與影響 | 觸發點 | 完成條件 | 來源 |', '|---|---|---|---|'];
const backlog = (rows) => [
  '# Backlog', '', '## 待處理', '', '### 技術債', '', '說明。', '',
  '| 項目與影響 | 觸發點 | 完成條件 | 來源 |', '|---|---|---|---|',
  ...rows.map(([item, trigger]) => `| ${item} | ${trigger} | 做完 | 測試 |`),
  '', '### 實機問題', '', '#### 遇到的問題', '', ...HEAD, '', '#### 還沒在實機試過的', '', ...HEAD,
  '', '### 已知的限制', '', '| 不是技術債 | 沒有標籤 | x | y |', '',
].join('\n');

const FILES = { 'docs/tasks/spec.md': SPEC, 'src/a.ts': '', 'src/sub/b.ts': '' };
const io = {
  read: (path) => FILES[path],
  exists: (path) => (path in FILES ? 'file' : Object.keys(FILES).some((file) => file.startsWith(`${path}/`)) ? 'dir' : undefined),
};

test('標籤：五種看得懂，其他的說怎麼寫', () => {
  assert.deepEqual(parseTag('到期'), { kind: '到期' });
  assert.deepEqual(parseTag('日期 2027-11-01'), { kind: '日期', value: '2027-11-01' });
  assert.deepEqual(parseTag('檔 apps/server/src/'), { kind: '檔', value: 'apps/server/src/' });
  assert.deepEqual(parseTag('段 docs/tasks/x.md#第-1-段'), { kind: '段', value: 'docs/tasks/x.md#第-1-段' });
  assert.deepEqual(parseTag('事件 基準機核對'), { kind: '事件', value: '基準機核對' });
  assert.deepEqual(parseTag('事件 Linux 部署'), { kind: '事件', value: 'Linux 部署' });
  for (const bad of ['日期 2027-02-30', '日期 2027-1-1', '事件 不存在的事', '檔 ../外面', '檔 /abs', '檔 有 空白', '段 docs/tasks/x', '下次改', 'core.ts']) {
    assert.ok(parseTag(bad).error, bad);
  }
});

test('觸發點：開頭連續的行內程式碼才是標籤，後面的文字照留；沒有標籤算錯', () => {
  assert.deepEqual(parseTrigger('`到期` `檔 src/a.ts` 下次改 `a.ts`').tags, [{ kind: '到期' }, { kind: '檔', value: 'src/a.ts' }]);
  assert.equal(parseTrigger('`到期` 下次改 `a.ts`').errors.length, 0);
  assert.equal(parseTrigger('下次改 `a.ts`').errors.length, 1);
  assert.equal(parseTrigger('`a.ts` 下次改').errors.length, 1);
});

test('表格：只讀〈技術債〉那一節；格子裡的 \\| 不拆；欄數不對報行號', () => {
  const text = backlog([['補做：`a \\| b` 的事', '`到期` 文字'], ['補測：另一件', '`檔 src/a.ts`']]);
  const { rows, problems } = parseBacklog(text);
  assert.deepEqual(problems, []);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].line, 11);
  assert.equal(rows[0].item, '補做：`a \\| b` 的事');
  const broken = parseBacklog(text.replace('| 補測：另一件 |', '| 補測：另一件 | 多一欄 |'));
  assert.match(broken.problems[0], /^第 12 行：.*5 欄/);
  assert.deepEqual(parseBacklog('# 沒有那幾節\n').problems, ['遇到的問題', '還沒在實機試過的', '技術債'].map((name) => `docs/backlog.md 找不到〈${name}〉這一節`));
});

test('〈實機問題〉底下兩個小標題各一張表都讀，和〈技術債〉一起照行號排；別的節不讀', () => {
  const text = [
    '### 別的', '', ...HEAD, '| 不讀 | `到期` | x | y |', '',
    '### 實機問題', '', '#### 遇到的問題', '', ...HEAD, '| 手機慢 | `事件 遇到` | x | y |', '',
    '#### 還沒在實機試過的', '', ...HEAD, '| 手勢 | `事件 手機實機` | x | y |', '',
    '### 技術債', '', ...HEAD, '| 補做 | `到期` | x | y |', '',
    '### 已知的限制', '', ...HEAD, '| 也不讀 | `到期` | x | y |', '',
  ].join('\n');
  const { rows, problems } = parseBacklog(text);
  assert.deepEqual(problems, []);
  assert.deepEqual(rows.map((row) => [row.line, row.item]), [[13, '手機慢'], [19, '手勢'], [25, '補做']]);
  // 〈技術債〉搬到前面，照樣照行號排
  const at = text.indexOf('### 技術債');
  const end = text.indexOf('### 已知的限制');
  const swapped = parseBacklog(text.slice(at, end) + text.slice(0, at) + text.slice(end));
  assert.deepEqual(swapped.problems, []);
  assert.deepEqual(swapped.rows.map((row) => row.item), ['補做', '手機慢', '手勢']);
  // 標題改了名字、底下沒有表：報出來，不靜靜少掉那幾列
  assert.deepEqual(parseBacklog(text.replace('#### 遇到的問題', '#### 遇到的')).problems, ['docs/backlog.md 找不到〈遇到的問題〉這一節']);
  assert.deepEqual(parseBacklog(text.replace('| 手機慢 | `事件 遇到` | x | y |', '').replace(HEAD.join('\n') + '\n\n\n#### 還沒', '#### 還沒')).problems, ['docs/backlog.md〈遇到的問題〉裡沒有表']);
  // 表中間多了空行、分隔線或空白列，小標題少一個 #：每一列照讀
  for (const [from, to] of [['| 補做 |', '\n| 補做 |'], ['| 補做 |', '| 前一列 | `到期` | x | y |\n|---|---|---|---|\n| 補做 |'], ['| 補做 |', '| 前一列 | `到期` | x | y |\n| | | | |\n| 補做 |'], ['#### 還沒', '### 還沒']]) {
    const read = parseBacklog(text.replace(from, to));
    assert.deepEqual(read.problems, []);
    assert.deepEqual(read.rows.map((row) => row.item).filter((item) => item !== '前一列'), ['手機慢', '手勢', '補做']);
    assert.equal(read.rows.length, to.includes('前一列') ? 4 : 3);
  }
});

test('CI：檔不在、檔與資料夾寫反、規格那一段不在或已經合併，都擋下', () => {
  const text = backlog([
    ['好的', '`檔 src/a.ts` `檔 src/sub/` `段 docs/tasks/spec.md#第-2-段在做的` `段 docs/tasks/spec.md#第-3-段還沒開工` `日期 2030-01-01` `事件 遇到`'],
    ['不在的檔', '`檔 src/gone.ts`'],
    ['資料夾沒加斜線', '`檔 src/sub`'],
    ['檔加了斜線', '`檔 src/a.ts/`'],
    ['合併了還掛著', '`段 docs/tasks/spec.md#第-1-段做完的`'],
    ['整份入口還在做', '`段 docs/tasks/spec.md`'],
    ['錨點不在', '`段 docs/tasks/spec.md#第-9-段`'],
    ['規格不在', '`段 docs/tasks/nope.md`'],
    ['沒有標籤', '下次再說'],
  ]);
  const problems = check(text, io);
  const lines = problems.map((problem) => Number(/^第 (\d+) 行/.exec(problem)[1]));
  assert.deepEqual(lines.sort((a, b) => a - b), [12, 13, 14, 15, 17, 18, 19]);
  assert.ok(problems.some((problem) => /第 15 行「合併了還掛著」.*已經是「已合併」，這一列還掛著/.test(problem)), problems.join('\n'));
  assert.ok(problems.some((problem) => /第 13 行：src\/sub 是資料夾，結尾加 \//.test(problem)));
});

test('到期：到期、日期到了、規格那一段開工了；還沒開工的不算', () => {
  const row = (trigger) => parseBacklog(backlog([['x', trigger]])).rows[0];
  const at = { read: io.read, today: '2027-11-01' };
  assert.equal(dueReason(row('`到期`'), at), '到期');
  assert.equal(dueReason(row('`日期 2027-11-01`'), at), '日期 2027-11-01 到了');
  assert.equal(dueReason(row('`日期 2027-11-02`'), at), null);
  assert.match(dueReason(row('`段 docs/tasks/spec.md#第-2-段在做的`'), at), /開工了（實作中）/);
  assert.equal(dueReason(row('`段 docs/tasks/spec.md#第-3-段還沒開工`'), at), null);
  assert.match(dueReason(row('`段 docs/tasks/spec.md#第-1-段做完的`'), at), /已經是「已合併」/);
  assert.equal(dueReason(row('`檔 src/a.ts` `事件 遇到`'), at), null);
});

test('到期的列（專案總覽網頁用）：只有到期的，帶行號、摘要與原因', () => {
  const text = backlog([['補做：排著要做的', '`到期`'], ['補做：改 a 時做', '`檔 src/a.ts`'], ['補做：日子到了', '`日期 2027-01-01`'], ['補做：明年', '`日期 2030-01-01`']]);
  assert.deepEqual(dueRows(text, { read: io.read, today: '2027-01-01' }), [
    { line: 11, summary: '補做：排著要做的', reason: '到期' },
    { line: 13, summary: '補做：日子到了', reason: '日期 2027-01-01 到了' },
  ]);
});

test('相關：同一個檔、在那個資料夾底下、或要改的是包住它的資料夾；名字開頭一樣的不算', () => {
  const row = parseBacklog(backlog([['x', '`檔 src/a.ts` `檔 modules/kline-chart/`']])).rows[0];
  assert.deepEqual(relatedTo(row, ['src/a.ts']), ['src/a.ts']);
  assert.deepEqual(relatedTo(row, ['modules/kline-chart/src/index.ts']), ['modules/kline-chart/']);
  assert.deepEqual(relatedTo(row, ['src']), ['src/a.ts']);
  assert.deepEqual(relatedTo(row, ['.']), ['src/a.ts', 'modules/kline-chart/']);
  assert.deepEqual(relatedTo(row, ['src/a.tsx', 'modules/kline', 'modules/kline-chart-v2/x.ts']), []);
});

test('開工的那一份：到期的、相關的各一行，等事件的只印個數，再印下一個日期', () => {
  const text = backlog([
    ['補做：排著要做的', '`到期`'],
    ['補做：改 a 時做', '`檔 src/a.ts`'],
    ['補做：改 b 時做', '`檔 src/sub/b.ts`'],
    ['補做：基準機上看', '`事件 基準機核對`'],
    ['補做：也在基準機上看', '`事件 基準機核對` `檔 src/sub/b.ts`'],
    ['補做：明年', '`日期 2030-01-01`'],
  ]);
  const out = report(text, { read: io.read, today: '2027-01-01', paths: ['src/a.ts'], pathsFrom: '你給的路徑' });
  assert.match(out, /共 6 列/);
  assert.match(out, /到期 1 列：\n {2}第 11 行 補做：排著要做的\n/);
  assert.match(out, /和你給的路徑有關 1 列：\n {2}第 12 行 補做：改 a 時做（src\/a\.ts）\n/);
  assert.match(out, /等事件的：基準機核對 2；/);
  assert.match(out, /下一個到期的日期：2030-01-01$/);
  assert.doesNotMatch(out, /改 b 時做/);
  const none = report(text, { read: io.read, today: '2027-01-01', paths: [], pathsFrom: '這個分支還沒改任何檔' });
  assert.match(none, /沒有要比的路徑（這個分支還沒改任何檔）/);
});

test('--event：列出那一種事件的列；不給名稱列出每一種；不認得的回 null', () => {
  const text = backlog([['補做：基準機上看', '`事件 基準機核對`'], ['補做：別的', '`事件 遇到`']]);
  assert.match(eventReport(text, '基準機核對'), /「事件 基準機核對」的 1 列.*\n {2}第 11 行 補做：基準機上看$/);
  assert.match(eventReport(text, ''), /^基準機核對（1 列）：/);
  assert.equal(eventReport(text, '不存在'), null);
});

test('摘要：連結只留文字、去掉反引號、太長截斷', () => {
  assert.equal(summary('看 [規格](tasks/x.md#a) 的 `core.ts`'), '看 規格 的 core.ts');
  assert.equal(summary('一二三四五六', 3), '一二三…');
});

test('台北的今天：UTC 前一天的 16:00 起算隔天', () => {
  assert.equal(taipeiToday(new Date('2026-12-10T15:59:00Z')), '2026-12-10');
  assert.equal(taipeiToday(new Date('2026-12-10T16:00:00Z')), '2026-12-11');
});

test('這個 repo 的 backlog 通過 --check', () => {
  const problems = check(readFileSync(join(REPO, 'docs/backlog.md'), 'utf8'), readerAt(REPO));
  assert.deepEqual(problems, []);
});

test('直接執行：--check 的結束代碼、開工那一份看分支改到的檔、--event 不認得的名稱', () => {
  const dir = mkdtempSync(join(tmpdir(), 'istock-tech-debt-'));
  temps.push(dir);
  const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  write('docs/tasks/spec.md', SPEC);
  write('src/a.ts', '');
  write('docs/backlog.md', backlog([['補做：改 a 時做', '`檔 src/a.ts`'], ['補做：到了', '`到期`']]));
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  const run = (...args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(run('--check').status, 0);
  let out = run();
  assert.equal(out.status, 0);
  assert.match(out.stdout, /到期 1 列/);
  assert.match(out.stdout, /這個分支還沒改任何檔/);
  write('src/a.ts', 'changed');
  out = run();
  assert.match(out.stdout, /和這個分支改到的 1 個檔有關 1 列：\n {2}第 11 行 補做：改 a 時做/);
  out = run('src');
  assert.match(out.stdout, /和你給的路徑有關 1 列/);
  assert.equal(run('--event', '不存在').status, 1);
  for (const args of [['--chek'], ['src', '--check'], ['--check', 'src']]) assert.equal(run(...args).status, 2, args.join(' '));
  // 已經提交、還沒合併的檔也算這個分支改到的：和 origin/main 的共同起點比。
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('commit', '-q', '-am', 'change a');
  out = run();
  assert.match(out.stdout, /和這個分支改到的 1 個檔有關 1 列/);
  write('docs/backlog.md', backlog([['補做：合併了', '`段 docs/tasks/spec.md#第-1-段做完的`']]));
  out = run('--check');
  assert.equal(out.status, 1);
  assert.match(out.stderr, /已經是「已合併」，這一列還掛著/);
  rmSync(join(dir, 'docs/backlog.md'));
  assert.equal(run('--check').status, 1);
  assert.equal(run().status, 1);
});

test('Windows 存的檔（BOM、CRLF）讀出來一樣', () => {
  const text = backlog([['補做：排著要做的', '`到期`'], ['補做：改 a 時做', '`檔 src/a.ts`']]);
  const windows = `﻿${text.replaceAll('\n', '\r\n')}`;
  assert.deepEqual(parseBacklog(windows), parseBacklog(text));
  assert.deepEqual(check(windows, io), []);
});

test('CI：已結案還掛著、整份入口已合併還掛著、狀態不認得，也擋；段的路徑不能跑出 repo', () => {
  const files = {
    ...FILES,
    'docs/tasks/closed.md': '# 收掉的\n\n狀態：已結案 → 別的｜完成：不做了｜等誰：—\n',
    'docs/tasks/done.md': '# 做完的\n\n狀態：已合併｜完成：好了｜等誰：—\n',
    'docs/tasks/odd.md': '# 怪的\n\n### 第 1 段\n\n狀態：做完了\n',
  };
  const local = { read: (path) => files[path], exists: io.exists };
  const text = backlog([
    ['結案了', '`段 docs/tasks/closed.md`'],
    ['入口合併了', '`段 docs/tasks/done.md`'],
    ['狀態怪', '`段 docs/tasks/odd.md#第-1-段`'],
  ]);
  const problems = check(text, local);
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems[0], /已經是「已結案 → 別的」，這一列還掛著/);
  assert.match(problems[1], /已經是「已合併」，這一列還掛著/);
  assert.match(problems[2], /狀態「做完了」不認得/);
  assert.ok(parseTag('段 ../外面/x.md').error);
  assert.ok(parseTag('段 /docs/tasks/x.md').error);
});

test('到期：段是待審也算開工', () => {
  const read = (path) => (path === 'docs/tasks/r.md' ? '# 送審了\n\n狀態：待審｜下一步：審｜等誰：AI\n' : undefined);
  const row = parseBacklog(backlog([['x', '`段 docs/tasks/r.md`']])).rows[0];
  assert.match(dueReason(row, { read, today: '2027-01-01' }), /開工了（待審）/);
});
