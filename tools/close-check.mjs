// 段落結案的對照（骨架回顧的建議 1）：規格的一段（或沒分段的整份）改成已合併或已結案時，結果檔裡要有那一段的〈對照〉表，
// 逐項對照規格寫的「要做的事」與關卡，每一列寫結果或「沒做，原因」。寫法見 docs/workflow.md〈一段做完時〉。
// 用法：
//   node tools/close-check.mjs <規格>#<錨點>   印那一段的對照表草稿（規格裡每一條清單與表格列一列，結果欄是「待填」），貼進結果檔再填
//   node tools/close-check.mjs <規格>          沒分段的整份
//   node tools/close-check.mjs --check         給 CI：已合併、已結案的段都有對照表，每一列的結果都填了；不對 exit 1
// 看 docs/tasks/ 第一層的規格（README.md 除外）；結果檔是 docs/tasks/results/<同名>.md。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slug, statusKind } from './feature-map-sync.mjs';
import { parseEntry } from './status-board.mjs';
import { summary } from './tech-debt.mjs';

export const TASKS = 'docs/tasks';
const PLACEHOLDER = '待填';

/**
 * 這條規則開始之前（2026-12-11）就合併或結案的段：不補對照。之後合併的都要有。
 * 段的標題改了，這裡的錨點也要跟著改，不然 CI 會要那一段補對照。
 */
export const BEFORE = new Set([
  'docs/tasks/finlab-adapter.md',
  'docs/tasks/first-release-batch1.md#第-1-段分-k-快速切換查詢紀律',
  'docs/tasks/first-release-batch1.md#第-2-段樣式變數三套設計提案白畫面保護',
  'docs/tasks/first-release-batch1.md#3a-代號搜尋',
  'docs/tasks/first-release-batch1.md#3b-自選股多群組',
  'docs/tasks/first-release-batch1.md#第-4-段到價提醒',
  'docs/tasks/first-release-batch1.md#第-5-段套用挑好的設計樣式自訂',
  'docs/tasks/first-release-batch1.md#第-6-段盤中一天實機之後開始天天用',
  'docs/tasks/ma-lines.md',
  'docs/tasks/minute-kbars.md',
  'docs/tasks/project-dashboard.md#模組地圖',
  'docs/tasks/skeleton.md#第-0-段寫產品程式前的準備',
  'docs/tasks/skeleton.md#第-1-段套件的骨架標準資料模型模擬行情',
  'docs/tasks/skeleton.md#第-2-段裝置探針',
  'docs/tasks/skeleton.md#第-3-段核心服務',
  'docs/tasks/skeleton.md#第-4-段連線配對與安全',
  'docs/tasks/skeleton.md#第-5-段網頁-app-與畫面模組',
  'docs/tasks/skeleton.md#第-6-段準備接真的來源',
  'docs/tasks/skeleton.md#第-7-段經-tailscale-在-iphoneipad-上量',
  'docs/tasks/skeleton.md#第-8-段接真的來源永豐的轉接器在基準機上量',
  'docs/tasks/skeleton.md#里程碑的回顧與安全檢查',
  'docs/tasks/twse-tpex-adapter.md',
]);

/** Markdown 的標題：{ line（從 0 算）, level, text, anchor }。程式碼區塊裡的不算；清單裡縮排的標題也算；重複的錨點照 GitHub 加 -1、-2。 */
export function headings(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const out = [];
  const seen = new Map();
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const match = /^\s*(#{1,6}) +(.+?)\s*#*\s*$/.exec(lines[i]);
    if (!match) continue;
    const base = slug(match[2]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    out.push({ line: i, level: match[1].length, text: match[2], anchor: count ? `${base}-${count}` : base });
  }
  return { lines, list: out };
}

/** 一段的內文（標題的下一行，到下一個同級或更高的標題之前）。 */
function body(lines, list, index) {
  const own = list[index];
  const next = list.slice(index + 1).find((h) => h.level <= own.level);
  return lines.slice(own.line + 1, next ? next.line : lines.length);
}

const firstLine = (lines) => lines.map((line) => line.trim()).find(Boolean) ?? '';

/** 一份規格要結案的單位：標題下第一個非空行是「狀態：」的段；一段都沒有就是整份入口。 */
export function units(file, text) {
  const { lines, list } = headings(text);
  const found = [];
  list.forEach((h, index) => {
    if (h.level < 2) return;
    const first = firstLine(body(lines, list, index));
    if (first.startsWith('狀態：')) found.push({ key: `${file}#${h.anchor}`, heading: h.text, status: first.slice(3).split('｜')[0].trim() });
  });
  if (found.length) return found;
  const entry = parseEntry(text);
  const title = list.find((h) => h.level === 1)?.text ?? posix.basename(file, '.md');
  return entry.error ? [] : [{ key: file, heading: title, status: entry.status }];
}

/** 一格表格裡的字（`\|` 是格子裡的直線）。 */
function cells(line) {
  const out = [];
  let cell = '';
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') { cell += '|'; i++; continue; }
    if (inner[i] === '|') { out.push(cell.trim()); cell = ''; continue; }
    cell += inner[i];
  }
  out.push(cell.trim());
  return out;
}

