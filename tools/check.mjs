// 提交前與 CI 都跑的檢查（docs/agents/quality.md〈檢查指令〉）。只用 Node 內建的模組，Node 20 以上直接跑，不用安裝套件。
// 用法：
//   node tools/check.mjs            看整個 repo（git 追蹤的檔，內容讀工作樹；CI 用）
//   node tools/check.mjs --staged   只看暫存區（這次 commit 的內容；.githooks/pre-commit 與 pre-merge-commit 用）
// 查八件事，擋下時寫出哪個檔、哪一行、怎麼修，以 exit code 1 結束：
//   1. 資訊外流：金鑰、個資、伺服器位址、私人字詞、不能進 repo 的檔（規則在 tools/leak-scan.mjs，D-002）。
//      --staged 只掃這次 commit 新增或改到的檔，而且一定要有私人字詞清單；看整個 repo 時有清單才比對私人字詞（CI 沒有清單）。
//   2. 還沒填的空格：數「待填」記號的個數。SETUP.md 還在時只報數字、不擋；SETUP.md 刪掉之後還有空格就擋。
//   3. 連到不存在的檔：Markdown 的相對連結，目標檔或資料夾要在；錨點不查。
//   4. git hook 的執行權限：.githooks/ 底下每一支在 git 裡都要是可執行的模式（100755）。
//   5. 裝好的套件和鎖檔對不對得上：pnpm-lock.yaml（--staged 時用暫存區的版本）和 node_modules 裡記的不同，就要重新安裝，
//      不然型別檢查與測試是用舊的套件跑的。從沒裝過套件時只提醒、不擋：這支檢查本身不用套件，沒裝的 clone 也要擋得住金鑰。
//   6. Windows 的檔名規則（tools/ci-scope.mjs）。
//   7. --staged 時：要經過外層腳本的雲端（Gemini），這次的 git 有沒有經過它（tools/cloud-guard/）。
//   8. 最上層的資料夾都要寫進 docs/workflow.md〈資料夾總表〉，表裡第一格寫成 `名稱/` 的資料夾也都要在。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { windowsTreeProblems } from './ci-scope.mjs';
import { hookGuardProblem } from './cloud-guard/paths.mjs';
import { checkFile, describe, loadWords, wordsProblem } from './leak-scan.mjs';
import { installState } from './toolchain.mjs';

const staged = process.argv.includes('--staged');
const git = (args, input) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
  input, maxBuffer: 1 << 28, stdio: ['pipe', 'pipe', 'pipe'],
});
const root = git(['rev-parse', '--show-toplevel']).toString('utf8').trim();

// 記號分兩段寫，這支程式自己才不會被算成一個空格。
const PLACEHOLDER = '【待填' + '：';

/** git 裡的檔：路徑、模式、位元組與文字內容（讀不到、子模組或二進位檔時 text 是 undefined）。 */
function listFiles() {
  const entries = git(['ls-files', '-s', '-z']).toString('utf8').split('\0').filter(Boolean).map((entry) => {
    const tab = entry.indexOf('\t');
    const [mode, object] = entry.slice(0, tab).split(' ');
    return { path: entry.slice(tab + 1), mode, object };
  });
  // 合併衝突時同一個路徑有好幾個 stage，只留一個。
  const seen = new Set();
  const files = entries.filter((entry) => !seen.has(entry.path) && seen.add(entry.path));
  const blobs = files.filter((file) => file.mode !== '160000');
  let read;
  if (staged) {
    const texts = new Map();
    if (blobs.length) {
      const out = git(['cat-file', '--batch'], blobs.map((file) => file.object).join('\n') + '\n');
      let at = 0;
      for (const file of blobs) {
        const end = out.indexOf(0x0a, at);
        const size = Number(out.subarray(at, end).toString('latin1').split(' ')[2]);
        texts.set(file.path, out.subarray(end + 1, end + 1 + size));
        at = end + 1 + size + 1;
      }
    }
    read = (path) => texts.get(path);
  } else {
    read = (path) => {
      try { return readFileSync(posix.join(root, path)); } catch { return undefined; }
    };
  }
  return files.map((file) => {
    const bytes = file.mode === '160000' ? undefined : read(file.path);
    const binary = !bytes || bytes.subarray(0, 8000).includes(0);
    return { ...file, bytes, text: binary ? undefined : bytes.toString('utf8') };
  });
}

