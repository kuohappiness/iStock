// 子文件和主文件互相連結的檢查（docs/workflow.md〈連結〉）：漏了任何一邊就 exit 1（CI 的 docs 跑）。
// 用法：
//   node tools/doc-tree.mjs --check   只檢查
//   node tools/doc-tree.mjs           檢查，再印出整棵樹
//
// 主文件是哪一份：
//   - 住所固定的照位置：docs/ 第一層、docs/agents/、兩個目錄的 README → docs/workflow.md；決定 → 決定的索引；
//     結果檔 → 同名的規格；docs/references/ 的資料夾 → 參考資料的目錄，資料夾裡其他的檔 → 那個資料夾的 README。
//   - 其他的（規格、規劃、程式資料夾裡的說明）：開頭 30 行裡「來自：」的第一個 repo 內的連結。
// 查三件事：主文件的內文連得到子文件；子文件連得到主文件（決定除外，索引列到就算）；一路往上走得到最上面的兩份（TOPS）。
// 不查的：AGENTS.md、CLAUDE.md，與 . 開頭的資料夾裡的檔（skill、PR 範本）。程式碼、HTML 註解與圖片裡的連結不算；
// 參照式連結（[名稱][代號]）不認得，這個 repo 不用。
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TOPS = ['docs/plans/product-vision.md', 'docs/workflow.md'];
const SKIP = new Set(['AGENTS.md', 'CLAUDE.md']);
const WORKFLOW = 'docs/workflow.md';
const DECISIONS = 'docs/decisions/README.md';
const REFERENCES = 'docs/references/README.md';
const HEAD_LINES = 30;
// 「來自：」可以連到這些，但它們是清單、決定或外部的事實，不當主文件。
const NOT_MAIN = /^docs\/(?:(?:backlog|feature-map|roadmap)\.md$|decisions\/|references\/|tasks\/results\/)/;
const LINK = /(!?)\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(\s*<?([^()<>\s]+)>?(?:\s+"[^"]*")?\s*\)/g;

/** 去掉程式碼區塊與行內程式碼，行數不變。 */
function prose(text) {
  let fence = '';
  return text.replace(/^﻿/, '').replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, '')).split(/\r?\n/).map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
      return '';
    }
    if (mark) { fence = mark; return ''; }
    return line.replace(/(`+)[^`]*?\1/g, '');
  });
}

/** 一段文字裡連到 repo 內哪些檔（去掉錨點、換成從 repo 最上層算的路徑）。 */
function targets(path, line) {
  const found = [];
  for (const [, image, raw] of line.matchAll(LINK)) {
    if (image || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    let target = raw.replace(/[?#].*$/, '');
    try { target = decodeURIComponent(target); } catch { /* 照原樣比 */ }
    found.push(posix.normalize(posix.join(posix.dirname(path), target)));
  }
  return found;
}

/** 照位置就知道的主文件；不是這幾類就回傳 undefined。 */
function fixedParent(path) {
  if (path === DECISIONS || path === REFERENCES || /^docs\/(agents\/)?[^/]+$/.test(path)) return WORKFLOW;
  if (path.startsWith('docs/decisions/')) return DECISIONS;
  if (path.startsWith('docs/tasks/results/')) return path.replace('/results/', '/');
  if (!path.startsWith('docs/references/')) return undefined;
  return posix.basename(path) === 'README.md' ? REFERENCES : posix.join(posix.dirname(path), 'README.md');
}

/** files 是 Map（路徑 → 內容）。回傳 { problems, parents }，parents 是 Map（子文件 → 主文件）。 */
export function check(files) {
  const docs = [...files.keys()].filter((path) => path.endsWith('.md') && !SKIP.has(path) && !path.split('/').some((part) => part.startsWith('.'))).sort();
  const lines = new Map(docs.map((path) => [path, prose(files.get(path))]));
  const links = new Map(docs.map((path) => [path, new Set(lines.get(path).flatMap((line) => targets(path, line)))]));
  const problems = [];
  const parents = new Map();
  for (const top of TOPS) if (!links.has(top)) problems.push(`找不到最上面的主文件 ${top}：改了名就一起改 tools/doc-tree.mjs 的 TOPS`);
  for (const path of docs) {
    if (TOPS.includes(path)) continue;
    let parent = fixedParent(path);
    if (!parent) {
      const from = lines.get(path).slice(0, HEAD_LINES).find((line) => line.startsWith('來自：'));
      parent = targets(path, from ?? '')[0];
      if (!parent) { problems.push(`${path}：開頭少了「來自：[主文件](相對連結)」，第一個連結要是它的主文件`); continue; }
      if (NOT_MAIN.test(parent)) { problems.push(`${path}：「來自：」的第一個連結是 ${parent}，那是紀錄、不是主文件：把主文件的連結放到最前面`); continue; }
    }
    if (parent === path) { problems.push(`${path}：主文件寫成自己`); continue; }
    if (!links.has(parent)) { problems.push(`${path}：主文件 ${parent} 不存在，或不是一份文件`); continue; }
    if (!links.get(parent).has(path)) problems.push(`${path}：主文件 ${parent} 沒有連到它。在主文件講到這件事的地方加上連結，內容不要抄過去；主文件不是這一份的話，改「來自：」的第一個連結`);
    if (parent !== DECISIONS && !links.get(path).has(parent)) problems.push(`${path}：沒有連回它的主文件 ${parent}`);
    parents.set(path, parent);
  }
  for (const path of parents.keys()) {
    const seen = new Set([path]);
    for (let at = parents.get(path); at && !TOPS.includes(at); at = parents.get(at)) {
      if (seen.has(at)) { problems.push(`${path}：一路往上繞成一圈（${[...seen].join(' → ')}），走不到 ${TOPS.join(' 或 ')}`); break; }
      seen.add(at);
    }
  }
  return { problems, parents };
}

/** 整棵樹，一行一份。決定太多，只寫幾條。 */
export function tree(parents) {
  const out = [];
  const walk = (path, depth) => {
    const children = [...parents].filter(([, parent]) => parent === path).map(([child]) => child);
    out.push(`${'  '.repeat(depth)}${path}${path === DECISIONS ? `（${children.length} 條決定）` : ''}`);
    if (path !== DECISIONS) for (const child of children) walk(child, depth + 1);
  };
  for (const top of TOPS) walk(top, 0);
  return out.join('\n');
}

export function main(root, args = []) {
  const unknown = args.filter((arg) => arg !== '--check');
  if (unknown.length) { console.error(`不認得的參數：${unknown.join(' ')}`); return 1; }
  const listed = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.md'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const files = new Map();
  for (const path of listed) {
    try { files.set(path, readFileSync(join(root, path), 'utf8')); } catch { /* 工作樹裡刪掉、還沒 commit 的不算 */ }
  }
  const { problems, parents } = check(files);
  if (!args.includes('--check')) console.log(tree(parents));
  if (problems.length) {
    console.error(`子文件和主文件沒有互相連好，${problems.length} 個：\n${problems.join('\n')}`);
    return 1;
  }
  console.log(`子文件都和主文件互相連好了：${parents.size} 份`);
  return 0;
}

/** 直接執行時才跑 main：經符號連結或 junction 執行時，兩邊都換成真正的路徑再比（和 tools/leak-scan.mjs 一樣）。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  process.exitCode = main(root, process.argv.slice(2));
}
