// 模組邊界的檢查（D-004 第 8 點、docs/tasks/skeleton.md 第 1 段）：modules/*、adapters/* 只能引用
// 自己資料夾裡的檔、@istock/sdk，以及自己的 package.json 列出的外部套件。
// Node 找套件時會一路往上層資料夾找，根目錄裝的套件模組也引用得到，所以不靠 pnpm 擋，這裡自己比對每個引用。
// 不依賴 TypeScript 編譯器的程式介面：自己寫一個小的掃描器，跳過註解、字串、樣板字串與正規表示式，找出
// import … from、import '…'、export … from、import(…)、require(…)、import x = require(…) 的對象。
// 💡 Node 的內建模組（node: 開頭）：轉接器（只跑在伺服器）與每個模組的 tests/ 可以用，畫面與運算模組不行；一律要寫 node: 開頭。
// 只用 Node 內建的模組，Node 20 以上直接跑，不用裝套件。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const CODE = /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.local']);
const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * 一段程式裡的引用：{ spec, line } 是寫成字串的對象；{ dynamic: true, line } 是 import(變數) 或 require(變數) 這種看不出對象的。
 * @param {string} text
 */
export function findImports(text) {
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
      const arg = tokens[k + 2];
      const close = tokens[k + 3];
      if (arg?.kind === 'string' && (close?.value === ')' || close?.value === ',')) found.push({ spec: arg.value, line: arg.line });
      else found.push({ dynamic: true, line: t.line });
    }
  }
  return found;
}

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

/**
 * 檢查整個 repo 的模組邊界。
 * @returns {string[]} 每個問題一行：「檔名:行: 說明」
 */
export function checkBoundary(root) {
  const problems = [];
  for (const { group, dir } of moduleDirs(root)) {
    const rel = (path) => posixPath(relative(root, path));
    const pkgPath = join(dir, 'package.json');
    if (!existsSync(pkgPath)) { problems.push(`${rel(dir)}: 模組資料夾要有自己的 package.json`); continue; }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const listed = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((key) => Object.keys(pkg[key] ?? {})));
    for (const name of listed) {
      if (name.startsWith('@istock/') && name !== '@istock/sdk') problems.push(`${rel(pkgPath)}: 模組只能相依 @istock/sdk，不能相依 ${name}`);
    }
    for (const file of listFiles(dir)) {
      const inTests = posixPath(relative(dir, file)).split('/').some((part) => ['tests', 'test', '__tests__'].includes(part));
      for (const found of findImports(readFileSync(file, 'utf8'))) {
        const where = `${rel(file)}:${found.line}`;
        if ('dynamic' in found) { problems.push(`${where}: 引用的對象要寫成字面的字串，檢查才看得到`); continue; }
        const { spec } = found;
        if (spec.startsWith('.')) {
          const target = resolve(dirname(file), spec);
          if (target !== dir && !target.startsWith(dir + sep)) problems.push(`${where}: 引用跑出自己的資料夾：${spec}`);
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
