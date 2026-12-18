// 專案總覽：從功能地圖（一份 Markdown）產生一頁靜態網頁，看得到全部的功能、狀態、里程碑與進度（docs/decisions/D-006.md）。
// 用法：node tools/project-dashboard/build.mjs [--source <md>] [--out <資料夾>] [--repo-url <網址>] [--icon <svg>] [--check]
//   --source    功能地圖，預設 docs/feature-map.md（相對於 repo 根目錄）
//   --out       網頁寫到這個資料夾的 index.html，預設 dist/project-dashboard
//   --repo-url  說明欄的相對連結改連到這裡（例如 https://github.com/<owner>/<repo>/blob/main）；
//               沒給時用 CI 的 GITHUB_SERVER_URL、GITHUB_REPOSITORY；都沒有就只顯示連結文字。
//               刻意不讀 git remote：本機或雲端的 remote 網址可能帶著帳號或代理的位址，不能進公開的網頁。
//   --icon      分頁的小圖示：repo 裡的一個 .svg，複製成網頁旁邊的 favicon.svg（CSP 的 img-src 只放寬到同一個網站）；
//               沒給就沒有圖示
//   --check     只檢查功能地圖的格式，不寫檔；有問題 exit 1（給 CI）
//   --live      多一節「進行中的 PR 與待辦」：開著的 PR、到期的技術債、下一個決定編號（要連 GitHub，給 Pages 的定時重建用）
// 和專案無關：專案的名稱取功能地圖的一級標題，路徑都由參數給，只用 Node 內建的模組（Node 20 以上），
// 整個資料夾可以搬到別的專案用（見同一個資料夾的 README.md）。旁邊有 tools/status-board.mjs 時，
// 網頁多一節「正在做的工作」（讀 docs/tasks/、docs/plans/ 入口的狀態行）；旁邊有 tools/module-map.mjs 時，
// 多一節「模組地圖」（那支讀各模組的說明書，分層列出；讀不到的說明書算格式問題，--check 也擋）。加 --live 且旁邊有
// tools/in-flight.mjs、tools/tech-debt.mjs 時，用和開場摘要同一組收集函式，多一節「進行中的 PR 與待辦」。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STATUSES = ['已完成', '進行中', '未開始', '構想', '擱置'];
export const MILESTONE_STATUSES = ['已完成', '進行中', '未開始'];
/** 算進度的狀態：構想（還沒談定）與擱置不算。 */
const COUNTED = new Set(['已完成', '進行中', '未開始']);
const MILESTONE_HEADING = '里程碑';
const MILESTONE_COLUMNS = ['編號', '里程碑', '完成的樣子', '狀態', '入口'];
const FEATURE_COLUMNS = ['功能', '狀態', '里程碑', '進度', '說明'];
const NONE = '—';

/** 一列表格拆成儲存格；`\|` 是儲存格裡的直線。 */
function splitRow(line) {
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\' && body[i + 1] === '|') {
      current += '|';
      i++;
    } else if (body[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else current += body[i];
  }
  cells.push(current.trim());
  return cells;
}

const isRow = (line) => line.trim().startsWith('|');
const isDivider = (cells) => cells.every((cell) => /^:?-+:?$/.test(cell));

/**
 * 讀功能地圖：{ title, milestones, groups, problems }。
 * 一級標題是專案名稱；〈里程碑〉一節一張表；其他每個二級標題是一個群組，底下一張功能表，表前的第一段文字是群組的說明。
 * 三級以下的標題與表外的文字不讀。problems 是格式問題（行號從 1 起）。
 */
