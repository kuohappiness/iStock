// 模組邊界的檢查（D-004 第 8 點、docs/tasks/skeleton.md 第 1 段）：modules/*、adapters/* 只能引用
// 自己資料夾裡的檔、@istock/sdk，以及自己的 package.json 列出的外部套件。
// Node 找套件時會一路往上層資料夾找，根目錄裝的套件模組也引用得到，所以不靠 pnpm 擋，這裡自己比對每個引用。
// 不依賴 TypeScript 編譯器的程式介面：自己寫一個小的掃描器，跳過註解、字串、樣板字串與正規表示式，找出
// import … from、import '…'、export … from、import(…)、require(…)、import x = require(…) 的對象，
// 以及會載入別的檔的 import.meta.glob(…)、import.meta.resolve(…)、require.resolve(…)、new Worker(…)、new URL(…, import.meta.url)。
// package.json 的相依也看值（別名、link:、file: 這類寫法能用一個沒問題的名稱連到別的套件），workspace 的套件名稱都要 @istock/ 開頭。
// 💡 Node 的內建模組（node: 開頭）：轉接器（只跑在伺服器）與每個模組的 tests/ 可以用，畫面與運算模組不行；一律要寫 node: 開頭。
// 只用 Node 內建的模組，Node 20 以上直接跑，不用裝套件。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const CODE = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.local']);
const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * 把一段程式切成字（識別字與關鍵字）、標點與字串，跳過註解；數字一律寫成 0，正規表示式寫成 /re/。
 * @param {string} text
 * @returns {{ kind: 'word' | 'punct' | 'string', value: string, line: number }[]}
 */
export function tokenize(text) {
  /** @type {{ kind: 'word' | 'punct' | 'string', value: string, line: number }[]} */
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  const prevSignificant = () => tokens.at(-1);
  const regexAllowed = () => {
    const prev = prevSignificant();
    if (!prev) return true;
    if (prev.kind === 'string') return false;
    if (prev.kind === 'word') return KEYWORDS_BEFORE_REGEX.has(prev.value);
    return !/^[)\]}]$/.test(prev.value);
  };
  /** 樣板字串：${ … } 裡面照樣掃（裡面也可能有 import()）。 */
  const templateStack = [];
  while (i < n) {
    const c = text[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < n && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (text[k] === '\n') line++;
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const startLine = line;
      let value = '';
      i++;
      while (i < n && text[i] !== c) {
        if (text[i] === '\\') { value += text[i + 1] ?? ''; i += 2; continue; }
        if (text[i] === '\n') { line++; break; }
        value += text[i++];
      }
      i++;
      tokens.push({ kind: 'string', value, line: startLine });
      continue;
    }
    if (c === '`' || (c === '}' && templateStack.at(-1) === 0)) {
      // 樣板字串的文字部分：一直讀到 ` 或 ${。
      if (c === '}') templateStack.pop();
      const startLine = line;
      i++;
      let plain = true;
      let value = '';
      while (i < n && text[i] !== '`') {
        if (text[i] === '\\') { if (text[i + 1] === '\n') line++; value += text[i + 1] ?? ''; i += 2; continue; }
        if (text[i] === '$' && text[i + 1] === '{') { plain = false; templateStack.push(0); i += 2; break; }
        if (text[i] === '\n') line++;
        value += text[i++];
      }
      if (i < n && text[i] === '`') i++;
      tokens.push({ kind: plain && c === '`' ? 'string' : 'punct', value: plain && c === '`' ? value : '`', line: startLine });
      continue;
    }
    if (c === '{' && templateStack.length) { templateStack[templateStack.length - 1]++; tokens.push({ kind: 'punct', value: c, line }); i++; continue; }
    if (c === '}' && templateStack.length) { templateStack[templateStack.length - 1]--; tokens.push({ kind: 'punct', value: c, line }); i++; continue; }
    if (c === '/' && regexAllowed()) {
      i++;
      let inClass = false;
      while (i < n && text[i] !== '\n') {
        if (text[i] === '\\') { i += 2; continue; }
        if (text[i] === '[') inClass = true;
        else if (text[i] === ']') inClass = false;
        else if (text[i] === '/' && !inClass) break;
        i++;
      }
      i++;
      while (i < n && /[a-z]/i.test(text[i])) i++;
      tokens.push({ kind: 'punct', value: '/re/', line });
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(text[j])) j++;
      tokens.push({ kind: 'word', value: text.slice(i, j), line });
      i = j;
      continue;
    }
    if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(text[j])) j++;
      tokens.push({ kind: 'word', value: '0', line });
      i = j;
      continue;
    }
    tokens.push({ kind: 'punct', value: c, line });
    i++;
  }
  return tokens;
}