/** 結果檔裡「對照：<標題>」那一節的問題（沒有就是空的）。 */
export function closingProblems(resultsText, heading) {
  if (resultsText === undefined) return ['結果檔不存在'];
  const { lines, list } = headings(resultsText);
  const index = list.findIndex((h) => h.text === `對照：${heading}`);
  if (index === -1) return [`結果檔裡沒有「對照：${heading}」這個標題`];
  const rows = body(lines, list, index).filter((line) => line.trim().startsWith('|'));
  const data = rows.slice(1).filter((line) => !/^\s*\|[\s|:-]+\|?\s*$/.test(line));
  if (!data.length) return [`「對照：${heading}」底下沒有表，或表裡沒有列`];
  const problems = [];
  for (const row of data) {
    const parts = cells(row);
    const result = parts.at(-1) ?? '';
    if (parts.length < 2 || !result.replace(/[*_`。．.\s]/g, '') || parts.slice(1).some((cell) => cell.includes(PLACEHOLDER))) problems.push(`「對照：${heading}」的「${summary(parts[0] ?? '', 30)}」那一列沒寫結果（寫結果，或「沒做，原因」）`);
  }
  return problems;
}

/** 給 CI：每份規格裡已合併、已結案、不在 BEFORE 的段都要有填好的對照表。 */
export function check(specs, read) {
  const problems = [];
  for (const file of specs) {
    const text = read(file);
    if (text === undefined) continue;
    const results = read(posix.join(TASKS, 'results', posix.basename(file)));
    for (const unit of units(file, text)) {
      const kind = statusKind(unit.status);
      if (!kind) {
        problems.push(`${unit.key} 的狀態「${unit.status}」不認得：用入口狀態行的值（實作中、已合併、已結案…），補充的字放在「｜」後面`);
        continue;
      }
      if (kind !== 'merged' && kind !== 'closed') continue;
      if (BEFORE.has(unit.key)) continue;
      for (const problem of closingProblems(results, unit.heading)) {
        problems.push(`${unit.key}（${unit.status}）：${problem}。草稿：node tools/close-check.mjs ${unit.key}`);
      }
    }
  }
  return problems;
}

/** 規格那一段的對照表草稿：清單的每一條、表格的每一列（第一格）各一列，結果欄是「待填」。 */
export function draft(text, file, anchor) {
  const { lines, list } = headings(text);
  let heading;
  let content;
  if (anchor) {
    const index = list.findIndex((h) => h.anchor === anchor);
    if (index === -1) return null;
    heading = list[index].text;
    content = body(lines, list, index);
  } else {
    const title = list.find((h) => h.level === 1);
    heading = title?.text ?? posix.basename(file, '.md');
    content = lines.slice(title ? title.line + 1 : 0);
  }
  const items = [];
  let tableHeader = true;
  for (const line of content) {
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(.+)/.exec(line)?.[1];
    if (item) { items.push(item); tableHeader = true; continue; }
    if (!line.trim().startsWith('|')) { tableHeader = true; continue; }
    if (/^\s*\|[\s|:-]+\|?\s*$/.test(line)) continue;
    if (tableHeader) { tableHeader = false; continue; }
    items.push(cells(line)[0]);
  }
  const rows = items.map((item) => `| ${summary(item, 50).replaceAll('|', '\\|')} | ${PLACEHOLDER} |`);
  return [
    `### 對照：${heading}`,
    '',
    `<!-- 貼進 docs/tasks/results/${posix.basename(file)}。規格這一段每一條各一列，關卡與驗收表（若在別的地方）也逐條加進來；`,
    `     結果寫做到什麼（附證據：測試名、PR、量到的數字），沒做的寫「沒做，原因」。這段說明貼上後刪掉。 -->`,
    '',
    '| 規格寫的 | 結果 |',
    '|---|---|',
    ...(rows.length ? rows : [`| （這一段沒有清單，逐句寫） | ${PLACEHOLDER} |`]),
  ].join('\n');
}

export function main(args, root) {
  const read = (path) => { try { return readFileSync(join(root, path), 'utf8'); } catch { return undefined; } };
  if (args[0] === '--check') {
    let specs = [];
    try { specs = readdirSync(join(root, TASKS)).filter((name) => name.endsWith('.md') && name !== 'README.md').sort().map((name) => `${TASKS}/${name}`); } catch { /* 沒有規格 */ }
    if (!specs.length) {
      console.error(`讀不到 ${TASKS} 底下的規格：在 repo 的根目錄跑`);
      return 1;
    }
    const problems = check(specs, read);
    if (problems.length) {
      console.error(`段落結案的對照有 ${problems.length} 個問題：\n${problems.join('\n')}`);
      return 1;
    }
    console.log(`已合併、已結案的段都有對照表（${specs.length} 份規格）`);
    return 0;
  }
  if (args.length !== 1) {
    console.error('用法：node tools/close-check.mjs <規格>#<錨點> | <規格> | --check');
    return 2;
  }
  const [path, anchor = ''] = args[0].split('#');
  const file = relative(root, resolve(path)).replaceAll('\\', '/');
  const text = read(file);
  if (text === undefined) {
    console.error(`找不到 ${file}`);
    return 1;
  }
  let decoded = anchor;
  try { decoded = decodeURIComponent(anchor); } catch { /* 照原樣比 */ }
  const out = draft(text, file, decoded);
  if (out === null) {
    console.error(`${file} 裡找不到 #${decoded} 這一段`);
    return 1;
  }
  console.log(out);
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