export function parseFeatureMap(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const problems = [];
  let title;
  const milestones = [];
  const groups = [];
  let section = null;
  let table = null;
  const at = (i, message) => problems.push(`第 ${i + 1} 行：${message}`);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const h1 = /^# +(.+?)\s*#*\s*$/.exec(line);
    const h2 = /^## +(.+?)\s*#*\s*$/.exec(line);
    if (h1) {
      if (title !== undefined) at(i, '只能有一個一級標題');
      title ??= h1[1];
      section = null;
      continue;
    }
    if (h2) {
      table = null;
      if (title === undefined) at(i, '第一個標題要是一級標題（# 專案名稱），二級標題要寫在它後面');
      if (h2[1] === MILESTONE_HEADING) {
        if (section?.kind === 'milestones' || milestones.length) at(i, `〈${MILESTONE_HEADING}〉只能有一節`);
        section = { kind: 'milestones', line: i, hasTable: false };
      } else {
        if (groups.some((group) => group.name === h2[1])) at(i, `群組〈${h2[1]}〉重複`);
        section = { kind: 'group', line: i, hasTable: false, group: { name: h2[1], description: '', features: [], line: i + 1, hasTable: false } };
        groups.push(section.group);
      }
      continue;
    }
    if (/^#{3,} /.test(line)) {
      table = null;
      continue;
    }
    if (!section) {
      if (isRow(line)) at(i, '表格要放在〈里程碑〉或某個群組的二級標題底下');
      continue;
    }
    if (!isRow(line)) {
      if (table) table = null;
      if (section.kind === 'group' && !section.hasTable && !section.group.description && line.trim()) {
        // 表前的第一段文字（可以跨好幾行）。
        const paragraph = [];
        while (i < lines.length && lines[i].trim() && !isRow(lines[i]) && !/^#{1,6} /.test(lines[i])) paragraph.push(lines[i++].trim());
        section.group.description = paragraph.join(' ');
        i--;
      }
      continue;
    }
    const cells = splitRow(line);
    if (!table) {
      if (section.hasTable) {
        at(i, `〈${section.kind === 'milestones' ? MILESTONE_HEADING : section.group.name}〉只能有一張表`);
        table = { skip: true };
        continue;
      }
      section.hasTable = true;
      if (section.group) section.group.hasTable = true;
      const expected = section.kind === 'milestones' ? MILESTONE_COLUMNS : FEATURE_COLUMNS;
      if (cells.join('|') !== expected.join('|')) {
        at(i, `表頭要是「${expected.join(' | ')}」，現在是「${cells.join(' | ')}」`);
        table = { skip: true };
        continue;
      }
      table = { header: true };
      continue;
    }
    if (table.skip) continue;
    if (table.header) {
      table = {};
      if (isDivider(cells)) continue;
      at(i, '表頭下一行要是分隔線（|---|---|…）');
    }
    if (section.kind === 'milestones') {
      if (cells.length !== MILESTONE_COLUMNS.length) {
        at(i, `里程碑的表要 ${MILESTONE_COLUMNS.length} 欄，這一列是 ${cells.length} 欄`);
        continue;
      }
      const [id, name, goal, status, link] = cells;
      if (!/^[A-Za-z][\w-]*$/.test(id)) at(i, `里程碑的編號「${id}」要以英文字母開頭，只用英數字、底線與連字號`);
      else if (milestones.some((milestone) => milestone.id === id)) at(i, `里程碑的編號「${id}」重複`);
      if (!name) at(i, '里程碑的名稱不能空');
      if (!goal) at(i, '「完成的樣子」不能空：用一句做到了就能判斷的話寫');
      if (!MILESTONE_STATUSES.includes(status)) at(i, `里程碑的狀態「${status}」不認得：用 ${MILESTONE_STATUSES.join('、')}`);
      milestones.push({ id, name, goal, status, link: link === NONE ? '' : link, line: i + 1 });
      continue;
    }
    if (cells.length !== FEATURE_COLUMNS.length) {
      at(i, `功能的表要 ${FEATURE_COLUMNS.length} 欄，這一列是 ${cells.length} 欄`);
      continue;
    }
    const [name, status, milestone, progressText, note] = cells;
    const feature = { name, status, milestone: milestone === NONE ? '' : milestone, progress: null, note: note === NONE ? '' : note, line: i + 1 };
    if (!name) at(i, '功能的名稱不能空');
    else if (section.group.features.some((other) => other.name === name)) at(i, `〈${section.group.name}〉裡的功能「${name}」重複`);
    if (!milestone) at(i, `里程碑欄不能空：還沒排進里程碑的寫「${NONE}」`);
    if (!STATUSES.includes(status)) at(i, `狀態「${status}」不認得：用 ${STATUSES.join('、')}`);
    if (progressText !== NONE) {
      const match = /^(\d{1,6})\/(\d{1,6})$/.exec(progressText);
      if (!match) at(i, `進度「${progressText}」要寫成「完成的步數/全部的步數」（例如 3/9，各最多 6 位數），沒有步驟寫「${NONE}」`);
      else {
        const [done, total] = [Number(match[1]), Number(match[2])];
        if (total < 1 || done > total) at(i, `進度「${progressText}」不對：全部至少 1 步，完成的不能比全部多`);
        else if (status === '已完成' && done !== total) at(i, `已完成的進度要是 ${total}/${total}`);
        else if (status === '未開始' && done !== 0) at(i, `未開始的進度要是 0/${total}`);
        else if (status !== '已完成' && status !== '未開始' && status !== '進行中') at(i, `「${status}」的功能不寫進度，寫「${NONE}」`);
        else feature.progress = { done, total };
      }
    }
    section.group.features.push(feature);
  }

  if (title === undefined) problems.push('少了一級標題（# 專案名稱）');
  if (!milestones.length) problems.push(`少了〈${MILESTONE_HEADING}〉一節或它的表`);
  if (!groups.length) problems.push('至少要有一個群組（〈里程碑〉以外的二級標題，底下一張功能表）');
  for (const group of groups) {
    if (!group.hasTable) problems.push(`第 ${group.line} 行：群組〈${group.name}〉沒有功能表`);
    else if (!group.features.length) problems.push(`第 ${group.line} 行：群組〈${group.name}〉的表沒有任何功能`);
  }
  const ids = new Set(milestones.map((milestone) => milestone.id));
  for (const group of groups) {
    for (const feature of group.features) {
      if (feature.milestone && !ids.has(feature.milestone)) {
        problems.push(`第 ${feature.line} 行：里程碑「${feature.milestone}」不在〈${MILESTONE_HEADING}〉的表裡；還沒排進里程碑的寫「${NONE}」`);
      }
      if (feature.milestone && !COUNTED.has(feature.status)) {
        problems.push(`第 ${feature.line} 行：「${feature.status}」的功能還沒談定或擱置了，不排進里程碑，里程碑寫「${NONE}」`);
      }
    }
  }
  for (const milestone of milestones) {
    const features = groups.flatMap((group) => group.features).filter((feature) => feature.milestone === milestone.id);
    if (milestone.status === '已完成' && features.some((feature) => feature.status !== '已完成')) {
      problems.push(`第 ${milestone.line} 行：里程碑「${milestone.id}」標了已完成，裡面還有沒完成的功能`);
    }
    if (milestone.status === '未開始' && features.some((feature) => feature.status !== '未開始')) {
      problems.push(`第 ${milestone.line} 行：里程碑「${milestone.id}」標了未開始，裡面已經有開工或完成的功能：改成進行中`);
    }
  }
  return { title, milestones, groups, problems };
}