/**
 * 一段程式裡的引用：{ spec, line } 是寫成字串的對象；{ dynamic: true, line } 是 import(變數) 或 require(變數) 這種看不出對象的。
 * @param {string} text
 */
export function findImports(text) {
  const tokens = tokenize(text);
  /** @type {({ spec: string, line: number } | { dynamic: true, line: number })[]} */
  const found = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    const prev = tokens[k - 1];
    if (t.kind !== 'word') continue;
    const memberAccess = prev?.kind === 'punct' && prev.value === '.';
    if (t.value === 'from' && tokens[k + 1]?.kind === 'string' && !memberAccess) {
      found.push({ spec: tokens[k + 1].value, line: tokens[k + 1].line });
    } else if (t.value === 'import' && !memberAccess && tokens[k + 1]?.kind === 'string') {
      found.push({ spec: tokens[k + 1].value, line: tokens[k + 1].line });
    } else if ((t.value === 'import' || t.value === 'require') && !memberAccess && tokens[k + 1]?.value === '(') {
      literalArg(k + 2, t.line);
    } else if (!memberAccess && isChain(k, ['import', '.', 'meta', '.', 'glob', '('])) {
      // Vite 的 import.meta.glob('樣式' 或 ['樣式', …], 選項)：每個樣式照引用的對象查
      const first = tokens[k + 6];
      if (first?.value === '[') {
        let j = k + 7;
        while (tokens[j]?.kind === 'string' && (tokens[j + 1]?.value === ',' || tokens[j + 1]?.value === ']')) {
          found.push({ spec: tokens[j].value, line: tokens[j].line });
          j += tokens[j + 1].value === ',' ? 2 : 1;
          if (tokens[j]?.value === ']') break;
        }
        if (tokens[j]?.value !== ']') found.push({ dynamic: true, line: t.line });
      } else literalArg(k + 6, t.line);
    } else if (!memberAccess && (isChain(k, ['import', '.', 'meta', '.', 'resolve', '(']) || isChain(k, ['require', '.', 'resolve', '(']))) {
      literalArg(k + (t.value === 'import' ? 6 : 4), t.line);
    } else if (t.value === 'new' && (tokens[k + 1]?.value === 'Worker' || tokens[k + 1]?.value === 'SharedWorker') && tokens[k + 2]?.value === '(') {
      // new Worker('檔')；new Worker(new URL('檔', import.meta.url)) 由下面的 new URL 那一條查
      if (!(tokens[k + 3]?.value === 'new' && tokens[k + 4]?.value === 'URL')) literalArg(k + 3, t.line);
    } else if (t.value === 'new' && tokens[k + 1]?.value === 'URL' && tokens[k + 2]?.value === '(') {
      // new URL(檔, import.meta.url) 是相對這個檔的位置（Vite 會打包、Node 會讀）；第二個參數是別的就不是引用
      const end = closing(k + 2);
      const baseIsModule = end > 0 && isChain(end - 6, [',', 'import', '.', 'meta', '.', 'url']);
      if (baseIsModule) {
        const arg = tokens[k + 3];
        if (arg?.kind === 'string' && end - 6 === k + 4) found.push({ spec: arg.value, line: arg.line });
        else found.push({ dynamic: true, line: t.line });
      }
    }
  }
  return found;

  function isChain(at, values) {
    return values.every((v, i) => tokens[at + i]?.value === v && (tokens[at + i].kind !== 'string'));
  }
  /** 括號 tokens[open] 對應的右括號的位置；沒有就是 -1。 */
  function closing(open) {
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
      if (tokens[j].kind !== 'punct') continue;
      if (tokens[j].value === '(') depth++;
      else if (tokens[j].value === ')' && --depth === 0) return j;
    }
    return -1;
  }
  /** 呼叫的第一個參數要是字面的字串（後面接 ) 或 ,），不然算看不出對象。 */
  function literalArg(at, line) {
    const arg = tokens[at];
    const close = tokens[at + 1];
    if (arg?.kind === 'string' && (close?.value === ')' || close?.value === ',')) found.push({ spec: arg.value, line: arg.line });
    else found.push({ dynamic: true, line });
  }
}

