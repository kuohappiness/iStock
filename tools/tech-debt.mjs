// 技術債的觸發點（docs/backlog.md〈技術債〉與〈實機問題〉，同一種表，兩節一起讀）：開工時只印到期的列與和這次要改的檔有關的列，不必整張讀；
// CI 擋下看不懂的觸發點，和觸發點指向的規格那一段已經合併、這一列卻還掛著的（骨架回顧的建議 1、7）。
// 用法：
//   node tools/tech-debt.mjs [路徑或資料夾…]   到期的列，加上和這些路徑有關的列；沒給路徑時用這個分支改到的檔
//   node tools/tech-debt.mjs --event [名稱]     觸發點是這個事件的列；不給名稱就列出每種事件有幾列
//   node tools/tech-debt.mjs --check            給 CI：每列的標籤看得懂、檔在、規格那一段在而且還沒合併；不對 exit 1
// tools/in-flight.mjs 開頭也印同一份（docs/workflow.md〈開工前先看〉）。
//
// 觸發點的寫法（`到期`、`日期`、`檔`、`段`、`事件` 五種標籤）寫在 docs/backlog.md〈技術債〉開頭，那裡是唯一的說明。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sections, statusKind } from './feature-map-sync.mjs';
import { parseEntry } from './status-board.mjs';

export const BACKLOG = 'docs/backlog.md';
/** 要讀的三張表各在哪個標題底下（前兩張在〈實機問題〉裡）。少一個標題或底下沒有表就報錯，不能讓整張表的列靜靜消失。 */
const SECTIONS = ['遇到的問題', '還沒在實機試過的', '技術債'];

/** 事件的名稱與說明。加一種事件就在這裡加一行。 */
export const EVENTS = new Map([
  ['基準機核對', '挑一個服務一路跑過 08:00 的交易日，在基準機上一次核對（AI 用 Remote Control 讀 log）'],
  ['手機實機', '在 iPhone、iPad 上實際操作一次'],
  ['遇到', '使用者或 AI 遇到那一列寫的狀況：有人回報、log 或實機第一次出現'],
  ['改伺服器設定', '伺服器那台電腦改了設定：服務改成開機自動啟動、打開 Funnel 或遠端登入、搬到別台電腦'],
  ['正式安裝檔', '正式的安裝檔（第一版的安裝檔）開工'],
  ['開放給別人', '開放給別人用之前'],
  ['Linux 部署', '伺服器在 Linux 上跑之前'],
  ['新市場', '加台股以外的市場'],
  ['FinLab 模組群', 'FinLab 模組群開工'],
  ['新指標模組', '新的指標模組開工'],
  ['第二批', '第一版第二批排程'],
  ['永豐更新', 'Sinotrade/Shioaji#251 有回覆或關掉，或 shioaji 出了新版'],
]);

const clean = (path) => path.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');