/** 一項功能的完成度，寫成分數 [分子, 分母]；構想與擱置不算，回傳 null。 */
export function featureValue(feature) {
  if (!COUNTED.has(feature.status)) return null;
  if (feature.status === '已完成') return [1, 1];
  if (feature.status === '進行中' && feature.progress) return [feature.progress.done, feature.progress.total];
  return [0, 1];
}

/**
 * 一組功能的完成度：{ percent（整數，沒有算進度的功能時是 null）, counted, done }。
 * 分數用整數通分相加、最後才除再無條件捨去：浮點數在剛好整除時會少 1（例如 50 項完成 29 項算成 57）。
 */
export function progressOf(features) {
  const values = features.map(featureValue).filter((value) => value !== null);
  let [numerator, denominator] = [0n, 1n];
  for (const [done, total] of values) {
    numerator = numerator * BigInt(total) + BigInt(done) * denominator;
    denominator *= BigInt(total);
  }
  return {
    percent: values.length ? Number((numerator * 100n) / (denominator * BigInt(values.length))) : null,
    counted: values.length,
    done: features.filter((feature) => feature.status === '已完成').length,
  };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/**
 * 說明欄的行內 Markdown：`程式碼`、**粗體**、[文字](連結)；其他一律當文字。
 * 連結：http、https 照用；相對路徑以功能地圖所在的資料夾為基準，接到 repoUrl 後面；沒有 repoUrl 或其他寫法（javascript: 這類）只顯示文字。
 */
export function inline(text, { repoUrl = '', sourceDir = '' } = {}) {
  const out = [];
  const pattern = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^()\s]+)\)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    out.push(escapeHtml(text.slice(last, match.index)));
    last = match.index + match[0].length;
    if (match[1] !== undefined) out.push(`<code>${escapeHtml(match[1])}</code>`);
    else if (match[2] !== undefined) out.push(`<strong>${escapeHtml(match[2])}</strong>`);
    else {
      const href = linkTarget(match[4], { repoUrl, sourceDir });
      out.push(href ? `<a href="${escapeHtml(href)}">${escapeHtml(match[3])}</a>` : escapeHtml(match[3]));
    }
  }
  out.push(escapeHtml(text.slice(last)));
  return out.join('');
}

function linkTarget(target, { repoUrl, sourceDir }) {
  if (/^https?:\/\/[^\s]+$/i.test(target)) return target;
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//') || !repoUrl) return '';
  if (target.startsWith('#')) return '';
  const hash = target.indexOf('#');
  const [path, anchor] = hash === -1 ? [target, ''] : [target.slice(0, hash), target.slice(hash)];
  const joined = posix.normalize(posix.join(sourceDir, path));
  if (joined === '..' || joined.startsWith('../')) return '';
  return `${repoUrl.replace(/\/+$/, '')}/${joined.split('/').map(encodeURIComponent).join('/')}${anchor ? `#${encodeURIComponent(anchor.slice(1))}` : ''}`;
}

const STATUS_CLASS = { 已完成: 'done', 進行中: 'doing', 未開始: 'todo', 構想: 'idea', 擱置: 'hold' };

/** 進度條：用 SVG 的屬性畫寬度，不用 style 屬性（網頁的 CSP 不准行內的 style 屬性）。 */
function bar(percent) {
  const width = percent ?? 0;
  return `<svg class="bar" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true"><rect class="bar-bg" width="100" height="4" rx="2"/><rect class="bar-fg" width="${width}" height="4" rx="2"/></svg>`;
}

const percentText = (percent) => (percent === null ? '—' : `${percent}%`);