const TEST_DIRS = ['tests', 'test', '__tests__'];
const packageName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path));
    else if (CODE.test(entry.name)) out.push(path);
  }
  return out.sort();
}

/** repo 裡要守邊界的模組資料夾：modules/* 與 adapters/*。 */
export function moduleDirs(root) {
  const out = [];
  for (const group of ['modules', 'adapters']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const dir = join(base, name);
      if (statSync(dir).isDirectory()) out.push({ group, dir });
    }
  }
  return out;
}

const posixPath = (path) => path.split(sep).join('/');
const REGISTRY_RANGE = /^(?:[0-9^~<>=*]|[xX](?=$|[.\s]))[0-9A-Za-z.*^~<>=|+ -]*$/;
const TARBALL = /\.(?:tgz|tar|gz|zip)$/i;
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** workspace 的每個套件都用 @istock/ 開頭：模組才不能用別的名稱相依到別的 workspace 套件。 */
function nameProblems(where, pkg) {
  return typeof pkg.name === 'string' && pkg.name.startsWith('@istock/') ? [] : [`${where}: 套件名稱要用 @istock/ 開頭：${pkg.name ?? '（沒寫）'}`];
}

/**
 * 相依的值也要看，不只看名稱：pnpm 的別名（workspace:@istock/model@*、npm:x@1）、link:、file:、git 與網址，
 * 都能用一個沒問題的名稱連到 @istock/model、apps/server 或別的模組。
 * @istock/sdk 只准寫 workspace:*；外部套件只准寫登錄處的版本範圍：用白名單（數字、^ ~ < > = * x、|| 與空白、
 * 預發行的 -、+ 與英數字，或 latest），反斜線的相對路徑這類沒想到的寫法也擋得住。
 */
function dependencyProblem(name, value) {
  if (name.startsWith('@istock/') && name !== '@istock/sdk') return `模組只能相依 @istock/sdk，不能相依 ${name}`;
  if (typeof value !== 'string') return `${name} 的版本要寫成文字`;
  if (name === '@istock/sdk') return value === 'workspace:*' ? undefined : `@istock/sdk 要寫成 workspace:*，現在是 ${value}`;
  if (!((REGISTRY_RANGE.test(value) && !TARBALL.test(value)) || value === 'latest')) return `${name} 只能寫登錄處的版本範圍，不能用 workspace:、link:、file:、npm: 的別名、git 或網址：${value}`;
  return undefined;
}

/**
 * 檢查整個 repo 的模組邊界。
 * @returns {string[]} 每個問題一行：「檔名:行: 說明」
 */
