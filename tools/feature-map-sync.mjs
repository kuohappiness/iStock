// 功能地圖同步檢查：功能地圖（docs/feature-map.md）的狀態和管它的規格對得上，對不上 exit 1（給 CI）。
// 用法：node tools/feature-map-sync.mjs
//
// 「管這列的規格」是說明欄開頭的連結（里程碑的表是〈入口〉欄），連到 docs/tasks/、docs/plans/ 第一層的入口，
// 或入口裡的一節（錨點照 GitHub 的寫法）。規格的狀態：
//   - 連到整份入口：入口的狀態行（tools/status-board.mjs 讀的那一行）。
//   - 連到一節：那一節標題下第一個非空行，寫「狀態：<值>」，後面可以接「｜<補充>」（例如 PR 編號）。值和入口的一樣。
// 比對：
//   - 規格已合併 → 那一列要是「已完成」。
//   - 規格已結案（含「已結案 → <下一站>」）→ 「已完成」或「擱置」（結案可能是不做了）。
//   - 規格還沒結束（規劃中、討論中、實作中、待審、等觸發點、暫停）→ 那一列不能是「已完成」。
// 排進里程碑、狀態是進行中或已完成的功能，說明欄一定要以這種連結開頭：開工與做完的功能都有一份規格管著，
// 合併時忘了改功能地圖（或反過來）CI 就擋下。其他列有這種連結時也照樣比對；連到別的地方（決定、backlog）的不算。
// 連到的檔或那一節找不到也算錯。
// 進度：連到整份入口、有寫進度（例如 5/7）的列，入口裡有任何一節寫了狀態行時，進度要等於「已合併或已結案的節數/寫了狀態的節數」。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFeatureMap } from './project-dashboard/build.mjs';
import { SOURCES, parseEntry } from './status-board.mjs';

export const FEATURE_MAP = 'docs/feature-map.md';
const ONGOING = ['規劃中', '討論中', '實作中', '待審', '等觸發點'];
const NEEDS_SPEC = new Set(['進行中', '已完成']);

/** 狀態值分三類：merged（已合併）、closed（已結案）、ongoing（還沒結束）；不認得的回傳 null。 */
export function statusKind(status) {
  if (status === '已合併') return 'merged';
  if (status === '已結案' || /^已結案 → \S/.test(status)) return 'closed';
  if (ONGOING.includes(status) || /^暫停（.+）$/.test(status)) return 'ongoing';
  return null;
}

/** 功能地圖這一列的狀態和規格的狀態合不合：合的時候回傳 null，不合時回傳要改成什麼。 */
export function mismatch(rowStatus, kind) {
  if (kind === 'merged') return rowStatus === '已完成' ? null : '規格已合併，這一列要改成「已完成」';
  if (kind === 'closed') return rowStatus === '已完成' || rowStatus === '擱置' ? null : '規格已結案，這一列要改成「已完成」或「擱置」';
  return rowStatus === '已完成' ? '規格還沒結束，這一列不能是「已完成」：先把規格的狀態改成已合併' : null;
}