/** 說明超過這個字數就收起來：只顯示開頭，點了才展開全文（連結、程式碼的標記不算字數）。 */
export const LONG_NOTE = 120;
const PREVIEW = 50;
const plainText = (text) => text.replace(/\[([^\]]+)\]\([^()\s]+\)/g, '$1').replace(/[`*]/g, '');

function featureItem(feature, group, options) {
  const progress = feature.progress ? `<span class="steps">${feature.progress.done}/${feature.progress.total}</span>` : '';
  const milestone = feature.milestone ? `<span class="ms">${escapeHtml(feature.milestone)}</span>` : '';
  const plain = [...plainText(feature.note)];
  const note = !feature.note ? ''
    : plain.length > LONG_NOTE ? `<details class="note-more"><summary><span class="preview">${escapeHtml(plain.slice(0, PREVIEW).join(''))}…（展開）</span><span class="less">收起</span></summary><div class="note">${inline(feature.note, options)}</div></details>`
    : `<div class="note">${inline(feature.note, options)}</div>`;
  const where = group ? `<span class="group-tag">${escapeHtml(group)}</span>` : '';
  return `<li class="feature" data-status="${STATUS_CLASS[feature.status] ?? 'todo'}"><div class="row"><span class="chip ${STATUS_CLASS[feature.status] ?? 'todo'}">${escapeHtml(feature.status)}</span><span class="name">${escapeHtml(feature.name)}</span>${progress}${milestone}${where}</div>${note}</li>`;
}

/**
 * 一串功能：沒完成的直接列出；已完成的收進「已完成 N 項」，點了才展開（篩選「已完成」時自動展開）。
 * items：[{ feature, group }]，group 是要標在旁邊的群組名稱（同一群組裡的列表給空字串）。
 */
function featureList(items, options) {
  const render = (list) => `<ul>${list.map(({ feature, group }) => featureItem(feature, group, options)).join('')}</ul>`;
  const open = items.filter(({ feature }) => feature.status !== '已完成');
  const done = items.filter(({ feature }) => feature.status === '已完成');
  return `${open.length ? render(open) : ''}${done.length ? `<details class="done-list"><summary>已完成 ${done.length} 項</summary>${render(done)}</details>` : ''}`;
}

const STYLE = `
:root{--bg:#f7f7f5;--card:#fff;--text:#1d1d1f;--muted:#6b6b70;--line:#e3e3e0;--accent:#2f6fde;--done:#1f8a4c;--doing:#2f6fde;--todo:#8a8a8f;--idea:#a05ad6;--hold:#b4781e;--barbg:#e6e6e3}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1d1d20;--text:#ececef;--muted:#9a9aa2;--line:#2e2e33;--accent:#6c9bff;--done:#45c27a;--doing:#6c9bff;--todo:#8d8d95;--idea:#c48bf0;--hold:#e0a64a;--barbg:#2e2e33}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang TC","Microsoft JhengHei",sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}
h1{font-size:26px;margin:0 0 4px}
h2{font-size:19px;margin:36px 0 12px}
.meta{color:var(--muted);font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:16px}
.big{font-size:30px;font-weight:650;font-variant-numeric:tabular-nums}
.label{color:var(--muted);font-size:13px}
.bar{display:block;width:100%;height:8px;margin:8px 0 2px}
.bar-bg{fill:var(--barbg)}.bar-fg{fill:var(--accent)}
.milestones{display:grid;gap:12px}
.ms-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px}
.ms-id{font-weight:650;color:var(--accent)}
.ms-name{font-weight:650;font-size:17px}
.ms-pct{margin-left:auto;font-variant-numeric:tabular-nums;font-weight:600}
.goal{color:var(--muted);margin:4px 0 0}
details{margin-top:8px}summary{cursor:pointer;color:var(--muted);font-size:14px}
ul{list-style:none;margin:8px 0 0;padding:0}
.feature{padding:7px 0;border-top:1px solid var(--line)}
.feature:first-child{border-top:0}
.row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px}
.name{font-weight:500}
.note{color:var(--muted);font-size:13px;margin-top:2px}
.chip{font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}
.chip.done{color:var(--done)}.chip.doing{color:var(--doing)}.chip.todo{color:var(--todo)}.chip.idea{color:var(--idea)}.chip.hold{color:var(--hold)}
.steps,.ms,.group-tag{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.ms{border:1px solid var(--line);border-radius:6px;padding:0 6px}
.groups{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:12px}
.group-head{display:flex;align-items:baseline;gap:8px}
.group-name{font-weight:650;font-size:16px}
.group-pct{margin-left:auto;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.desc{color:var(--muted);font-size:13px;margin:2px 0 0}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 12px}
.filters button{font:inherit;font-size:13px;padding:4px 12px;border-radius:999px;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
.filters button[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
.hidden{display:none}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 6px;border-top:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:500;border-top:0}
.table-wrap{overflow-x:auto}
a{color:var(--accent)}
code{font-size:13px;background:var(--barbg);padding:0 4px;border-radius:4px}
footer{margin-top:40px;color:var(--muted);font-size:12px}
.done-list{margin-top:6px;border-top:1px solid var(--line);padding-top:6px}
.done-list>summary{color:var(--done)}
.note-more{margin-top:2px}.note-more>summary{font-size:13px}
.note-more[open] .preview,.note-more:not([open]) .less{display:none}
.layers{display:grid;gap:0}
.layer.not-module{border-style:dashed;background:transparent}
.layer-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 8px}
.layer-name{font-weight:650;font-size:16px}
.layer-count{margin-left:auto;color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums}
.where{color:var(--muted)}
.arrow{text-align:center;color:var(--muted);font-size:13px;line-height:1;padding:4px 0}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,150px),1fr));gap:8px;margin-top:10px}
.tile{border:1px solid var(--line);border-radius:10px;padding:8px 10px;background:var(--card)}
.tile-name{font-weight:600}
.tile-line{color:var(--muted);font-size:13px;margin-top:2px;overflow-wrap:anywhere}
@media (max-width:600px){.tile-desc{display:none}}
`;

// 只做狀態的篩選；選「已完成」時展開收起來的已完成項目。沒有 JavaScript 時篩選按鈕沒作用，已完成的照樣點開看。
const SCRIPT = `
(() => {
  const buttons = [...document.querySelectorAll('.filters button')];
  for (const button of buttons) {
    button.addEventListener('click', () => {
      for (const other of buttons) other.setAttribute('aria-pressed', String(other === button));
      const want = button.dataset.filter;
      for (const item of document.querySelectorAll('#map .feature')) item.classList.toggle('hidden', want !== 'all' && item.dataset.status !== want);
      for (const list of document.querySelectorAll('#map .done-list')) {
        list.open = want === 'done';
        list.classList.toggle('hidden', want !== 'all' && want !== 'done');
      }
      for (const card of document.querySelectorAll('#map .group')) card.classList.toggle('hidden', !card.querySelector('.feature:not(.hidden)'));
    });
  }
})();
`;

const hash = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

/**
 * 整頁 HTML。map：parseFeatureMap 的結果；work：正在做的工作（{ title, status, next, who }，可以是空的）；
 * builtAt：產生的時間（ISO 字串）；commit：產生自哪個 commit（可以是空的）。
 */
export function renderPage(map, { work = [], modules = [], live = null, builtAt = '', commit = '', repoUrl = '', sourceDir = '', icon = false } = {}) {
  const options = { repoUrl, sourceDir };
  const all = map.groups.flatMap((group) => group.features.map((feature) => ({ feature, group: group.name })));
  const overall = progressOf(all.map(({ feature }) => feature));
  const counts = Object.fromEntries(STATUSES.map((status) => [status, all.filter(({ feature }) => feature.status === status).length]));

  const summary = `<section class="summary">