export function checkBoundary(root) {
  const problems = [];
  for (const group of ['apps', 'packages']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const pkgPath = join(base, name, 'package.json');
      if (existsSync(pkgPath)) problems.push(...nameProblems(posixPath(relative(root, pkgPath)), JSON.parse(readFileSync(pkgPath, 'utf8'))));
    }
  }
  for (const { group, dir } of moduleDirs(root)) {
    const rel = (path) => posixPath(relative(root, path));
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) { problems.push(`${rel(dir)}: 模組資料夾要有自己的 package.json`); continue; }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    problems.push(...nameProblems(rel(pkgPath), pkg));
    const listed = new Set(DEPENDENCY_KEYS.flatMap((key) => Object.keys(pkg[key] ?? {})));
    for (const key of DEPENDENCY_KEYS) {
      for (const [name, value] of Object.entries(pkg[key] ?? {})) {
        const problem = dependencyProblem(name, value);
        if (problem) problems.push(`${rel(pkgPath)}: ${problem}`);
      }
    }
    for (const file of listFiles(dir)) {
      const inTests = posixPath(relative(dir, file)).split('/').some((part) => TEST_DIRS.includes(part));
      for (const found of findImports(readFileSync(file, 'utf8'))) {
        const where = `${rel(file)}:${found.line}`;
        if ('dynamic' in found) { problems.push(`${where}: 引用的對象要寫成字面的字串，檢查才看得到`); continue; }
        const { spec } = found;
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          if (target !== dir && !target.startsWith(dir + sep)) problems.push(`${where}: 引用跑出自己的資料夾：${spec}`);
          // 測試資料夾以外的檔不能引用測試資料夾（不然可以經測試的檔借用 node: 的內建模組）
          else if (!inTests && posixPath(relative(dir, target)).split('/').some((part) => TEST_DIRS.includes(part))) problems.push(`${where}: 測試資料夾以外的檔不能引用測試資料夾：${spec}`);
        } else if (spec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(spec) || spec.startsWith('file:')) {
          problems.push(`${where}: 不能用絕對路徑引用：${spec}`);
        } else if (spec.startsWith('node:')) {
          if (group !== 'adapters' && !inTests) problems.push(`${where}: 畫面與運算模組不能用 Node 的內建模組：${spec}`);
        } else if (spec === '@istock/sdk') {
          if (!listed.has('@istock/sdk')) problems.push(`${where}: @istock/sdk 要列在自己的 package.json`);
        } else if (spec.startsWith('@istock/')) {
          problems.push(`${where}: 模組只能引用 @istock/sdk，不能引用 ${spec}`);
        } else if (!listed.has(packageName(spec))) {
          problems.push(`${where}: ${packageName(spec)} 沒列在 ${rel(pkgPath)}（Node 的內建模組要寫成 node: 開頭）`);
        }
      }
    }
  }
  return problems;
}

// ── 只有某個作業系統才有的程式集中在 src/platform/（docs/tasks/skeleton.md〈共同規則〉）──────────────────────
// apps/server、packages/*、adapters/*、modules/* 的 src/ 裡，platform/ 以外不准直接判斷作業系統、讀只有某個系統才有的
// 環境變數、呼叫只有某個系統才有的工具或改檔案的權限位元；要用的寫成 platform/<平台>/ 的實作，其他程式只引用 platform/ 的介面。
// 測試資料夾不管（測試要照平台挑例子，例如 Windows 才有的目錄連結點）。apps/web 跑在裝置的瀏覽器上，不管。