/** 一格表格的字 → 一行摘要：連結只留文字、去掉行內程式碼的反引號，太長截斷。 */
export function summary(cell, max = 60) {
  const text = cell.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replaceAll('`', '').trim();
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

/** 一個標籤（反引號裡的字）→ { kind, value } 或 { error }。 */
export function parseTag(raw) {
  if (raw === '到期') return { kind: '到期' };
  const match = /^(日期|檔|段|事件) (\S(?:.*\S)?)$/.exec(raw);
  if (!match) return { error: `看不懂的標籤「${raw}」：用 到期、日期 <YYYY-MM-DD>、檔 <路徑>、段 <規格>#<錨點>、事件 <名稱>` };
  const [, kind, value] = match;
  if (kind === '日期') {
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    const real = date && new Date(Date.UTC(+date[1], +date[2] - 1, +date[3])).toISOString().slice(0, 10) === value;
    return real ? { kind, value } : { error: `日期「${value}」要是真的日子，寫成 YYYY-MM-DD` };
  }
  if (kind === '事件' && !EVENTS.has(value)) return { error: `沒有「${value}」這種事件：用 ${[...EVENTS.keys()].join('、')}，或在 tools/tech-debt.mjs 的 EVENTS 加一種` };
  if (kind === '檔' && (/\s/.test(value) || value.startsWith('/') || value.split('/').includes('..'))) return { error: `檔「${value}」要是從 repo 根目錄算的路徑，不能有空白、..、開頭的 /` };
  if (kind === '段' && (!/^[^#\s]+\.md(?:#\S+)?$/.test(value) || value.startsWith('/') || value.split('#')[0].split('/').includes('..'))) return { error: `段「${value}」要寫成 <規格的路徑>#<錨點>，例如 docs/tasks/x.md#第-1-段外殼` };
  return { kind, value };
}

/** 觸發點那一格 → { tags, errors }：開頭連續的行內程式碼是標籤。 */
export function parseTrigger(cell) {
  const tags = [];
  const errors = [];
  let rest = cell.trim();
  for (let match; (match = /^`([^`]+)`\s*/.exec(rest)); rest = rest.slice(match[0].length)) {
    const tag = parseTag(match[1]);
    if (tag.error) errors.push(tag.error);
    else tags.push(tag);
  }
  if (!tags.length && !errors.length) errors.push('觸發點開頭要有標籤（例如 `檔 <路徑>`、`事件 <名稱>`、`到期`），寫法見 docs/backlog.md〈技術債〉開頭');
  return { tags, errors };
}

/** 一行表格 → 各格的字（`\|` 是格子裡的直線）。 */
function cells(line) {
  const out = [];
  let cell = '';
  for (let i = 1; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') { cell += '\\|'; i++; continue; }
    if (line[i] === '|') { out.push(cell.trim()); cell = ''; continue; }
    cell += line[i];
  }
  return out;
}

/** backlog 的文字 → { rows: [{ line, item, trigger, tags }], problems }。 */
export function parseBacklog(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const rows = [];
  const problems = [];
  const isRow = (i) => lines[i]?.startsWith('|');
  const isDivider = (i) => /^\|[\s|:-]+\|?\s*$/.test(lines[i] ?? '');
  for (const name of SECTIONS) {
    const start = lines.findIndex((line) => /^#{1,6} +(.*?)\s*$/.exec(line)?.[1] === name);
    if (start === -1) { problems.push(`${BACKLOG} 找不到〈${name}〉這一節`); continue; }
    let seenHeader = false;
    for (let i = start + 1; i < lines.length && !/^#{1,6} /.test(lines[i]); i++) {
      if (!isRow(i) || isDivider(i)) continue;
      // 表頭：一張表的第一行，下一行是分隔線。表中間多一條分隔線時，它上面那一列照讀。
      if (!isRow(i - 1) && isDivider(i + 1)) { seenHeader = true; continue; }
      const parts = cells(lines[i]);
      if (parts.length !== 4) {
        problems.push(`第 ${i + 1} 行：技術債的表要是 4 欄（項目、觸發點、完成條件、來源），這行是 ${parts.length} 欄`);
        continue;
      }
      const { tags, errors } = parseTrigger(parts[1]);
      for (const error of errors) problems.push(`第 ${i + 1} 行：${error}`);
      rows.push({ line: i + 1, item: parts[0], trigger: parts[1], tags });
    }
    if (!seenHeader) problems.push(`${BACKLOG}〈${name}〉裡沒有表`);
  }
  rows.sort((a, b) => a.line - b.line);
  return { rows, problems };
}

/** 規格那一段（或整份入口）的狀態：{ status } 或 { error }。read(path) 讀不到時回 undefined。 */
export function sectionStatus(value, read) {
  const [file, anchor = ''] = value.split('#');
  const text = read(file);
  if (text === undefined) return { error: `${file} 不存在` };
  if (!anchor) {
    const entry = parseEntry(text);
    return entry.error ? { error: `${file} 的狀態行：${entry.error}` } : { status: entry.status };
  }
  let decoded = anchor;
  try { decoded = decodeURIComponent(anchor); } catch { /* 照原樣比 */ }
  const first = sections(text).get(decoded);
  if (first === undefined) return { error: `${file} 裡找不到 #${decoded} 這一段` };
  if (!first.startsWith('狀態：')) return { error: `${file}#${decoded} 的標題下第一個非空行要是「狀態：<值>」` };
  return { status: first.slice('狀態：'.length).split('｜')[0].trim() };
}

/** 給 CI：每一列的問題（格式、檔不在、規格那一段不在或已經合併）。exists(path) 回 'file'、'dir' 或 undefined。 */
export function check(text, { read, exists }) {
  const { rows, problems } = parseBacklog(text);
  for (const row of rows) {
    for (const tag of row.tags) {
      if (tag.kind === '檔') {
        const kind = exists(tag.value.replace(/\/$/, ''));
        const wantDir = tag.value.endsWith('/');
        if (!kind) problems.push(`第 ${row.line} 行：檔 ${tag.value} 不存在。改名或刪掉了的話，觸發點改到新的地方（不再有就改寫觸發點）`);
        else if (wantDir !== (kind === 'dir')) problems.push(`第 ${row.line} 行：${tag.value} 是${kind === 'dir' ? '資料夾，結尾加 /' : '檔，結尾不加 /'}`);
      } else if (tag.kind === '段') {
        const spec = sectionStatus(tag.value, read);
        const kind = spec.status && statusKind(spec.status);
        if (spec.error) problems.push(`第 ${row.line} 行：段 ${tag.value}：${spec.error}`);
        else if (!kind) problems.push(`第 ${row.line} 行：段 ${tag.value} 的狀態「${spec.status}」不認得`);
        else if (kind !== 'ongoing') {
          problems.push(`第 ${row.line} 行「${summary(row.item, 30)}」：觸發點指向的 ${tag.value} 已經是「${spec.status}」，這一列還掛著。照完成條件做完刪掉這一列，或和使用者談過後改觸發點`);
        }
      }
    }
  }
  return problems;
}

/** 這一列為什麼到期了（沒到期回 null）。today 是 YYYY-MM-DD。 */
export function dueReason(row, { read, today }) {
  for (const tag of row.tags) {
    if (tag.kind === '到期') return '到期';
    if (tag.kind === '日期' && tag.value <= today) return `日期 ${tag.value} 到了`;
    if (tag.kind === '段') {
      const spec = sectionStatus(tag.value, read);
      if (spec.status === '實作中' || spec.status === '待審') return `${tag.value} 開工了（${spec.status}）`;
      if (spec.status && statusKind(spec.status) && statusKind(spec.status) !== 'ongoing') return `${tag.value} 已經是「${spec.status}」`;
    }
  }
  return null;
}

/** 到期的列：[{ line（backlog 的行號）, summary（開頭一段）, reason（'到期' 或為什麼到期） }]。專案總覽網頁也用。 */
export function dueRows(text, { read, today, max = 60 }) {
  return parseBacklog(text).rows.flatMap((row) => {
    const reason = dueReason(row, { read, today });
    return reason ? [{ line: row.line, summary: summary(row.item, max), reason }] : [];
  });
}

/** 這一列的「檔」標籤裡，和要改的路徑重疊的（同一個檔、在那個資料夾底下，或要改的是包住它的資料夾）。 */
export function relatedTo(row, paths) {
  const hits = [];
  for (const tag of row.tags) {
    if (tag.kind !== '檔') continue;
    const target = tag.value.replace(/\/$/, '');
    const hit = paths.some((path) => path === target || path.startsWith(`${target}/`) || target.startsWith(`${path}/`) || path === '.');
    if (hit) hits.push(tag.value);
  }
  return hits;
}

/** 開工時印的那一份。paths：要改的路徑（從 repo 根目錄算）；pathsFrom：說明路徑從哪裡來。 */
export function report(text, { read, today, paths, pathsFrom }) {
  const { rows, problems } = parseBacklog(text);
  const out = [`技術債（${BACKLOG}〈技術債〉與〈實機問題〉共 ${rows.length} 列；完整的一列照行號讀那一行）：`];
  if (problems.length) out.push(`  觸發點有 ${problems.length} 個看不懂，跑 node tools/tech-debt.mjs --check 看是哪幾行`);
  const due = [];
  const related = [];
  const events = new Map();
  let nextDate = '';
  for (const row of rows) {
    const reason = dueReason(row, { read, today });
    const hits = relatedTo(row, paths);
    if (reason) due.push(`  第 ${row.line} 行 ${summary(row.item)}${reason === '到期' ? '' : `（${reason}）`}${hits.length ? '（也和要改的檔有關）' : ''}`);
    else if (hits.length) related.push(`  第 ${row.line} 行 ${summary(row.item)}（${hits.join('、')}）`);
    else {
      for (const tag of row.tags) {
        if (tag.kind === '事件') events.set(tag.value, (events.get(tag.value) ?? 0) + 1);
        if (tag.kind === '日期' && (!nextDate || tag.value < nextDate)) nextDate = tag.value;
      }
    }
  }
  out.push(`到期 ${due.length} 列${due.length ? '：' : ''}`, ...due);
  if (paths.length) out.push(`和${pathsFrom}有關 ${related.length} 列${related.length ? '：' : ''}`, ...related);
  else out.push(`沒有要比的路徑（${pathsFrom}）：開工前給要改的路徑再跑，例如 node tools/in-flight.mjs apps/server/src/core/`);
  if (events.size) out.push(`等事件的：${[...events].map(([name, count]) => `${name} ${count}`).join('、')}；事件發生時跑 node tools/tech-debt.mjs --event <名稱>`);
  if (nextDate) out.push(`下一個到期的日期：${nextDate}`);
  return out.join('\n');
}

/** --event：這種事件的列；沒給名稱時列出每種事件。 */
export function eventReport(text, name) {
  const { rows } = parseBacklog(text);
  if (!name) {
    return [...EVENTS].map(([event, about]) => {
      const count = rows.filter((row) => row.tags.some((tag) => tag.kind === '事件' && tag.value === event)).length;
      return `${event}（${count} 列）：${about}`;
    }).join('\n');
  }
  if (!EVENTS.has(name)) return null;
  const hits = rows.filter((row) => row.tags.some((tag) => tag.kind === '事件' && tag.value === name));
  return [`觸發點有「事件 ${name}」的 ${hits.length} 列（${EVENTS.get(name)}）：`, ...hits.map((row) => `  第 ${row.line} 行 ${summary(row.item)}`)].join('\n');
}

/** 台股時區（Asia/Taipei）的今天（YYYY-MM-DD）：CI 在 UTC 也一樣。 */
export function taipeiToday(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(now);
}

/** 這個分支改到的檔：和 origin/main 的共同起點比，加上還沒提交的。查不到 origin/main 時只看還沒提交的。 */
export function branchFiles(root) {
  const git = (args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const files = new Set();
  try {
    const base = git(['merge-base', 'refs/remotes/origin/main', 'HEAD']).trim();
    for (const file of git(['diff', '--name-only', '-z', '--no-renames', base, 'HEAD']).split('\0')) if (file) files.add(file);
  } catch { /* 沒有 origin/main：只看還沒提交的 */ }
  try {
    for (const entry of git(['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']).split('\0')) if (entry.length > 3) files.add(entry.slice(3));
  } catch { /* 不是 git 的資料夾 */ }
  return [...files];
}

export function readerAt(root) {
  return {
    read: (path) => { try { return readFileSync(join(root, path), 'utf8'); } catch { return undefined; } },
    exists: (path) => { try { return statSync(join(root, path)).isDirectory() ? 'dir' : 'file'; } catch { return undefined; } },
  };
}

/** 開工時的那一份（in-flight.mjs 也用）。args：要改的路徑，照目前的資料夾算。 */
export function startReport(root, args, today = taipeiToday()) {
  const io = readerAt(root);
  const text = io.read(BACKLOG);
  if (text === undefined) return `技術債：找不到 ${BACKLOG}`;
  const given = args.map((arg) => clean(relative(root, resolve(arg))) || '.');
  const paths = given.length ? given : branchFiles(root);
  const pathsFrom = given.length ? '你給的路徑' : paths.length ? `這個分支改到的 ${paths.length} 個檔` : '這個分支還沒改任何檔';
  return report(text, { read: io.read, today, paths, pathsFrom });
}

export function main(args, root, today = taipeiToday()) {
  const io = readerAt(root);
  const text = io.read(BACKLOG);
  if (text === undefined) {
    console.error(`找不到 ${BACKLOG}`);
    return 1;
  }
  const flags = args.filter((arg) => arg.startsWith('--'));
  if (flags.some((flag) => flag !== '--check' && flag !== '--event') || flags.length > 1 || (flags.length && args[0] !== flags[0]) || (args[0] === '--check' && args.length > 1)) {
    console.error('用法：node tools/tech-debt.mjs [路徑…] | --event [名稱] | --check');
    return 2;
  }
  if (args[0] === '--check') {
    const problems = check(text, io);
    if (problems.length) {
      console.error(`技術債的觸發點有 ${problems.length} 個問題：\n${problems.join('\n')}`);
      return 1;
    }
    console.log(`技術債的觸發點都看得懂，沒有指向已合併規格的列（${parseBacklog(text).rows.length} 列）`);
    return 0;
  }
  if (args[0] === '--event') {
    const out = eventReport(text, args.slice(1).join(' '));
    if (out === null) {
      console.error(`沒有「${args.slice(1).join(' ')}」這種事件：${[...EVENTS.keys()].join('、')}`);
      return 1;
    }
    console.log(out);
    return 0;
  }
  console.log(startReport(root, args, today));
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  process.exitCode = main(process.argv.slice(2), root);
}
