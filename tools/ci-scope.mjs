// CI 變更範圍判斷（.github/workflows/check.yml 的 scope job）：判斷這次推送是否「只改純文件」。
// 只有嚴格白名單內的一般檔案（mode 100644 / 新增或刪除 000000）異動時，才輸出 docs_only=true，讓 CI 跳過產品測試、Playwright、Windows；
// 其他任何情況（含程式、設定、skill、workflow、符號連結、可執行檔、找不到共同起點、非分支推送、空差異、git 出錯）一律失敗閉合回傳 docs_only=false（跑全套）。
//
// 為什麼分支推送要對比 merge-base(origin/main, HEAD)..HEAD 而不是 before..HEAD：
//   如果一個 PR 第 1 個 commit 改了程式、第 2 個 commit 只改文件，對比 before..HEAD 會誤判為純文件而跳過程式測試。
//   對比整個分支相對於 origin/main 的差異，就能確保分支上任何非文件改動都不會被略過。
//
// 用法：
//   node tools/ci-scope.mjs [--fetch] [--ref <ref>] [--before <sha>] [--main-ref <ref>] [--github-output <path>]
// 只用 Node 內建的模組，Node 20 以上直接跑。
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT_DOCS = new Set(['AGENTS.md', 'CLAUDE.md', 'README.md']);
const DOCS_MD = /^docs\/(?:[^/]+\/)*[^/]+\.md$/;
/** 被產品測試直接讀取的 Markdown，不能走純文件快速路徑（見 packages/model/tests/manifest.test.ts）。 */
const TESTED_DOCS = new Set(['docs/plans/core-formats.md']);
const WIN_BAD_CHAR = /[<>:"\\|?*\x00-\x1f]/;
const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])$/i;
const SHA_RE = /^[0-9a-f]{40}$/i;
const ZERO_SHA = /^0+$/;
const SAFE_MODES = new Set(['000000', '100644']);

/** 檢查單一路徑的任一段是否違反 Windows 檔名規則（保留裝置名含空白／上標、禁用字元、結尾空白或句點）；沒問題回傳 null。 */
export function windowsPathProblem(path) {
  for (const seg of String(path ?? '').split('/')) {
    if (WIN_BAD_CHAR.test(seg)) return { problem: `路徑段「${seg}」含有 Windows 禁用字元`, fix: '改用不含 <>:"\\|?* 與控制字元的檔名' };
    if (/[ .]$/.test(seg)) return { problem: `路徑段「${seg}」以空白或句點結尾，Windows 無法取出`, fix: '移除路徑段結尾的空白或句點' };
    const base = seg.split('.')[0].replace(/ +$/, '');
    if (WIN_RESERVED.test(base)) return { problem: `路徑段「${seg}」是 Windows 保留裝置名稱`, fix: '改用非 CON/PRN/AUX/NUL/COM/LPT 保留裝置名（含空白與上標數字）的名稱' };
  }
  return null;
}

/** 檢查整棵檔案樹在 Windows 上能否無衝突取出：每一段的檔名規則、檔案對檔案／目錄對目錄／檔案對目錄的大小寫衝突。 */
export function windowsTreeProblems(paths) {
  const problems = [];
  const fileLower = new Map();
  const dirLower = new Map();
  for (const path of paths) {
    const segIssue = windowsPathProblem(path);
    if (segIssue) problems.push({ path, ...segIssue });
    const segs = String(path ?? '').split('/');
    for (let i = 0; i < segs.length - 1; i++) {
      const dir = segs.slice(0, i + 1).join('/');
      const dl = dir.toLowerCase();
      const prevDir = dirLower.get(dl);
      if (prevDir && prevDir !== dir) {
        problems.push({ path, problem: `目錄 ${dir} 和 ${prevDir} 只差大小寫，在 Windows 上會互相衝突`, fix: '統一目錄名稱大小寫' });
      } else if (!prevDir) {
        dirLower.set(dl, dir);
      }
    }
    const fl = String(path ?? '').toLowerCase();
    const prevFile = fileLower.get(fl);
    if (prevFile) {
      problems.push({ path, problem: `和 ${prevFile} 只差大小寫，在 Windows 上會互相覆蓋`, fix: '合併或改用不同檔名' });
    } else {
      fileLower.set(fl, path);
    }
  }
  for (const [fl, filePath] of fileLower) {
    const dir = dirLower.get(fl);
    if (dir) {
      problems.push({ path: filePath, problem: `和目錄 ${dir} 只差大小寫，在 Windows 上無法同時取出檔案與目錄`, fix: '改用不同名稱，避免檔案與目錄名稱相撞' });
    }
  }
  return problems;
}