/** 只有某個作業系統才有的工具與介面（寫在字串裡的，例如要執行的程式名稱）。reg、cmd 太短，只在整個字串就是它，或 reg 後面接子指令時算。 */
const PLATFORM_STRINGS = /\b(?:powershell|pwsh|icacls|powercfg|winsw|cmd\.exe|reg\.exe|sc\.exe|schtasks|wmic|takeown|whoami|taskkill|tasklist|netsh|system32|setthreadexecutionstate|protecteddata|cryptprotectdata|cryptunprotectdata|dpapi|launchctl|systemctl|loginctl|caffeinate|osascript|xdg-open)\b|^(?:reg|cmd)$|\breg\s+(?:query|add|delete|import|export|save|load|copy|compare)\b|\bHK(?:LM|CU|CR|CC|U)[\\:]|\bHKEY_|\\\\[.?]\\pipe\\|^\/proc(?:\/|$)|\/proc\//i;
/** 只有某個作業系統才有的環境變數（Windows 的環境變數不分大小寫）。 */
const PLATFORM_ENV = /^(?:LOCALAPPDATA|APPDATA|PROGRAMDATA|ALLUSERSPROFILE|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|HOMEDRIVE|HOMEPATH|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|COMMONPROGRAMFILES|COMPUTERNAME|PROCESSOR_ARCHITECTURE|XDG_[A-Z_]+)$/i;
/** 只在讀環境變數時才算的名稱（單獨的字串 'OS' 太常見，不算）：Windows 才有 OS=Windows_NT。 */
const ENV_ONLY = /^OS$/i;
/** 改檔案權限位元的函式。 */
const CHMOD = new Set(['chmod', 'chmodSync', 'fchmod', 'fchmodSync', 'lchmod', 'lchmodSync']);
/** node:os 裡判斷作業系統的函式。 */
const OS_PROBES = new Set(['platform', 'type', 'release', 'version', 'machine']);
/** process 上只有 POSIX 系統才有的函式（Windows 上是 undefined）。 */
const PROCESS_POSIX = new Set(['getuid', 'geteuid', 'getgid', 'getegid', 'getgroups', 'setuid', 'seteuid', 'setgid', 'setegid', 'setgroups', 'initgroups']);
const OS_MODULES = new Set(['os', 'node:os']);
/** 載入模組的呼叫：require('os')、import('node:os')、process.getBuiltinModule('os')。 */
const LOADERS = new Set(['require', 'import', 'getBuiltinModule']);
/** 用 Windows 路徑規則的模組。 */
const WIN32_PATH_MODULES = new Set(['path/win32', 'node:path/win32']);
/** 拿 path.sep 和這些比，等於在判斷作業系統。 */
const SEPARATORS = new Set(['\\', '/']);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const UNKNOWN_OS_USE = '載入 node:os 之後看不出用了哪個函式：先取一個名稱（const os = …）或用 import { … } from，檢查才看得到';

/**
 * 一段程式裡判斷作業系統、只有某個系統才有的東西。
 * 看得到的寫法：process.platform、process?.platform、process['platform']、const { platform } = process；
 * node:os 的 platform()、type()、release()、version()、machine()，不管是 import、require、import()、process.getBuiltinModule()、
 * 解構、另取名稱，還是直接接在載入的呼叫後面；path.win32、node:path/win32；拿 sep 和 '\\' 或 '/' 比；
 * 只有某個系統才有的環境變數（點、中括號、解構都算）與工具；改檔案的權限位元；process 上只有 POSIX 才有的函式。
 * 看不到的（技術債另記）：把 process 或 node:os 傳給函式、放進物件再取（Reflect.get、globalThis['process']）、用變數當屬性名稱。
 * @param {string} text
 * @returns {{ line: number, what: string }[]}
 */
