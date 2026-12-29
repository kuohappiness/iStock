// 模組邊界的檢查（D-004 第 8 點、docs/tasks/skeleton.md 第 1 段）：modules/*、adapters/* 只能引用
// 自己資料夾裡的檔、@istock/sdk，以及自己的 package.json 列出的外部套件。
// Node 找套件時會一路往上層資料夾找，根目錄裝的套件模組也引用得到，所以不靠 pnpm 擋，這裡自己比對每個引用。
// 不依賴 TypeScript 編譯器的程式介面：自己寫一個小的掃描器，跳過註解、字串、樣板字串與正規表示式，找出
// import … from、import '…'、export … from、import(…)、require(…)、import x = require(…) 的對象，
// 以及會載入別的檔的 import.meta.glob(…)、import.meta.resolve(…)、require.resolve(…)、new Worker(…)、new URL(…, import.meta.url)。
// package.json 的相依也看值（別名、link:、file: 這類寫法能用一個沒問題的名稱連到別的套件），workspace 的套件名稱都要 @istock/ 開頭。
// 💡 Node 的內建模組（node: 開頭）：轉接器（只跑在伺服器）與每個模組的 tests/ 可以用，畫面與運算模組不行；一律要寫 node: 開頭。
// packages/accounting 要能整個搬成獨立的專案（D-022 第 4 點）：不能引用、也不能相依任何 @istock/ 的套件；其他的規則和轉接器一樣。
// 只用 Node 內建的模組，Node 20 以上直接跑，不用裝套件。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const CODE = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.local']);
const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
/** 字串裡跳脫的換行、Tab 讀成本來的字（'echo hi\nwhoami' 的 whoami 才是一個字）。 */
const ESCAPES = { n: '\n', r: '\r', t: '\t' };

/**
 * 把一段程式切成字（識別字與關鍵字）、標點與字串，跳過註解；數字一律寫成 0，正規表示式寫成 /re/。
 * @param {string} text
 * @returns {{ kind: 'word' | 'punct' | 'string', value: string, line: number, text?: string, at?: number }[]}
 */