/** 這次 commit 新增或改到的檔（--staged 用；第一個 commit 沒有 HEAD 時是全部）。 */
function changedPaths() {
  return new Set(git(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT']).toString('utf8').split('\0').filter(Boolean));
}

/** Markdown 裡的程式碼不算：```、~~~ 區塊整段換成空行，`行內程式碼` 換成空白，行號不變。 */
function stripCode(text) {
  let fence = '';
  return text.split('\n').map((line) => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = '';
      return '';
    }
    if (mark) {
      fence = mark;
      return '';
    }
    return line.replace(/(`+)[^`]*?\1/g, (match) => ' '.repeat(match.length));
  });
}

/** 一行裡的連結目標：[文字](目標)、![圖](目標)、[文字](<有空白的目標>)，與參考式的 [名稱]: 目標。目標裡可以有成對的括號（guide(v1).md）。 */
function linkTargets(line) {
  const targets = [];
  for (const match of line.matchAll(/\]\(\s*(<[^>]*>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+["'(][^)]*)?\)/g)) targets.push(match[1]);
  const reference = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/.exec(line);
  if (reference) targets.push(reference[1]);
  return targets.map((target) => target.replace(/^<|>$/g, ''));
}

const problems = [];
const add = (file, line, what, fix) => problems.push(`${file}${line ? `:${line}` : ''}  ${what}。${fix}`);

const files = listFiles();
const paths = new Set(files.map((file) => file.path));
const dirs = new Set();
for (const path of paths) for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) dirs.add(path.slice(0, at));

// 1. 資訊外流
const scanned = staged ? changedPaths() : paths;
const loaded = loadWords({ root });
let wordsNote = '';
if (!loaded.matcher) {
  if (staged || loaded.error) problems.push(wordsProblem(loaded));
  else wordsNote = '；沒有私人字詞清單，私人字詞沒有比對';
}
for (const file of files) {
  if (!scanned.has(file.path) || file.mode === '160000') continue;
  if (!file.bytes) {
    // 暫存區的檔一定讀得到；工作樹裡刪掉、還沒 commit 的檔不算。
    if (staged) add(file.path, 0, '讀不到暫存區裡的這個檔', '重新 git add 一次');
    continue;
  }
  const { findings } = checkFile({ path: file.path, bytes: file.bytes, mode: file.mode, words: loaded.matcher });
  for (const finding of findings) problems.push(describe(file.path, finding));
}

// 2. 還沒填的空格
const setupPending = paths.has('SETUP.md');
let blanks = 0;
const blankAt = [];
for (const file of files) {
  if (file.text === undefined) continue;
  file.text.split('\n').forEach((line, index) => {
    const count = line.split(PLACEHOLDER).length - 1;
    if (!count) return;
    blanks += count;
    blankAt.push([file.path, index + 1]);
  });
}
if (blanks && !setupPending) {
  for (const [path, line] of blankAt) add(path, line, `還有沒填的空格「${PLACEHOLDER}…】」`, '把它換成這個專案的答案；不知道答案就問使用者');
}

// 3. 連到不存在的檔
for (const file of files) {
  if (file.text === undefined || !file.path.toLowerCase().endsWith('.md')) continue;
  stripCode(file.text).forEach((line, index) => {
    for (const raw of linkTargets(line)) {
      if (!raw || raw.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) continue;
      let target = raw.replace(/[?#].*$/, '');
      try { target = decodeURIComponent(target); } catch { /* 照原樣比 */ }
      const resolved = posix.normalize(target.startsWith('/') ? target.slice(1) : posix.join(posix.dirname(file.path), target)).replace(/\/$/, '');
      if (resolved.startsWith('..')) {
        add(file.path, index + 1, `連結 ${raw} 跑出 repo 外`, '改成 repo 裡的檔，或改用完整的網址');
      } else if (!paths.has(resolved) && !dirs.has(resolved) && resolved !== '.') {
        add(file.path, index + 1, `連結 ${raw} 找不到檔案`, '改成正確的相對路徑；目標是新檔的話，記得一起 git add');
      }
    }
  });
}

// 4. git hook 的執行權限
for (const file of files) {
  if (!file.path.startsWith('.githooks/') || file.mode === '100755') continue;
  add(file.path, 0, `git hook 在 git 裡不是可執行的模式（現在是 ${file.mode}），Linux 的 git 會不報錯地略過它`, `跑 git update-index --chmod=+x -- "${file.path}"，再 commit`);
}

// 5. 裝好的套件和鎖檔
const lockfile = files.find((file) => file.path === 'pnpm-lock.yaml');
let installNote = '';
if (lockfile?.text !== undefined) {
  const state = installState({ root, lockfile: lockfile.text });
  if (state === 'stale') add('pnpm-lock.yaml', 0, '鎖檔和裝好的套件對不上（換了分支、合併或改了鎖檔之後還沒重新安裝），檢查與測試會用舊的套件跑', '跑 pnpm install --frozen-lockfile 重新安裝');
  if (state === 'not-installed') installNote = '；還沒裝套件（跑 pnpm install --frozen-lockfile）';
}

// 6. Windows 路徑相容性（保留裝置名含空白／上標、禁用字元、結尾空白或句點、檔案／目錄大小寫相撞）：共用 tools/ci-scope.mjs 的規則，純文件 PR 略過 Windows CI 時也擋得住。
for (const issue of windowsTreeProblems(files.map((file) => file.path))) {
  add(issue.path, 0, issue.problem, issue.fix);
}

// 7. 該經過外層腳本的雲端，這次沒經過
const guard = staged ? hookGuardProblem() : undefined;
if (guard) problems.push(guard);

// 8. 最上層的資料夾和總表對不上。沒有 docs/workflow.md 時不查：它被刪掉或改名，AGENTS.md 連到它的連結會先壞，第 3 項擋得到。
const FOLDER_TABLE = 'docs/workflow.md';
const FOLDER_HEADING = '## 資料夾總表';
const workflow = files.find((file) => file.path === FOLDER_TABLE)?.text;
if (workflow !== undefined) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trimEnd() === FOLDER_HEADING);
  if (start < 0) {
    add(FOLDER_TABLE, 0, `找不到「${FOLDER_HEADING}」這一節，沒辦法核對最上層的資料夾`, '把標題改回來；真的要換名稱就一起改 tools/check.mjs');
  } else {
    // 只認每一列第一格的 `名稱/`：說明文字裡提到某個資料夾不算寫進表。
    const listed = new Set();
    // 子模組在 git 裡是一筆沒有斜線的路徑，也當成資料夾。
    const folders = new Set([...dirs, ...files.filter((file) => file.mode === '160000').map((file) => file.path)]);
    for (const [index, line] of lines.entries()) {
      if (index <= start) continue;
      if (/^##? /.test(line)) break;
      const name = /^\|[^|`]*`([^`|]+)\/`/.exec(line)?.[1];
      if (!name) continue;
      listed.add(name);
      if (!folders.has(name)) add(FOLDER_TABLE, index + 1, `〈資料夾總表〉寫了 ${name}/，repo 裡卻沒有`, '資料夾拿掉了就刪掉這一列，改名了就改這一列；是新資料夾的話，記得一起 git add');
    }
    for (const dir of folders) {
      if (dir.includes('/') || listed.has(dir)) continue;
      add(`${dir}/`, 0, `最上層的資料夾沒有寫進 ${FOLDER_TABLE}〈資料夾總表〉`, '在表裡加一列，寫用途、什麼放得進去、細節在哪裡；放得進現有資料夾的就搬過去');
    }
  }
}

const where = staged ? '暫存區' : '整個 repo';
if (problems.length) {
  console.error(`檢查沒通過（${where}），${problems.length} 個問題：\n${problems.join('\n')}`);
  process.exitCode = 1;
} else {
  const blankNote = blanks ? `；還有 ${blanks} 個沒填的空格（SETUP.md 還在，先不擋）` : '';
  console.log(`檢查通過（${where}）：${files.length} 個檔${blankNote}${wordsNote}${installNote}`);
}