export function findPlatformUses(text) {
  const tokens = tokenize(text);
  /** @type {{ line: number, what: string }[]} */
  const found = [];
  const add = (line, what) => found.push({ line, what });
  /** 這段程式裡指到 node:os、process、環境變數的名稱（包括另取的名稱，例如 const p = process）。 */
  const osNames = new Set();
  const processNames = new Set(['process']);
  const envNames = new Set(['env']);
  const v = (at) => tokens[at]?.value;
  const isPunct = (at, value) => tokens[at]?.kind === 'punct' && tokens[at].value === value;
  const isWord = (at, value) => tokens[at]?.kind === 'word' && (value === undefined || tokens[at].value === value);

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'string') {
      if (OS_MODULES.has(t.value)) {
        if (isPunct(k - 1, '(') && isPunct(k + 1, ')') && isWord(k - 2) && (LOADERS.has(v(k - 2)) || t.value === 'node:os')) { osCall(k); continue; }
        if (isWord(k - 1, 'from')) { osImportClause(k); continue; }
      }
      if (WIN32_PATH_MODULES.has(t.value)) { add(t.line, `用 Windows 的路徑規則（${t.value}）`); continue; }
      if (isPunct(k - 1, '[') && isPunct(k + 1, ']')) {
        if (t.value === 'win32') add(t.line, '用 Windows 的路徑規則（win32）');
        else checkMember(isPunct(k - 2, '.') && isPunct(k - 3, '?') ? k - 4 : k - 2, t.value, t.line);
      }
      if (SEPARATORS.has(t.value)) {
        const op = eqOp(k + 1);
        if (op && isWord(k + 1 + op) && v(chainEnd(k + 1 + op)) === 'sep') add(t.line, '拿路徑的分隔符號（sep）判斷作業系統');
      }
      if (PLATFORM_STRINGS.test(t.value)) add(t.line, '呼叫只有某個作業系統才有的工具或介面');
      else if (PLATFORM_ENV.test(t.value)) add(t.line, `讀只有某個作業系統才有的環境變數 ${t.value}`);
      continue;
    }
    if (t.kind === 'punct') {
      if (t.value === '=' && !isPunct(k + 1, '=') && !isPunct(k + 1, '>') && !['=', '!', '<', '>'].includes(v(k - 1) ?? '')) assignment(k);
      continue;
    }
    if (t.kind !== 'word') continue;
    if (isPunct(k - 1, '.')) {
      checkMember(isPunct(k - 2, '?') ? k - 3 : k - 2, t.value, t.line);
      if (PLATFORM_ENV.test(t.value)) add(t.line, `讀只有某個作業系統才有的環境變數 ${t.value}`);
    }
    if (t.value === 'win32') add(t.line, '用 Windows 的路徑規則（win32）');
    else if (t.value === 'sep') {
      const op = eqOp(k + 1);
      if (op && tokens[k + 1 + op]?.kind === 'string' && SEPARATORS.has(v(k + 1 + op))) add(t.line, '拿路徑的分隔符號（sep）判斷作業系統');
    } else if (CHMOD.has(t.value)) add(t.line, `改檔案的權限位元（${t.value}）`);
    else if (t.value === 'mode' && isPunct(k + 1, ':') && isWord(k + 2, '0')) add(t.line, '設檔案的權限位元（mode）');
  }
  const seen = new Set();
  return found.filter((f) => { const key = `${f.line}\0${f.what}`; return !seen.has(key) && seen.add(key); });

  /** a.name、a?.name、a['name']、a?.['name']：a 是 process、node:os 或環境變數時，看 name。 */
  function checkMember(baseAt, name, line) {
    if (!isWord(baseAt)) return;
    const base = v(baseAt);
    if (processNames.has(base) && name === 'platform') add(line, `直接判斷作業系統（${base}.platform）`);
    else if (processNames.has(base) && PROCESS_POSIX.has(name)) add(line, `用只有 POSIX 系統才有的 ${base}.${name}`);
    else if (osNames.has(base) && OS_PROBES.has(name)) add(line, `直接判斷作業系統（${base}.${name}）`);
    else if (envNames.has(base) && (PLATFORM_ENV.test(name) || ENV_ONLY.test(name))) add(line, `讀只有某個作業系統才有的環境變數 ${name}`);
  }

  /** ===、==、!==、!= 佔幾個字；不是就 0。 */
  function eqOp(at) {
    if (!(isPunct(at, '=') || isPunct(at, '!')) || !isPunct(at + 1, '=')) return 0;
    return isPunct(at + 2, '=') ? 3 : 2;
  }

  /** a.b?.c 這一串的最後一個名稱的位置。 */
  function chainEnd(at) {
    let end = at;
    for (;;) {
      if (isPunct(end + 1, '.') && isWord(end + 2)) end += 2;
      else if (isPunct(end + 1, '?') && isPunct(end + 2, '.') && isWord(end + 3)) end += 3;
      else return end;
    }
  }

  /** import … from 'node:os' 與 export … from 'node:os'：往回看引用了哪些名稱。 */
  function osImportClause(k) {
    let star = false;
    for (let j = k - 2; j >= 0 && v(j) !== ';'; j--) {
      const w = tokens[j];
      if (isPunct(j, '*')) star = true;
      if (w.kind !== 'word' || w.value === 'type' || w.value === 'as' || w.value === 'import') { if (w.value === 'import') break; continue; }
      if (w.value === 'export') { if (star) add(w.line, '整個轉出 node:os：別的檔就看不出用了哪個函式'); break; }
      // import { platform as p }：引用的名稱是 platform（擋下）；import * as os、import os：之後的 os.platform() 擋下。
      if (v(j - 1) !== 'as' && OS_PROBES.has(w.value)) add(w.line, `從 node:os 引用 ${w.value}`);
      else osNames.add(w.value);
    }
  }

  /** require('os')、import('node:os')、process.getBuiltinModule('os')：看結果拿去做什麼。 */
  function osCall(k) {
    const line = tokens[k].line;
    let start = k - 2;
    while (isPunct(start - 1, '.') && isWord(start - 2)) start -= 2;
    let before = start - 1;
    let close = k + 1;
    for (;;) {
      if (isWord(before, 'await')) before--;
      else if (isPunct(before, '(') && isPunct(close + 1, ')')) { before--; close++; }
      else break;
    }
    const after = close + 1;
    // 直接接在後面：require('os').platform()、(await import('os')).type()、import('os').then(…)
    let name;
    if (isPunct(after, '.') && isWord(after + 1)) name = v(after + 1);
    else if (isPunct(after, '?') && isPunct(after + 1, '.') && isWord(after + 2)) name = v(after + 2);
    else if (isPunct(after, '[')) name = tokens[after + 1]?.kind === 'string' && isPunct(after + 2, ']') ? v(after + 1) : '';
    if (name !== undefined) {
      if (OS_PROBES.has(name)) add(line, `直接判斷作業系統（node:os 的 ${name}）`);
      else if (name === 'then' || name === 'default' || name === '') add(line, UNKNOWN_OS_USE);
      return;
    }
    if (isPunct(before, '=') && !['=', '!', '<', '>'].includes(v(before - 1) ?? '')) {
      if (isWord(before - 1) && !isPunct(before - 2, '.')) { osNames.add(v(before - 1)); return; }
      if (isPunct(before - 1, '}')) return; // const { platform } = require('os')：由 assignment() 看
    }
    if (isWord(before, 'typeof')) return; // 型別：typeof import('node:os')
    add(line, UNKNOWN_OS_USE);
  }

  /** 右邊是 node:os、process 或環境變數時，記下另取的名稱，或看解構取了哪些。 */
  function assignment(k) {
    const source = sourceAt(k + 1);
    if (!source) return;
    if (isWord(k - 1) && !isPunct(k - 2, '.')) {
      ({ os: osNames, process: processNames, env: envNames })[source].add(v(k - 1));
    } else if (isPunct(k - 1, '}')) {
      const open = matchingOpen(k - 1);
      if (open >= 0) checkPattern(pattern(open, k - 1), source);
    }
  }

  /** = 右邊的東西：'os'、'process'、'env'，或都不是就 undefined。 */
  function sourceAt(at) {
    let j = at;
    while (isPunct(j, '(') || isWord(j, 'await')) j++;
    if (!isWord(j)) return undefined;
    const end = chainEnd(j);
    // require('os')、import('node:os')、process.getBuiltinModule('os')
    if (isPunct(end + 1, '(')) {
      const spec = tokens[end + 2];
      return spec?.kind === 'string' && OS_MODULES.has(spec.value) && isPunct(end + 3, ')') && (LOADERS.has(v(end)) || spec.value === 'node:os') ? 'os' : undefined;
    }
    if (isPunct(end + 1, '[') || (isPunct(end + 1, '?') && isPunct(end + 2, '.'))) return undefined;
    const first = v(j);
    const last = v(end);
    if (end === j) return processNames.has(first) ? 'process' : osNames.has(first) ? 'os' : envNames.has(first) ? 'env' : undefined;
    if (first === 'globalThis' && end === j + 2 && processNames.has(last)) return 'process';
    return last === 'env' ? 'env' : undefined;
  }

  /** 從右大括號往回找對應的左大括號。 */
  function matchingOpen(close) {
    let depth = 0;
    for (let j = close; j >= 0; j--) {
      if (tokens[j].kind !== 'punct') continue;
      if (CLOSERS.has(tokens[j].value)) depth++;
      else if (OPENERS.has(tokens[j].value) && --depth === 0) return tokens[j].value === '{' ? j : -1;
    }
    return -1;
  }

  /** 從左大括號往後找對應的右大括號。 */
  function matchingClose(open) {
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
      if (tokens[j].kind !== 'punct') continue;
      if (OPENERS.has(tokens[j].value)) depth++;
      else if (CLOSERS.has(tokens[j].value) && --depth === 0) return j;
    }
    return -1;
  }

  /** 解構 { a, b: c, d = 1, e: { f }, ...g } 的每一項。 */
  function pattern(open, close) {
    const entries = [];
    let start = open + 1;
    let depth = 0;
    for (let j = open + 1; j <= close; j++) {
      if (j < close && tokens[j].kind === 'punct' && OPENERS.has(tokens[j].value)) depth++;
      else if (j < close && tokens[j].kind === 'punct' && CLOSERS.has(tokens[j].value)) depth--;
      else if (j === close || (depth === 0 && isPunct(j, ','))) {
        if (j > start) entries.push(entry(start));
        start = j + 1;
      }
    }
    return entries;
  }

  function entry(s) {
    const line = tokens[s].line;
    if (isPunct(s, '.') && isPunct(s + 1, '.') && isPunct(s + 2, '.')) return { rest: v(s + 3), line };
    if (isPunct(s, '[')) return { computed: true, line };
    const key = v(s);
    if (!isPunct(s + 1, ':')) return { key, alias: key, line };
    if (isPunct(s + 2, '{')) {
      const close = matchingClose(s + 2);
      return { key, line, nested: close > 0 ? pattern(s + 2, close) : [] };
    }
    return { key, alias: isWord(s + 2) ? v(s + 2) : undefined, line };
  }

  function checkPattern(entries, source) {
    for (const e of entries) {
      if (e.computed) continue;
      if (e.rest !== undefined) { ({ os: osNames, process: processNames, env: envNames })[source].add(e.rest); continue; }
      if (source === 'process') {
        if (e.key === 'platform') add(e.line, '直接判斷作業系統（從 process 取出 platform）');
        else if (PROCESS_POSIX.has(e.key)) add(e.line, `用只有 POSIX 系統才有的 process.${e.key}`);
        else if (e.key === 'env' && e.nested) checkPattern(e.nested, 'env');
        else if (e.key === 'env' && e.alias) envNames.add(e.alias);
      } else if (source === 'os') {
        if (OS_PROBES.has(e.key)) add(e.line, `從 node:os 取出 ${e.key}`);
        else if (e.key === 'default' && e.nested) checkPattern(e.nested, 'os');
        else if (e.key === 'default' && e.alias) osNames.add(e.alias);
      } else if (PLATFORM_ENV.test(e.key) || ENV_ONLY.test(e.key)) add(e.line, `讀只有某個作業系統才有的環境變數 ${e.key}`);
    }
  }
}