export function tokenize(text) {
  /** @type {{ kind: 'word' | 'punct' | 'string', value: string, line: number, text?: string, at?: number }[]} */
  const tokens = [];
  let i = 0;
  let line = 1;
  const n = text.length;
  const prevSignificant = () => tokens.at(-1);
  const regexAllowed = () => {
    const prev = prevSignificant();
    if (!prev) return true;
    if (prev.kind === 'string' || prev.value === '/re/') return false;
    // 關鍵字後面可以接正規表示式；當屬性名稱的不算（t.in / 1024）
    if (prev.kind === 'word') return KEYWORDS_BEFORE_REGEX.has(prev.value) && !(tokens.at(-2)?.kind === 'punct' && tokens.at(-2).value === '.');
    // 後置的 !（TypeScript 的非空斷言 x! / y）、++、--（兩個字緊貼，a - -/re/ 不算）：前面是名稱或右括號時，後面的 / 是除號
    const twin = tokens.at(-2);
    const postfix = prev.value === '!' ? 2 : (prev.value === '+' || prev.value === '-') && twin?.kind === 'punct' && twin.value === prev.value && twin.at + 1 === prev.at ? 3 : 0;
    if (postfix) {
      const before = tokens.at(-postfix);
      if (before && ((before.kind === 'word' && !KEYWORDS_BEFORE_REGEX.has(before.value)) || /^[)\]]$/.test(before.value))) return false;
    }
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
        if (text[i] === '\\') { if (text[i + 1] === '\n') line++; value += ESCAPES[text[i + 1]] ?? text[i + 1] ?? ''; i += 2; continue; }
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
        if (text[i] === '\\') { if (text[i + 1] === '\n') line++; value += ESCAPES[text[i + 1]] ?? text[i + 1] ?? ''; i += 2; continue; }
        if (text[i] === '$' && text[i + 1] === '{') { plain = false; templateStack.push(0); i += 2; break; }
        if (text[i] === '\n') line++;
        value += text[i++];
      }
      if (plain && i < n && text[i] === '`') i++;
      if (plain && c === '`') tokens.push({ kind: 'string', value, line: startLine });
      else tokens.push({ kind: 'punct', value: '`', line: startLine, text: value });
      continue;
    }
    if (c === '{' && templateStack.length) { templateStack[templateStack.length - 1]++; tokens.push({ kind: 'punct', value: c, line }); i++; continue; }
    if (c === '}' && templateStack.length) { templateStack[templateStack.length - 1]--; tokens.push({ kind: 'punct', value: c, line }); i++; continue; }
    if (c === '/' && regexAllowed()) {
      const start = i;
      i++;
      let inClass = false;
      while (i < n && text[i] !== '\n') {
        if (text[i] === '\\') { if (text[i + 1] === '\n') break; i += 2; continue; }
        if (text[i] === '[') inClass = true;
        else if (text[i] === ']') inClass = false;
        else if (text[i] === '/' && !inClass) break;
        i++;
      }
      if (i >= n || text[i] !== '/') {
        // 到行尾還沒有收尾的 /：不是正規表示式（例如 i++ / n），當成除號，從下一個字照常讀
        tokens.push({ kind: 'punct', value: '/', line });
        i = start + 1;
        continue;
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
    tokens.push({ kind: 'punct', value: c, line, at: i }); // at：在原文的位置（看 ++ 的兩個字是不是緊貼）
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

/** 要能獨立的套件連繞路的寫法也擋：上面的 findImports 只看引用的語句，看不到 createRequire 做出來的函式與寫在註解裡的型別引用。 */
const detourProblems = (file, text) => text.split('\n').flatMap((line, i) => (/\bcreateRequire\b|^\s*\/\/\/\s*<reference\b|\bimport\s*\(\s*['"`](?:@istock\/|\.\.\/\.\.\/)[^'"`]*['"`]\s*\)\s*\./.test(line)
  ? [`${file}:${i + 1}: 這個套件要能獨立，不能用 createRequire、/// <reference> 或註解裡的 import() 引用別的套件`] : []));

/** packages/ 裡不准用到 iStock 其他套件的（D-022 第 4 點）。packages/ 的其他套件之間可以互相引用，不在這裡查。 */
export const STANDALONE_PACKAGES = ['packages/accounting'];
const standaloneDirs = (root) => STANDALONE_PACKAGES.map((path) => ({ group: 'standalone', dir: join(root, path) })).filter(({ dir }) => existsSync(dir));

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
function dependencyProblem(name, value, group) {
  if (group === 'standalone' && name.startsWith('@istock/')) return `這個套件要能獨立，不能相依 ${name}`;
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
  for (const { group, dir } of [...moduleDirs(root), ...standaloneDirs(root)]) {
    const rel = (path) => posixPath(relative(root, path));
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) { problems.push(`${rel(dir)}: 模組資料夾要有自己的 package.json`); continue; }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    problems.push(...nameProblems(rel(pkgPath), pkg));
    const listed = new Set(DEPENDENCY_KEYS.flatMap((key) => Object.keys(pkg[key] ?? {})));
    for (const key of DEPENDENCY_KEYS) {
      for (const [name, value] of Object.entries(pkg[key] ?? {})) {
        const problem = dependencyProblem(name, value, group);
        if (problem) problems.push(`${rel(pkgPath)}: ${problem}`);
      }
    }
    for (const file of listFiles(dir)) {
      const inTests = posixPath(relative(dir, file)).split('/').some((part) => TEST_DIRS.includes(part));
      const text = readFileSync(file, 'utf8');
      if (group === 'standalone') problems.push(...detourProblems(rel(file), text));
      for (const found of findImports(text)) {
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
          if (group === 'modules' && !inTests) problems.push(`${where}: 畫面與運算模組不能用 Node 的內建模組：${spec}`);
        } else if (group === 'standalone' && spec.startsWith('@istock/')) {
          problems.push(`${where}: 這個套件要能獨立，不能引用 ${spec}`);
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

/** 只有某個作業系統才有的工具與介面（寫在字串裡的，例如要執行的程式名稱）。reg、cmd 太短，只在整個字串就是它，或後面接子指令、參數時算。 */
const PLATFORM_STRINGS = /\b(?:powershell|pwsh|icacls|powercfg|winsw|cmd\.exe|reg\.exe|sc\.exe|schtasks|wmic|takeown|whoami|taskkill|tasklist|netsh|system32|setthreadexecutionstate|protecteddata|cryptprotectdata|cryptunprotectdata|dpapi|launchctl|systemctl|loginctl|caffeinate|osascript|xdg-open)\b|^(?:reg|cmd)$|^cmd\s+\/[a-z]\b|\breg\s+(?:query|add|delete|import|export|save|load|copy|compare)\b|\bHK(?:LM|CU|CR|CC|U)[\\:]|\bHKEY_|\\\\[.?]\\pipe\\|^\/proc(?:\/|$)|\/proc\//i;
/** 只有某個作業系統才有的環境變數（Windows 的環境變數不分大小寫）。 */
const PLATFORM_ENV = /^(?:LOCALAPPDATA|APPDATA|PROGRAMDATA|ALLUSERSPROFILE|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|HOMEDRIVE|HOMEPATH|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|COMMONPROGRAMFILES|COMPUTERNAME|PROCESSOR_ARCHITECTURE|XDG_[A-Z_]+)$/i;
/** 只在讀環境變數時才算的名稱（單獨的字串 'OS' 太常見，不算）：Windows 才有 OS=Windows_NT。 */
const ENV_ONLY = /^OS$/i;
/** 改檔案權限位元的函式。 */
const CHMOD = new Set(['chmod', 'chmodSync', 'fchmod', 'fchmodSync', 'lchmod', 'lchmodSync']);
/** process 上只有 POSIX 系統才有的函式（Windows 上是 undefined）。 */
const PROCESS_POSIX = new Set(['getuid', 'geteuid', 'getgid', 'getegid', 'getgroups', 'setuid', 'seteuid', 'setgid', 'setegid', 'setgroups', 'initgroups']);
/** 要追的模組：node:os 與 node:process（process 也是全域的）。probes 是會判斷作業系統、或只有某個系統才有的名稱。 */
const MODULES = new Map([['os', 'os'], ['node:os', 'os'], ['process', 'process'], ['node:process', 'process']]);
const PROBES = {
  os: new Set(['platform', 'type', 'release', 'version', 'machine']),
  process: new Set(['platform', ...PROCESS_POSIX]),
};
/** 載入模組的呼叫：require('os')、import('node:os')、process.getBuiltinModule('os')。node: 開頭的，叫什麼名字的函式都算（例如 createRequire 拿到的）。 */
const LOADERS = new Set(['require', 'import', 'getBuiltinModule']);
/** 用 Windows 路徑規則的模組。 */
const WIN32_PATH_MODULES = new Set(['path/win32', 'node:path/win32']);
/** 拿 path.sep 和這些比，等於在判斷作業系統。 */
const SEPARATORS = new Set(['\\', '/']);
const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const DECLARATION_START = new Set(['const', 'let', 'var', 'return']);

/** 判斷作業系統的名稱被用到時的說明。 */
const probeWhat = (kind, name, via) => (kind === 'process' && name !== 'platform' ? `用只有 POSIX 系統才有的 ${via}${name}` : `直接判斷作業系統（${via}${name}）`);
const unknownUse = (spec) => `載入 ${spec} 之後看不出用了哪個函式：先取一個名稱（const x = …）或用 import { … } from，檢查才看得到`;

/**
 * 一段程式裡判斷作業系統、只有某個系統才有的東西。
 * 看得到的寫法：process.platform、process?.platform、process['platform']、const { platform } = process、從 node:process 引用；
 * node:os 的 platform()、type()、release()、version()、machine()，不管是 import、require、import()、process.getBuiltinModule()、
 * 解構、另取名稱（有型別註記也算），還是直接接在載入的呼叫後面；path.win32、node:path/win32；拿 sep 和 '\\' 或 '/' 比；
 * 只有某個系統才有的環境變數（點、中括號、解構都算）與工具（樣板字串拼出來的也算）；改檔案的權限位元；process 上只有 POSIX 才有的函式。
 * node:os、node:process 載入之後看不出拿去做什麼的（.then、傳給函式、轉出整個模組），一律擋。
 * 看不到的（技術債另記）：已經取好名稱的 process、node:os 再傳給函式或放進物件（Reflect.get、globalThis['process']）、用變數當屬性名稱、
 * 先用後取名（函式在上、const p = process 在下）。
 * @param {string} text
 * @returns {{ line: number, what: string }[]}
 */
export function findPlatformUses(text) {
  const tokens = tokenize(text);
  /** @type {{ line: number, what: string }[]} */
  const found = [];
  const add = (line, what) => found.push({ line, what });
  /** 這段程式裡指到 node:os、process、環境變數的名稱（包括另取的名稱，例如 const p = process）。 */
  const names = { os: new Set(), process: new Set(['process']), env: new Set(['env']) };
  const v = (at) => tokens[at]?.value;
  const isPunct = (at, value) => tokens[at]?.kind === 'punct' && tokens[at].value === value;
  const isWord = (at, value) => tokens[at]?.kind === 'word' && (value === undefined || tokens[at].value === value);

  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'string') {
      const kind = MODULES.get(t.value);
      if (kind) {
        if (isLoaderCall(k)) { moduleCall(k, kind); continue; }
        if (isWord(k - 1, 'from')) { importClause(k, kind); continue; }
        if (t.value.startsWith('node:')) { add(t.line, unknownUse(t.value)); continue; }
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
      // 有 ${ } 的樣板字串的文字部分：拼出來的指令（`icacls "${file}"`、`reg query ${key}`）
      if (t.value === '`' && t.text && PLATFORM_STRINGS.test(t.text)) add(t.line, '呼叫只有某個作業系統才有的工具或介面');
      if (t.value === '=' && !isPunct(k + 1, '=') && !isPunct(k + 1, '>') && !['=', '!', '<'].includes(v(k - 1) ?? '')) assignment(k);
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
    if (names.process.has(base) && PROBES.process.has(name)) add(line, probeWhat('process', name, `${base}.`));
    else if (names.os.has(base) && PROBES.os.has(name)) add(line, probeWhat('os', name, `${base}.`));
    else if (names.env.has(base) && (PLATFORM_ENV.test(name) || ENV_ONLY.test(name))) add(line, `讀只有某個作業系統才有的環境變數 ${name}`);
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

  /** 字串 tokens[at] 是不是載入模組的呼叫的第一個參數：require('os')、import('node:os', 選項)、process.getBuiltinModule('os')。 */
  function isLoaderCall(at) {
    return isPunct(at - 1, '(') && isWord(at - 2) && (LOADERS.has(v(at - 2)) || v(at).startsWith('node:')) && (isPunct(at + 1, ')') || isPunct(at + 1, ','));
  }

  /** import … from 'node:os' 與 export … from 'node:os'：從 import 或 export 往後看引用了哪些名稱。 */
  function importClause(k, kind) {
    const spec = v(k).startsWith('node:') ? v(k) : `node:${v(k)}`;
    let s = k - 2;
    while (s >= 0 && !isWord(s, 'import') && !isWord(s, 'export') && !isPunct(s, ';')) s--;
    if (!isWord(s, 'import') && !isWord(s, 'export')) { add(tokens[k].line, unknownUse(spec)); return; }
    const isExport = isWord(s, 'export');
    // import type …、export type …：只有型別，執行時不載入
    if (isWord(s + 1, 'type') && !isPunct(s + 2, ',') && !isWord(s + 2, 'from')) return;
    for (let j = s + 1; j < k - 1; j++) {
      if (isPunct(j, '*')) {
        if (isExport) add(tokens[j].line, `整個轉出 ${spec}：別的檔就看不出用了哪個函式`);
        else if (isWord(j + 1, 'as') && isWord(j + 2)) names[kind].add(v(j + 2));
        j += 2;
      } else if (isPunct(j, '{')) {
        const close = matchingClose(j);
        if (close < 0) return;
        for (const [start] of segments(j, close)) specifier(start, kind, spec, isExport);
        j = close;
      } else if (isWord(j) && !isExport) names[kind].add(v(j)); // import os from 'node:os'
    }
  }

  /** import { a, b as c, type d } 的一項。 */
  function specifier(at, kind, spec, isExport) {
    // { type x }：只引用型別；{ type }、{ type as t }：引用名為 type 的函式
    if (isWord(at, 'type') && (isWord(at + 1) || tokens[at + 1]?.kind === 'string') && !isWord(at + 1, 'as')) return;
    const name = v(at);
    const alias = isWord(at + 1, 'as') ? v(at + 2) : name;
    if (PROBES[kind].has(name)) add(tokens[at].line, probeWhat(kind, name, `從 ${spec} 引用 `));
    else if (name === 'default' && isExport) add(tokens[at].line, `整個轉出 ${spec}：別的檔就看不出用了哪個函式`);
    else if (name === 'default') names[kind].add(alias);
    else if (kind === 'process' && name === 'env' && !isExport) names.env.add(alias);
  }

  /** require('os')、import('node:os')、process.getBuiltinModule('os')：看結果拿去做什麼。 */
  function moduleCall(k, kind) {
    const line = tokens[k].line;
    const spec = v(k).startsWith('node:') ? v(k) : `node:${v(k)}`;
    let start = k - 2;
    while (isPunct(start - 1, '.') && isWord(start - 2)) start -= 2;
    let before = start - 1;
    let close = matchingClose(k - 1);
    if (close < 0) { add(line, unknownUse(spec)); return; }
    for (;;) {
      if (isWord(before, 'await')) before--;
      else if (isPunct(before, '(') && isPunct(close + 1, ')')) { before--; close++; }
      else break;
    }
    const after = close + 1;
    // 直接接在後面：require('os').platform()、(await import('os')).type()、import('os').then(…)、require('os')[x]
    let name;
    if (isPunct(after, '.') && isWord(after + 1)) name = v(after + 1);
    else if (isPunct(after, '?') && isPunct(after + 1, '.') && isWord(after + 2)) name = v(after + 2);
    else if (isPunct(after, '[')) name = tokens[after + 1]?.kind === 'string' && isPunct(after + 2, ']') ? v(after + 1) : '';
    if (name !== undefined) {
      if (PROBES[kind].has(name)) add(line, probeWhat(kind, name, `${spec} 的 `));
      else if (name === 'then' || name === 'default' || name === '') add(line, unknownUse(spec));
      return;
    }
    if (isPunct(before, '=') && !['=', '!', '<'].includes(v(before - 1) ?? '')) {
      const target = assignTarget(before);
      if (target?.names || target?.pattern !== undefined) return; // 由 assignment() 記名稱或看解構
    }
    if (isWord(before, 'typeof')) return; // 型別：typeof import('node:os')
    add(line, unknownUse(spec));
  }

  function checkEnvName(name, line) {
    if (PLATFORM_ENV.test(name) || ENV_ONLY.test(name)) add(line, `讀只有某個作業系統才有的環境變數 ${name}`);
  }

  /**
   * = 左邊：記成另取名稱的名稱（names，有型別註記也算）、解構，或都不是（例如 this.x = …）就 undefined。
   * 分不出 a: b = … 是型別註記還是解構改名（{ env: e = process.env }）、case 標籤（case 1: p = process）時，兩個名稱都記（多記的名稱在同一個檔剛好又拿來取 platform 這類時會多擋，是大聲的誤擋）。
   */
  function assignTarget(eq) {
    let j = eq - 1;
    if (isPunct(j, '}')) {
      const open = matchingOpen(j);
      // { K }: { … } = …：冒號前面是 }，一定是「解構: 型別」，看那個解構。
      // e: { [k: string]: string } = … 的型別註記，和 { env: { OS } = process.env } 的巢狀解構加預設值分不出來：名稱與解構都看
      if (open > 0 && isPunct(open - 1, ':')) { const d = declared(open - 1); return { pattern: d?.pattern ?? j, names: d?.names }; }
      // p: A & { x: 1 } = …、e: { a: 1 } | { b: 2 } = …：型別的一部分，往回找冒號（下面的迴圈）
      if (!(open > 0 && (isPunct(open - 1, '|') || isPunct(open - 1, '&')))) return { pattern: j };
    }
    if (isWord(j)) {
      // x = …；a.b = … 是改屬性；name: Type = …、name: NodeJS.Process = …、name: typeof process = … 是型別註記
      let s = j;
      while (isPunct(s - 1, '.') && isWord(s - 2)) s -= 2;
      const typeOperator = isWord(s - 1, 'typeof') || isWord(s - 1, 'keyof');
      if (isPunct(s - 1, ':')) {
        const target = declared(s - 1);
        return s === j ? { pattern: target?.pattern, names: [...(target?.names ?? []), v(j)] } : target;
      }
      if (!isPunct(s - 1, '|') && !isPunct(s - 1, '&') && !typeOperator) return s === j ? { names: [v(j)] } : undefined;
    }
    // 其他的型別註記：name: Map<A, B> = …、name: string[] = …、name: A | B = …
    let depth = 0;
    for (let steps = 0; j >= 0 && steps < 80; j--, steps++) {
      const t = tokens[j];
      if (t.kind === 'word') { if (depth === 0 && DECLARATION_START.has(t.value)) return undefined; continue; }
      if (t.kind !== 'punct') continue;
      if (CLOSERS.has(t.value) || t.value === '>') depth++;
      else if (OPENERS.has(t.value) || t.value === '<') { if (--depth < 0) return undefined; }
      else if (depth === 0 && (t.value === ';' || t.value === ',' || t.value === '=')) return undefined;
      else if (depth === 0 && t.value === ':') return declared(j);
    }
    return undefined;
  }

  /** 型別註記的冒號前面：宣告的名稱（class 的可選欄位 p?: … 也算）或解構。 */
  function declared(colon) {
    let n = colon - 1;
    if (isPunct(n, '?')) n--;
    if (isPunct(n, '}')) return { pattern: n };
    if (isWord(n) && v(n) !== '0' && !isPunct(n - 1, '.')) return { names: [v(n)] }; // case 1: 的數字不算名稱
    return undefined;
  }

  /** 右邊是 node:os、process 或環境變數時，記下另取的名稱，或看解構取了哪些。 */
  function assignment(k) {
    const target = assignTarget(k);
    if (!target) return;
    const source = sourceAt(k + 1);
    if (!source) return;
    for (const name of target.names ?? []) names[source].add(name);
    if (target.pattern !== undefined) {
      const open = matchingOpen(target.pattern);
      if (open >= 0) checkPattern(pattern(open, target.pattern), source);
    }
  }

  /** = 右邊的東西：'os'、'process'、'env'，或都不是就 undefined。 */
  function sourceAt(at) {
    let j = at;
    while (isPunct(j, '(') || isWord(j, 'await')) j++;
    if (!isWord(j)) return undefined;
    const end = chainEnd(j);
    // require('os')、import('node:os')、process.getBuiltinModule('os')
    if (isPunct(end + 1, '(')) return tokens[end + 2]?.kind === 'string' && isLoaderCall(end + 2) ? MODULES.get(v(end + 2)) : undefined;
    if (isPunct(end + 1, '[') || (isPunct(end + 1, '?') && isPunct(end + 2, '.'))) return undefined;
    const first = v(j);
    const last = v(end);
    if (end === j) return names.process.has(first) ? 'process' : names.os.has(first) ? 'os' : names.env.has(first) ? 'env' : undefined;
    if (first === 'globalThis' && end === j + 2 && names.process.has(last)) return 'process';
    return last === 'env' ? 'env' : undefined;
  }

  /** 從右括號往回找對應的左括號（要是大括號）。 */
  function matchingOpen(close) {
    let depth = 0;
    for (let j = close; j >= 0; j--) {
      if (tokens[j].kind !== 'punct') continue;
      if (CLOSERS.has(tokens[j].value)) depth++;
      else if (OPENERS.has(tokens[j].value) && --depth === 0) return tokens[j].value === '{' ? j : -1;
    }
    return -1;
  }

  /** 從左括號往後找對應的右括號。 */
  function matchingClose(open) {
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
      if (tokens[j].kind !== 'punct') continue;
      if (OPENERS.has(tokens[j].value)) depth++;
      else if (CLOSERS.has(tokens[j].value) && --depth === 0) return j;
    }
    return -1;
  }

  /** 大括號裡用最外層的逗號分開的每一段：[開始, 結束（不含）]。 */
  function segments(open, close) {
    const out = [];
    let start = open + 1;
    let depth = 0;
    for (let j = open + 1; j <= close; j++) {
      if (j < close && tokens[j].kind === 'punct' && OPENERS.has(tokens[j].value)) depth++;
      else if (j < close && tokens[j].kind === 'punct' && CLOSERS.has(tokens[j].value)) depth--;
      else if (j === close || (depth === 0 && isPunct(j, ','))) {
        if (j > start) out.push([start, j]);
        start = j + 1;
      }
    }
    return out;
  }

  /** 解構 { a, b: c, d = 1, e: { f }, ...g } 的每一項。 */
  function pattern(open, close) {
    return segments(open, close).map(([start]) => entry(start));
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
      if (e.rest !== undefined) { names[source].add(e.rest); continue; }
      if (source === 'env') checkEnvName(e.key, e.line);
      else if (PROBES[source].has(e.key)) add(e.line, probeWhat(source, e.key, `從 ${source === 'os' ? 'node:os' : 'process'} 取出 `));
      else if (source === 'process' && e.key === 'env' && e.nested) checkPattern(e.nested, 'env');
      else if (source === 'process' && e.key === 'env' && e.alias) names.env.add(e.alias);
      else if (e.key === 'default' && e.nested) checkPattern(e.nested, source);
      else if (e.key === 'default' && e.alias) names[source].add(e.alias);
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
