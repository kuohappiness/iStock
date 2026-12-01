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
        if (text[i] === '\\') { i += 2; continue; }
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

/** 只有某個作業系統才有的工具與介面（寫在字串裡的，例如要執行的程式名稱）。 */
const PLATFORM_STRINGS = /\b(?:powershell|pwsh|icacls|powercfg|winsw|cmd\.exe|reg\.exe|sc\.exe|schtasks|wmic|takeown|setthreadexecutionstate|protecteddata|cryptprotectdata|cryptunprotectdata|dpapi|launchctl|systemctl|loginctl|caffeinate)\b|\\\\[.?]\\pipe\\|^\/proc(?:\/|$)|\/proc\//i;
/** 只有某個作業系統才有的環境變數。 */
const PLATFORM_ENV = /^(?:LOCALAPPDATA|APPDATA|PROGRAMDATA|ALLUSERSPROFILE|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|XDG_[A-Z_]+)$/i;
/** 改檔案權限位元的函式。 */
const CHMOD = new Set(['chmod', 'chmodSync', 'fchmod', 'fchmodSync', 'lchmod', 'lchmodSync']);
/** node:os 裡判斷作業系統的函式。 */
const OS_PROBES = new Set(['platform', 'type', 'release', 'version', 'machine']);

/**
 * 一段程式裡判斷作業系統、只有某個系統才有的東西。
 * @param {string} text
 * @returns {{ line: number, what: string }[]}
 */
export function findPlatformUses(text) {
  const tokens = tokenize(text);
  const found = [];
  /** 引用 node:os 時取的名稱（import os from、import * as os from、const os = require('node:os')）。 */
  const osNames = new Set();
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.kind === 'string' && (t.value === 'node:os' || t.value === 'os')) {
      // 往回找這個引用的 import 子句或 require 的變數名稱。
      let j = k - 1;
      if (tokens[j]?.value === 'from') {
        for (j = k - 2; j >= 0 && tokens[j].value !== 'import' && tokens[j].value !== ';'; j--) {
          const w = tokens[j];
          if (w.kind !== 'word' || w.value === 'type' || w.value === 'as') continue;
          // import { platform as p }：引用的名稱是 platform（擋下）；import * as os、import os：之後的 os.platform() 擋下。
          if (tokens[j - 1]?.value !== 'as' && OS_PROBES.has(w.value)) found.push({ line: w.line, what: `從 node:os 引用 ${w.value}` });
          else osNames.add(w.value);
        }
      } else if (tokens[j]?.value === '(' && tokens[j - 1]?.value === 'require' && tokens[j - 2]?.value === '=' && tokens[j - 3]?.kind === 'word') {
        osNames.add(tokens[j - 3].value);
      }
      continue;
    }
    if (t.kind === 'string') {
      if (PLATFORM_STRINGS.test(t.value)) found.push({ line: t.line, what: '呼叫只有某個作業系統才有的工具或介面' });
      else if (PLATFORM_ENV.test(t.value)) found.push({ line: t.line, what: `讀只有某個作業系統才有的環境變數 ${t.value}` });
      continue;
    }
    if (t.kind !== 'word') continue;
    const prev = tokens[k - 1];
    const memberOf = prev?.value === '.' ? tokens[k - 2] : undefined;
    if (t.value === 'platform' && memberOf?.value === 'process') found.push({ line: t.line, what: '直接判斷作業系統（process.platform）' });
    else if (memberOf?.kind === 'word' && osNames.has(memberOf.value) && OS_PROBES.has(t.value)) found.push({ line: t.line, what: `直接判斷作業系統（${memberOf.value}.${t.value}）` });
    else if (CHMOD.has(t.value)) found.push({ line: t.line, what: `改檔案的權限位元（${t.value}）` });
    else if (t.value === 'mode' && tokens[k + 1]?.value === ':' && tokens[k + 2]?.value === '0' && tokens[k + 2]?.kind === 'word') found.push({ line: t.line, what: '設檔案的權限位元（mode）' });
    else if (PLATFORM_ENV.test(t.value) && (memberOf?.value === 'env' || prev?.value === '.')) found.push({ line: t.line, what: `讀只有某個作業系統才有的環境變數 ${t.value}` });
  }
  return found;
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