/** 要守「平台的程式集中在 platform/」的資料夾：每個套件的 src/（apps/web 除外）。 */
function platformScopes(root) {
  const out = [];
  for (const group of ['apps', 'packages', 'adapters', 'modules']) {
    const base = join(root, group);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      if (group === 'apps' && name === 'web') continue;
      const src = join(base, name, 'src');
      if (existsSync(src) && statSync(src).isDirectory()) out.push(src);
    }
  }
  return out;
}

/**
 * 檢查 platform/ 以外有沒有只有某個作業系統才有的程式。
 * @returns {string[]} 每個問題一行：「檔名:行: 說明」
 */
export function checkPlatform(root) {
  const problems = [];
  for (const src of platformScopes(root)) {
    for (const file of listFiles(src)) {
      const parts = posixPath(relative(src, file)).split('/');
      if (parts[0] === 'platform') continue;
      if (parts.some((part) => ['tests', 'test', '__tests__'].includes(part))) continue;
      for (const use of findPlatformUses(readFileSync(file, 'utf8'))) {
        problems.push(`${posixPath(relative(root, file))}:${use.line}: ${use.what}：只有某個作業系統才有的程式要寫在 src/platform/<平台>/，這裡只引用 platform/ 的介面`);
      }
    }
  }
  return problems;
}