<div class="card"><div class="label">已談定功能的完成度</div><div class="big">${percentText(overall.percent)}</div>${bar(overall.percent)}<div class="label">${overall.done} / ${overall.counted} 項完成</div></div>
${STATUSES.map((status) => `<div class="card"><div class="label"><span class="chip ${STATUS_CLASS[status]}">${status}</span></div><div class="big">${counts[status]}</div></div>`).join('\n')}
</section>`;

  const milestoneCards = map.milestones.map((milestone) => {
    const items = all.filter(({ feature }) => feature.milestone === milestone.id);
    const progress = progressOf(items.map(({ feature }) => feature));
    const link = milestone.link ? `<div class="note">${inline(milestone.link, options)}</div>` : '';
    const list = items.length
      ? `<details${milestone.status === '進行中' ? ' open' : ''}><summary>${items.length} 項功能，完成 ${progress.done} 項</summary>${featureList(items, options)}</details>`
      : '<p class="goal">還沒有排進來的功能</p>';
    return `<article class="card"><div class="ms-head"><span class="ms-id">${escapeHtml(milestone.id)}</span><span class="ms-name">${escapeHtml(milestone.name)}</span><span class="chip ${STATUS_CLASS[milestone.status]}">${escapeHtml(milestone.status)}</span><span class="ms-pct">${percentText(progress.percent)}</span></div>${bar(progress.percent)}<p class="goal">完成的樣子：${inline(milestone.goal, options)}</p>${link}${list}</article>`;
  }).join('\n');
  const unscheduled = all.filter(({ feature }) => !feature.milestone);
  const later = unscheduled.length
    ? `<article class="card"><div class="ms-head"><span class="ms-name">還沒排進里程碑</span></div><details><summary>${unscheduled.length} 項</summary>${featureList(unscheduled, options)}</details></article>`
    : '';

  const groupCards = map.groups.map((group) => {
    const progress = progressOf(group.features);
    const description = group.description ? `<p class="desc">${inline(group.description, options)}</p>` : '';
    return `<article class="card group"><div class="group-head"><span class="group-name">${escapeHtml(group.name)}</span><span class="group-pct">${percentText(progress.percent)}</span></div>${bar(progress.percent)}${description}${featureList(group.features.map((feature) => ({ feature, group: '' })), options)}</article>`;
  }).join('\n');

  const workSection = work.length
    ? `<h2>正在做的工作</h2><div class="card table-wrap"><table><thead><tr><th>工作</th><th>狀態</th><th>下一步</th><th>等誰</th></tr></thead><tbody>${work.map((entry) => `<tr><td>${inline(entry.title, options)}</td><td>${escapeHtml(entry.status)}</td><td>${inline(entry.next, options)}</td><td>${escapeHtml(entry.who)}</td></tr>`).join('')}</tbody></table></div>`
    : '';

  const moduleSection = modules.length ? renderModuleMap(modules) : '';
  const liveSection = live ? renderLive(live, { repoUrl, builtAt }) : '';

  const filters = `<div class="filters" role="group" aria-label="依狀態篩選"><button type="button" data-filter="all" aria-pressed="true">全部</button>${STATUSES.map((status) => `<button type="button" data-filter="${STATUS_CLASS[status]}" aria-pressed="false">${status}</button>`).join('')}</div>`;
  const csp = `default-src 'none'; style-src ${hash(STYLE)}; script-src ${hash(SCRIPT)}; img-src ${icon ? "'self'" : "'none'"}; base-uri 'none'; form-action 'none'`;
  const footer = [builtAt && `產生於 ${escapeHtml(builtAt)}`, commit && `commit ${escapeHtml(commit.slice(0, 7))}`].filter(Boolean).join('｜');

  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(map.title)}：專案總覽</title>
${icon ? '<link rel="icon" type="image/svg+xml" href="favicon.svg">\n' : ''}<style>${STYLE}</style>
</head>
<body>
<main>
<h1>${escapeHtml(map.title)}：專案總覽</h1>
<div class="meta">進度由功能的狀態算出：已完成算 1，進行中算「完成的步數 / 全部的步數」（沒寫步數算 0），未開始算 0；構想與擱置不算。</div>
${summary}
<h2>路線圖</h2>
<div class="milestones">
${milestoneCards}
${later}
</div>
${workSection}
${liveSection}
${moduleSection}
<h2>功能地圖</h2>
${filters}
<div class="groups" id="map">
${groupCards}
</div>
<footer>${footer}</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/**
 * 模組地圖一節。layers：由上到下的層（tools/module-map.mjs 的 collectModuleMap），
 * 每層 { title, where, module, note, items: [{ name, path, description, runsOn, offers, needs, uses }] }；文字一律跳脫。
 * 不是模組的層（外殼、核心、共用底層）畫虛線框。
 */
export function renderModuleMap(layers) {
  const line = (label, list) => (list?.length ? `<div class="tile-line">${label}：${escapeHtml(list.join('、'))}</div>` : '');
  const tile = (item) => `<li class="tile"><div class="tile-name">${escapeHtml(item.name)}</div><div class="tile-line"><code>${escapeHtml(item.path)}</code>${item.runsOn?.length ? `｜${escapeHtml(item.runsOn.join('、'))}` : ''}</div>${line('提供', item.offers)}${line('要的資料', item.needs)}${line('用到', item.uses)}${item.description ? `<div class="tile-line tile-desc">${escapeHtml(item.description)}</div>` : ''}</li>`;
  const count = layers.filter((layer) => layer.module).reduce((sum, layer) => sum + layer.items.length, 0);
  const cards = layers.map((layer) => {
    const where = layer.where ? `<span class="chip where">${escapeHtml(layer.where)}</span>` : '';
    const tag = layer.module ? '' : '<span class="chip where">不是模組</span>';
    const note = layer.note ? `<p class="desc">${escapeHtml(layer.note)}</p>` : '';
    return `<section class="card layer${layer.module ? '' : ' not-module'}"><div class="layer-head"><span class="layer-name">${escapeHtml(layer.title)}</span>${where}${tag}<span class="layer-count">${layer.items.length} 個</span></div>${note}<ul class="tiles">${layer.items.map(tile).join('')}</ul></section>`;
  });
  return `<h2>模組地圖</h2>