/** 嚴格白名單：只有 docs/ 底下的 .md（排除產品測試直讀的文件）與根目錄的 AGENTS.md、CLAUDE.md、README.md，且須符合 Windows 路徑規則。 */
export function isDocOnlyPath(path) {
  if (typeof path !== 'string' || !path) return false;
  if (path.startsWith('/') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = path.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  if (TESTED_DOCS.has(path)) return false;
  if (windowsPathProblem(path)) return false;
  return ROOT_DOCS.has(path) || DOCS_MD.test(path);
}

/** 解析 git diff --raw -z --no-renames 的輸出；格式不符合預期回傳 null（失敗閉合）。 */
export function parseRawDiff(raw) {
  if (!raw) return [];
  const tokens = raw.split('\0');
  if (tokens.at(-1) === '') tokens.pop();
  const entries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const path = tokens[i + 1];
    if (path === undefined) return null;
    const match = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta);
    if (!match) return null;
    const [, srcMode, dstMode, status] = match;
    // 加了 --no-renames 不該出現 R/C；萬一出現（佔用三個 token）直接失敗閉合。
    if (status === 'R' || status === 'C') return null;
    entries.push({ srcMode, dstMode, status, path });
  }
  return entries;
}

/** 判斷一組 raw diff 紀錄是否全部落在純文件白名單且沒有符號連結或特殊模式。 */
export function classifyEntries(entries) {
  if (!Array.isArray(entries)) return { docsOnly: false, reason: '無法解析 git diff 輸出' };
  if (entries.length === 0) return { docsOnly: false, reason: '沒有任何檔案差異（採保守跑全套）' };
  const nonDoc = [];
  const unsafeMode = [];
  for (const entry of entries) {
    if (!SAFE_MODES.has(entry.srcMode) || !SAFE_MODES.has(entry.dstMode)) {
      unsafeMode.push(`${entry.path} (${entry.srcMode}->${entry.dstMode})`);
    } else if (!isDocOnlyPath(entry.path)) {
      nonDoc.push(entry.path);
    }
  }
  if (unsafeMode.length) {
    return { docsOnly: false, reason: `包含非一般檔案模式：${unsafeMode.slice(0, 5).join('、')}` };
  }
  if (nonDoc.length) {
    return { docsOnly: false, reason: `包含白名單以外的改動（${nonDoc.length} 個）：${nonDoc.slice(0, 5).join('、')}` };
  }
  return { docsOnly: true, reason: `全部 ${entries.length} 個改動皆為純文件` };
}