/** GitHub 的標題錨點：小寫、去掉標點（保留字母、數字、底線、空白與連字號）、空白換成連字號。 */
export function slug(heading) {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

/** 一份 Markdown 的標題，照順序：{ anchor, level, next }，next 是標題下第一個非空行（下一行就是標題時是空字串）。 */
function headings(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const found = [];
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
    const match = /^ {0,3}(#{1,6}) +(.+?)\s*#*\s*$/.exec(lines[i]);
    if (!match) continue;
    const base = slug(match[2]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    let next = '';
    for (let j = i + 1; j < lines.length && !next; j++) next = lines[j].trim();
    found.push({ anchor: count ? `${base}-${count}` : base, level: match[1].length, next: /^#{1,6} /.test(next) ? '' : next });
  }
  return found;
}

/** 錨點 → 標題下第一個非空行（沒有就是空字串）。重複的錨點照 GitHub 加 -1、-2；程式碼區塊裡的不算。 */
export function sections(text) {
  return new Map(headings(text).map(({ anchor, next }) => [anchor, next]));
}

/** 一節的狀態行裡的狀態值；不是狀態行就是 null。 */
function sectionStatus(line) {
  return line.startsWith('狀態：') ? line.slice('狀態：'.length).split('｜')[0].trim() : null;
}

/** 入口裡寫了狀態行的各節（一級標題以外）：{ done, total }，done 是已合併或已結案的；沒有任何一節寫時是 null。 */
export function segmentProgress(text) {
  const kinds = headings(text).filter(({ level }) => level > 1).map(({ next }) => statusKind(sectionStatus(next) ?? '')).filter(Boolean);
  return kinds.length ? { done: kinds.filter((kind) => kind !== 'ongoing').length, total: kinds.length } : null;
}

/** 說明欄（或入口欄）開頭的連結，連到 docs/tasks/、docs/plans/ 第一層的入口時，回傳 { file, anchor }；不是就回傳 null。 */
export function governingLink(cell) {
  const target = /^\[[^\]]*\]\(<?([^()\s<>]+)>?\)/.exec(cell.trim())?.[1];
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) return null;
  const hash = target.indexOf('#');
  const [path, anchor] = hash === -1 ? [target, ''] : [target.slice(0, hash), target.slice(hash + 1)];
  const file = posix.normalize(posix.join(posix.dirname(FEATURE_MAP), path));
  if (!file.endsWith('.md') || posix.basename(file) === 'README.md' || !SOURCES.includes(posix.dirname(file))) return null;
  let decoded = anchor;
  try { decoded = decodeURIComponent(anchor); } catch { /* 不是合法的百分比編碼就照原樣比 */ }
  return { file, anchor: decoded };
}

/** 規格的狀態：{ status } 或 { error }。read(path) 讀檔，讀不到時是 undefined。 */
export function specStatus({ file, anchor }, read) {
  const text = read(file);
  if (text === undefined) return { error: `連到的 ${file} 不存在` };
  if (!anchor) {
    const entry = parseEntry(text);
    return entry.error ? { error: `${file} 的狀態行：${entry.error}` } : { status: entry.status };
  }
  const line = sections(text).get(anchor);
  if (line === undefined) return { error: `${file} 裡找不到 #${anchor} 這一節` };
  const status = sectionStatus(line);
  if (status === null) return { error: `${file}#${anchor} 的標題下第一個非空行要是「狀態：<值>」` };
  if (!statusKind(status)) return { error: `${file}#${anchor} 的狀態「${status}」不認得：用入口狀態行的值（實作中、已合併、已結案…）` };
  return { status };
}

/** 比對整份功能地圖，回傳問題的清單（空的就是對得上）。 */
export function check(mapText, read) {
  const map = parseFeatureMap(mapText);
  if (map.problems.length) return map.problems.map((problem) => `功能地圖的格式：${problem}（先跑 node tools/project-dashboard/build.mjs --check）`);
  const problems = [];
  const compare = (line, label, rowStatus, cell, progress = null) => {
    const link = governingLink(cell);
    if (!link) return false;
    if (progress && !link.anchor) {
      const counted = segmentProgress(read(link.file) ?? '');
      if (counted && (counted.done !== progress.done || counted.total !== progress.total)) {
        problems.push(`第 ${line} 行「${label}」的進度是 ${progress.done}/${progress.total}，${link.file} 寫了狀態的 ${counted.total} 段裡已合併 ${counted.done} 段：改成 ${counted.done}/${counted.total}`);
      }
    }
    const spec = specStatus(link, read);
    if (spec.error) problems.push(`第 ${line} 行「${label}」：${spec.error}`);
    else {
      const wrong = mismatch(rowStatus, statusKind(spec.status));
      if (wrong) problems.push(`第 ${line} 行「${label}」是「${rowStatus}」，${link.file}${link.anchor ? `#${link.anchor}` : ''} 是「${spec.status}」：${wrong}`);
    }
    return true;
  };
  for (const milestone of map.milestones) compare(milestone.line, milestone.id, milestone.status, milestone.link);
  for (const group of map.groups) {
    for (const feature of group.features) {
      const linked = compare(feature.line, feature.name, feature.status, feature.note, feature.progress);
      if (!linked && feature.milestone && NEEDS_SPEC.has(feature.status)) {
        problems.push(`第 ${feature.line} 行「${feature.name}」排進 ${feature.milestone}、是「${feature.status}」：說明欄要以連到管它的規格的連結開頭（docs/tasks/ 或 docs/plans/ 的入口，或入口裡的一節）`);
      }
    }
  }
  return problems;
}

export function main(root = process.cwd()) {
  const read = (path) => { try { return readFileSync(join(root, path), 'utf8'); } catch { return undefined; } };
  const text = read(FEATURE_MAP);
  if (text === undefined) {
    console.error(`找不到 ${FEATURE_MAP}`);
    return 1;
  }
  const problems = check(text, read);
  if (problems.length) {
    console.error(`功能地圖和規格的狀態對不上，${problems.length} 個：\n${problems.join('\n')}`);
    return 1;
  }
  console.log('功能地圖和規格的狀態對得上');
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  process.exitCode = main(root);
}