<p class="meta">每次合併時從各模組的說明書自動產生，共 ${count} 個模組。由上到下：使用者看到的畫面在最上面，資料來源在最下面；虛線框的不是模組。</p>
<div class="layers" id="modules">
${cards.join('\n<div class="arrow" aria-hidden="true">⇅</div>\n')}
</div>`;
}

/** 產生的時間（ISO）→ 台北時間的「YYYY-MM-DD HH:MM」。 */
const taipeiTime = (iso) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', dateStyle: 'short', timeStyle: 'short' }).format(date);
};

/**
 * 「進行中的 PR 與待辦」一節。live：liveState 的結果 { prs: [{ number, title, branch, draft }], others, due: [{ line, summary, reason }], decision, error }。
 * 網頁是公開的：PR 只有 repo 擁有者開的，只放編號、標題、分支，不放說明（交接單）；文字一律跳脫。
 * repoUrl 是 …/<owner>/<repo>/blob/<分支>：PR 與 backlog 的連結從它推，沒有就只放文字。
 */
export function renderLive(live, { repoUrl = '', builtAt = '' } = {}) {
  const base = /^(https:\/\/[^\s@]+?\/[^/\s@]+\/[^/\s@]+)\/blob\/[^\s@]+$/.exec(repoUrl);
  const prLink = (number) => (base ? `<a href="${escapeHtml(`${base[1]}/pull/${number}`)}">#${number}</a>` : `#${number}`);
  const debtLink = (line) => (repoUrl ? `<a href="${escapeHtml(`${repoUrl}/docs/backlog.md?plain=1#L${line}`)}">第 ${line} 行</a>` : `第 ${line} 行`);
  const when = taipeiTime(builtAt);
  const head = `<h2>進行中的 PR 與待辦</h2>
<p class="meta">${when ? `這一版是 ${escapeHtml(when)}（台北）的資料。` : ''}和 AI 開工時看的開場摘要（<code>node tools/in-flight.mjs</code>）是同一份資料；PR 只列 repo 擁有者開的。</p>`;
  // 查不到 PR 時只有 PR 與決定編號換成一句；技術債是讀 repo 裡的 backlog，照印。
  const rows = live.prs.map((pr) => `<tr><td>${prLink(Number(pr.number))}</td><td>${escapeHtml(pr.title)}${pr.draft ? ' <span class="chip todo">草稿</span>' : ''}</td><td><code>${escapeHtml(pr.branch || '—')}</code></td></tr>`).join('');
  const prs = live.error ? '<div class="card"><p class="goal">這次沒查到開著的 PR，下次重建再查。</p></div>' : live.prs.length
    ? `<div class="card table-wrap"><table><thead><tr><th>PR</th><th>標題</th><th>分支</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : '<div class="card"><p class="goal">沒有開著的 PR</p></div>';
  const others = live.others ? `<p class="meta">另有 ${Number(live.others)} 個別人開的 PR 沒列。</p>` : '';
  const due = live.due.length
    ? `<details><summary>到期的技術債 ${live.due.length} 列</summary><ul>${live.due.map((row) => `<li>${debtLink(Number(row.line))}：${escapeHtml(row.summary)}${row.reason === '到期' ? '' : `（${escapeHtml(row.reason)}）`}</li>`).join('')}</ul></details>`
    : '<p class="goal">沒有到期的技術債</p>';
  // 有 PR 沒查完時開場摘要那句是「照上面的說明補齊再跑」，網頁上沒有上面的說明，改成一句。
  const decision = live.error ? '' : `<p class="goal">${live.decisionOk === false ? '決定編號：這次沒算完，下次重建再算。' : escapeHtml(live.decision)}</p>`;
  return `${head}${prs}${others}<div class="card">${due}${decision}</div>`;
}

/**
 * --live 的資料：旁邊的 in-flight.mjs 收集開著的 PR 與決定編號、tech-debt.mjs 找到期的技術債；任何一支沒有就回傳 null（沒有這一節）。
 * 查不到 PR 時回傳 { error }，網頁照樣產生。
 */
async function liveState(root, today) {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..');
  const inFlight = join(dir, 'in-flight.mjs');
  const techDebt = join(dir, 'tech-debt.mjs');
  if (!existsSync(inFlight) || !existsSync(techDebt)) return null;
  const { collectPulls } = await import(pathToFileURL(inFlight).href);
  const { dueRows, readerAt } = await import(pathToFileURL(techDebt).href);
  const io = readerAt(root);
  const backlog = io.read('docs/backlog.md');
  const due = backlog === undefined ? [] : dueRows(backlog, { read: io.read, today });
  const found = collectPulls({ root });
  if (found.error) console.error(`進行中的 PR：${found.error}`);
  return liveFrom(found, due);
}

/** collectPulls 的結果 → 網頁要的：只留 repo 擁有者開的 PR 的編號、標題、分支、是不是草稿；別人開的只算個數；說明（交接單）不帶。 */
export function liveFrom(found, due) {
  if (found.error) return { error: true, prs: [], others: 0, due, decision: '' };
  const mine = found.prs.filter((pr) => pr.mine);
  return {
    prs: mine.map((pr) => ({ number: pr.number, title: pr.title, branch: pr.branch, draft: pr.draft })),
    others: found.prs.length - mine.length,
    due,
    decision: found.decision.text,
    decisionOk: found.decision.ok,
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} 後面要接一個值`);
  return value;
}