/** 在指定 repo 評估這次推送是否為純文件改動；任何異常一律回傳 docsOnly: false。 */
export function evaluate({
  cwd = process.cwd(),
  ref = process.env.GITHUB_REF ?? '',
  before = process.env.GITHUB_EVENT_BEFORE ?? '',
  mainRef = 'refs/remotes/origin/main',
  fetchMain = false,
} = {}) {
  const gitRaw = (args) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
  const git = (args) => gitRaw(args).trim();

  if (!ref || !ref.startsWith('refs/heads/')) {
    return { docsOnly: false, reason: `非分支推送（ref=${ref || '空'}）` };
  }

  let base;
  if (ref === 'refs/heads/main') {
    if (!SHA_RE.test(before) || ZERO_SHA.test(before)) {
      return { docsOnly: false, reason: 'main 推送缺少有效的 before commit' };
    }
    let head;
    try {
      head = git(['rev-parse', 'HEAD']);
    } catch {
      return { docsOnly: false, reason: '讀取 HEAD 失敗' };
    }
    if (before.toLowerCase() === head.toLowerCase()) {
      return { docsOnly: false, reason: 'before 與 HEAD 相同' };
    }
    try {
      git(['merge-base', '--is-ancestor', before, 'HEAD']);
    } catch {
      return { docsOnly: false, reason: 'before 不是 HEAD 的祖先（可能淺層 clone 或非快進）' };
    }
    base = before;
  } else {
    if (fetchMain) {
      try {
        git(['fetch', '--no-tags', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
      } catch {
        return { docsOnly: false, reason: '抓取 origin/main 失敗' };
      }
    }
    let bases;
    try {
      bases = git(['merge-base', '--all', mainRef, 'HEAD']).split('\n').map((s) => s.trim()).filter(Boolean);
    } catch {
      return { docsOnly: false, reason: `找不到與 ${mainRef} 的共同起點` };
    }
    if (bases.length !== 1) {
      return { docsOnly: false, reason: `與 ${mainRef} 的共同起點不唯一（${bases.length} 個）` };
    }
    base = bases[0];
  }

  let raw;
  try {
    raw = gitRaw(['diff', '--raw', '-z', '--no-renames', base, 'HEAD']);
  } catch {
    return { docsOnly: false, reason: '計算 git diff 失敗' };
  }
  const entries = parseRawDiff(raw);
  const verdict = classifyEntries(entries);
  if (verdict.docsOnly) {
    let tracked;
    try {
      tracked = gitRaw(['ls-tree', '-r', '-z', '--name-only', 'HEAD']).split('\0').filter(Boolean);
    } catch {
      return { docsOnly: false, reason: '讀取 HEAD 檔案清單失敗', base, files: entries?.map((e) => e.path) ?? [] };
    }
    const winIssues = windowsTreeProblems(tracked);
    if (winIssues.length) {
      return { docsOnly: false, reason: `Windows 路徑不相容：${winIssues[0].path}（${winIssues[0].problem}）`, base, files: entries?.map((e) => e.path) ?? [] };
    }
  }
  return { ...verdict, base, files: entries?.map((e) => e.path) ?? [] };
}

function parseArgs(argv) {
  const opts = {
    fetchMain: false,
    ref: process.env.GITHUB_REF ?? '',
    before: process.env.GITHUB_EVENT_BEFORE ?? '',
    mainRef: 'refs/remotes/origin/main',
    githubOutput: process.env.GITHUB_OUTPUT ?? '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fetch') opts.fetchMain = true;
    else if (arg === '--ref' && i + 1 < argv.length) opts.ref = argv[++i];
    else if (arg === '--before' && i + 1 < argv.length) opts.before = argv[++i];
    else if (arg === '--main-ref' && i + 1 < argv.length) opts.mainRef = argv[++i];
    else if (arg === '--github-output' && i + 1 < argv.length) opts.githubOutput = argv[++i];
    else throw new Error(`不認得的參數：${arg}`);
  }
  return opts;
}

export function main(argv, cwd = process.cwd()) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const result = evaluate({
    cwd,
    ref: opts.ref,
    before: opts.before,
    mainRef: opts.mainRef,
    fetchMain: opts.fetchMain,
  });
  const value = result.docsOnly ? 'true' : 'false';
  console.log(`docs_only=${value}（${result.reason}）`);
  if (opts.githubOutput) {
    appendFileSync(opts.githubOutput, `docs_only=${value}\n`, 'utf8');
  }
  return 0;
}

function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) process.exitCode = main(process.argv.slice(2));