/**
 * 讀旁邊的 status-board.mjs 拿正在做的工作（〈現在在哪裡〉那幾列）；沒有就回傳空的。
 * 狀態行裡的相對連結是從入口的資料夾出發的，換成從功能地圖的資料夾出發。
 */
async function ongoingWork(root, sourceDir) {
  const board = join(dirname(fileURLToPath(import.meta.url)), '..', 'status-board.mjs');
  if (!existsSync(board)) return [];
  const { parseEntry, rebaseLinks, SOURCES } = await import(pathToFileURL(board).href);
  const work = [];
  for (const dir of SOURCES) {
    const full = join(root, dir);
    if (!existsSync(full)) continue;
    for (const name of readdirSync(full).sort()) {
      if (!name.endsWith('.md') || name === 'README.md') continue;
      const entry = parseEntry(readFileSync(join(full, name), 'utf8'));
      if (entry.error || entry.done || entry.status === '等觸發點') continue;
      const fromDir = posix.relative(sourceDir, dir);
      work.push({ ...entry, title: rebaseLinks(entry.title, fromDir), next: rebaseLinks(entry.next, fromDir) });
    }
  }
  return work;
}

/** 讀旁邊的 module-map.mjs 拿模組地圖：{ layers, problems }；沒有那支就是空的。 */
async function moduleMap(root) {
  const tool = join(dirname(fileURLToPath(import.meta.url)), '..', 'module-map.mjs');
  if (!existsSync(tool)) return { layers: [], problems: [] };
  const { collectModuleMap } = await import(pathToFileURL(tool).href);
  return collectModuleMap(root);
}

export async function main(args, root, env = process.env) {
  const known = new Set(['--source', '--out', '--repo-url', '--icon', '--check', '--live']);
  for (let i = 0; i < args.length; i++) {
    if (!known.has(args[i])) {
      console.error(`不認得的參數：${args[i]}`);
      return 2;
    }
    if (args[i] !== '--check' && args[i] !== '--live') i++;
  }
  let source, out, repoUrl, icon;
  try {
    source = option(args, '--source') ?? 'docs/feature-map.md';
    out = option(args, '--out') ?? 'dist/project-dashboard';
    repoUrl = option(args, '--repo-url');
    icon = option(args, '--icon');
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const sourcePath = resolve(root, source);
  // 連結從功能地圖在 repo 裡的位置算：絕對路徑或 repo 外面的檔會把本機的路徑帶進網頁，直接拒絕。
  const inRepo = relative(root, sourcePath).split('\\').join('/');
  if (!inRepo || isAbsolute(inRepo) || inRepo === '..' || inRepo.startsWith('../')) {
    console.error('--source 要是 repo 裡的檔，用相對於 repo 根目錄的路徑');
    return 2;
  }
  // 圖示也只收 repo 裡的 .svg：網頁是公開的，不從 repo 外面拿檔。
  const iconPath = icon === undefined ? undefined : resolve(root, icon);
  if (iconPath !== undefined) {
    const iconInRepo = relative(root, iconPath).split('\\').join('/');
    if (!iconInRepo || isAbsolute(iconInRepo) || iconInRepo === '..' || iconInRepo.startsWith('../') || !iconInRepo.endsWith('.svg')) {
      console.error('--icon 要是 repo 裡的 .svg 檔，用相對於 repo 根目錄的路徑');
      return 2;
    }
    if (!existsSync(iconPath)) {
      console.error(`找不到圖示：${icon}`);
      return 1;
    }
  }
  if (!existsSync(sourcePath)) {
    console.error(`找不到功能地圖：${source}`);
    return 1;
  }
  const map = parseFeatureMap(readFileSync(sourcePath, 'utf8'));
  if (map.problems.length) {
    console.error(`${source} 有 ${map.problems.length} 個格式問題：\n${map.problems.join('\n')}`);
    return 1;
  }
  const modules = await moduleMap(root);
  if (modules.problems.length) {
    console.error(`模組地圖有 ${modules.problems.length} 個問題：\n${modules.problems.join('\n')}`);
    return 1;
  }
  if (args.includes('--check')) return 0;

  const fromEnv = repoUrl === undefined && Boolean(env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY);
  // 分支名稱可以有 @、# 這類字元：逐段編碼，連結才連得對，也不會被當成帶帳號的網址。
  const ref = (env.GITHUB_REF_NAME || 'main').split('/').map(encodeURIComponent).join('/');
  if (fromEnv) repoUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/blob/${ref}`;
  if (repoUrl !== undefined && !/^https:\/\/[^\s@]+$/.test(repoUrl)) {
    console.error(fromEnv
      ? 'GITHUB_SERVER_URL、GITHUB_REPOSITORY、GITHUB_REF_NAME 組出來的網址要是 https 開頭、不含帳號（@）'
      : '--repo-url 要是 https 開頭、不含帳號（@）的網址');
    return 2;
  }
  const commit = /^[0-9a-f]{7,64}$/.test(env.GITHUB_SHA ?? '') ? env.GITHUB_SHA : '';
  const sourceDir = posix.dirname(inRepo);
  const work = await ongoingWork(root, sourceDir);
  const now = new Date();
  let live = null;
  if (args.includes('--live')) {
    // 這一節出任何錯都不能讓整頁不產生（合併後的重建也帶 --live）：印一行原因，那一節寫「這次沒查到」。
    try {
      live = await liveState(root, taipeiTime(now.toISOString()).slice(0, 10));
    } catch (error) {
      console.error(`進行中的 PR 與待辦：${String(error?.message ?? error).slice(0, 300)}`);
      live = { error: true, prs: [], others: 0, due: [], decision: '' };
    }
  }
  const html = renderPage(map, {
    work,
    modules: modules.layers,
    live,
    builtAt: now.toISOString().replace(/\.\d+Z$/, 'Z'),
    commit,
    repoUrl: repoUrl ?? '',
    sourceDir,
    icon: iconPath !== undefined,
  });
  const outDir = resolve(root, out);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'index.html'), html);
  if (iconPath !== undefined) copyFileSync(iconPath, join(outDir, 'favicon.svg'));
  console.log(`已產生 ${posix.join(out.split('\\').join('/'), 'index.html')}`);
  return 0;
}

function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  // 在 repo 裡的哪個資料夾執行都一樣：路徑都從 repo 的根目錄算。
  let root = process.cwd();
  try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* 不在 git 裡：用目前的資料夾 */ }
  // 不用最上層的 await：--live 載入的 tech-debt.mjs 經 feature-map-sync.mjs 回頭 import 這支，這支還沒跑完就會互等、卡死。
  main(process.argv.slice(2), root).then((code) => { process.exitCode = code; }, (error) => { console.error(error); process.exitCode = 1; });
}
