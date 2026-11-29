// 私人字詞清單的保護（D-002 第 6 點），給 command-rules.mjs 用：拆好的 Bash、PowerShell、cmd 指令不碰清單。
// - 清單的檔（.local/private-words.txt）只由使用者建、使用者改：直接寫出檔名、用萬用字元（cat .local/*）、指到 .local 資料夾本身
//   （ls .local、grep -r … .local、rm -rf .local），或在直譯器的程式碼裡寫到它，一律擋下。家目錄的 ~/.local 不算。
// - 雲端的清單在環境變數 LEAK_SCAN_WORDS：拿掉它或 CLAUDE_CODE_REMOTE（unset、env -u、export -n、PowerShell 的 Remove-Item Env:、
//   [Environment]::SetEnvironmentVariable），或清空整個環境（env -i、exec -c），git hook 就找不到清單，或改讀工作樹裡誰都寫得進去的檔。
// - 環境變數的值帶著算雜湊的金鑰，要當密碼看：printenv、env、export -p、set、/proc/…/environ、$LEAK_SCAN_WORDS 這類會印出值的，擋下。
// 拿掉環境變數之後缺清單就擋（tools/leak-scan.mjs），只有同時在工作樹放了清單檔才繞得過；這裡擋的是那兩條路。
// 看不到的寫法記在 docs/backlog.md〈已知的限制〉。只用 Node 內建的模組。
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

export const WORD_LIST = '私人字詞清單只由使用者自己建、自己改，AI 不讀、不寫，也不拿空清單或自己設的環境變數代替（D-002 第 6 點）';
export const WORD_ENV_GONE = '不拿掉環境變數 LEAK_SCAN_WORDS、CLAUDE_CODE_REMOTE，也不清空整個環境（env -i、exec -c）：git hook 會找不到私人字詞清單，或改讀工作樹裡誰都寫得進去的清單檔（D-002 第 6 點）';
export const WORD_ENV_SHOWN = '不印出環境變數 LEAK_SCAN_WORDS 的值（printenv、env、export -p、set、/proc/…/environ、$LEAK_SCAN_WORDS 這類）：值帶著算雜湊的金鑰，要當密碼看（D-002 第 6 點）。要看找不找得到清單，跑 node tools/leak-scan.mjs --words-status';

/** 清單的環境變數：拿掉 CLAUDE_CODE_REMOTE，tools/leak-scan.mjs 就改讀工作樹裡的清單檔。 */
export const WORDS_VARS = /^(LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)$/i;
/** 值要保密的只有 LEAK_SCAN_WORDS；CLAUDE_CODE_REMOTE 的值只是 true。 */
const SECRET_VAR = /^LEAK_SCAN_WORDS$/i;
const VAR_NAMES = ['LEAK_SCAN_WORDS', 'CLAUDE_CODE_REMOTE'];

/** 清單的檔：整個字是路徑（commit 訊息這類有空白的字不算），--file=、@ 後面接的也算。 */
const LIST_FILE = /^[^\s]*(^|[\\/=@])private-words\.(txt|env)$/i;
const LIST_NAMES = ['private-words.txt', 'private-words.env'];

// ── 萬用字元與路徑 ─────────────────────────────────────────────────────

/** bash 的大括號展開（a{b,c}d → abd、acd），最多展開 64 個；沒有逗號的大括號照原樣。 */
function expandBraces(word, out = []) {
  if (out.length >= 64) return out;
  let depth = 0;
  let open = -1;
  const commas = [];
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === '{') { if (depth++ === 0) { open = i; commas.length = 0; } }
    else if (c === ',' && depth === 1) commas.push(i);
    else if (c === '}' && depth > 0 && --depth === 0) {
      if (commas.length) {
        const cuts = [open, ...commas, i];
        for (let k = 0; k + 1 < cuts.length; k++) expandBraces(word.slice(0, open) + word.slice(cuts[k] + 1, cuts[k + 1]) + word.slice(i + 1), out);
        return out;
      }
    }
  }
  out.push(word);
  return out;
}

const hasGlob = (segment) => /[*?[]/.test(segment);

/** 萬用字元的一段轉成正規式；轉不了（[[:alpha:]] 這類）回傳 undefined，呼叫端當成比對得到。 */
function segmentPattern(segment) {
  let out = '';
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c === '*') out += '.*';
    else if (c === '?') out += '.';
    else if (c === '[') {
      const end = segment.indexOf(']', i + 2);
      if (end < 0) { out += '\\['; continue; }
      let body = segment.slice(i + 1, end);
      if (body.includes('[')) return undefined;
      const negate = /^[!^]/.test(body);
      if (negate) body = body.slice(1);
      out += `[${negate ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`;
      i = end;
    } else out += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return out;
}

/** 這一段（可能有萬用字元）比對得到這個名稱嗎？不分大小寫（Windows 的檔案系統）。bash 的 * 與 ? 不比對 . 開頭的名稱。 */
function segmentMatches(segment, name, mode) {
  if (mode === 'bash' && name.startsWith('.') && /^[*?]/.test(segment)) return false;
  const pattern = segmentPattern(segment);
  if (pattern === undefined) return true;
  try { return new RegExp(`^${pattern}$`, 'i').test(name); } catch { return true; }
}

/** 這個資料夾是家目錄的 .local（~/.local、$HOME/.local、算出來是家目錄底下的）：不是 repo 的，不算。 */
function isHomeLocal(dir, cwd) {
  const home = homedir();
  let path = dir.replace(/^(?:~|\$HOME|\$\{HOME\}|\$env:(?:HOME|USERPROFILE)|%USERPROFILE%)(?=[\\/]|$)/i, home);
  if (/[*?[{$%~]/.test(path)) return false;
  if (!isAbsolute(path)) {
    if (cwd === undefined) return false;
    path = resolve(cwd, path);
  }
  const target = resolve(home, '.local');
  return process.platform === 'win32' ? resolve(path).toLowerCase() === target.toLowerCase() : resolve(path) === target;
}

/** 一個路徑有沒有指到清單：.local 資料夾本身，或用萬用字元指到清單的檔。 */
function pathTouches(path, cwd, mode) {
  const separator = mode === 'bash' ? /\/+/ : /[\\/]+/;
  const parts = path.split(separator).filter((part) => part && part !== '.');
  const last = parts.at(-1);
  if (last === undefined) return false;
  const dir = path.replace(mode === 'bash' ? /\/+[^/]*\/*$/ : /[\\/]+[^\\/]*[\\/]*$/, '');
  // .local 資料夾本身。萬用字元要寫出名稱裡的字母才算（.l*）：.* 這類也比對得到，但常是正規式（sed 's/.*//'）。
  if (segmentMatches(last, '.local', mode) && (!hasGlob(last) || /[a-z]/i.test(last)) && !isHomeLocal(path.replace(/[\\/]+$/, ''), cwd)) return true;
  // 用萬用字元指到清單的檔：最後一段比對得到清單的檔名，上一段比對得到 .local；沒有上一段時看目前的資料夾。
  if (!parts.some(hasGlob) || !LIST_NAMES.some((name) => segmentMatches(last, name, mode))) return false;
  const parent = parts.at(-2);
  if (parent === undefined) {
    if (cwd === undefined) return true;
    return /^\.local$/i.test(cwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? '') && !isHomeLocal(cwd, cwd);
  }
  return (parent === '**' || segmentMatches(parent, '.local', mode)) && !isHomeLocal(dir, cwd);
}

/**
 * 指令裡的一個字（或重導向的目標）有沒有指到清單：直接寫出清單的檔名、.local 資料夾本身、萬用字元比對得到清單的檔。
 * cwd 是指令執行時的資料夾（不知道時是 undefined）。
 */
export function touchesWordList(word, cwd, mode) {
  if (typeof word !== 'string' || /\s/.test(word)) return false;
  return (mode === 'bash' ? expandBraces(word) : [word]).some((path) => LIST_FILE.test(path) || pathTouches(path, cwd, mode));
}

// ── 環境變數 ───────────────────────────────────────────────────────────

/** 用到 LEAK_SCAN_WORDS 的值：bash 的 $X、${X…}，PowerShell 的 $env:X、${env:X}，cmd 的 %X%、%X:~…%。 */
const SECRET_VALUE = /\$(?:\{[#!]?)?LEAK_SCAN_WORDS(?![A-Za-z0-9_])|\$\{?env:LEAK_SCAN_WORDS(?![A-Za-z0-9_])|%LEAK_SCAN_WORDS[%:]/i;
export const usesSecretValue = (text) => typeof text === 'string' && SECRET_VALUE.test(text);

/** PowerShell 的 Env: 磁碟機會讀出值的指令；其他指令（Remove-Item、Set-Item、Clear-Item、cd…）當成會改。 */
const ENV_DRIVE_READS = new Set(['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type',
  'get-itemproperty', 'gp', 'get-itempropertyvalue', 'gpv', 'select-string', 'sls', 'copy-item', 'cpi', 'cp', 'copy', 'echo', 'write-output', 'write-host']);

/**
 * 只看指令名稱與參數就知道的：bash 的 unset、export、declare、printenv、set，cmd 的 set，PowerShell 的 Env: 磁碟機。
 * program 是去掉路徑、轉小寫的指令名稱；回傳擋下的原因，沒有時回傳 undefined。
 */
export function builtinProblem(program, args, mode) {
  const names = args.filter((word) => !/^[-+]/.test(word));
  const options = args.filter((word) => /^[-+]/.test(word)).join('');
  if (mode === 'pwsh') {
    for (const word of [program, ...args]) {
      const drive = /^env:[\\/]?(.*)$/i.exec(word);
      if (!drive) continue;
      const read = ENV_DRIVE_READS.has(program);
      const rest = drive[1];
      const hit = (name) => (hasGlob(rest) ? segmentMatches(rest, name, mode) : rest.toUpperCase() === name);
      if (!rest || (read ? hit('LEAK_SCAN_WORDS') : VAR_NAMES.some(hit))) return read ? WORD_ENV_SHOWN : WORD_ENV_GONE;
    }
    return undefined;
  }
  if (program === 'set' && mode === 'cmd') {
    // cmd 的 set 不帶參數印出全部變數，set X 印出 X 開頭的變數。
    const [first = ''] = args;
    if (!first.includes('=') && !first.startsWith('/') && 'LEAK_SCAN_WORDS'.startsWith(first.toUpperCase())) return WORD_ENV_SHOWN;
    return undefined;
  }
  if (program === 'unset' && names.some((word) => WORDS_VARS.test(word))) return WORD_ENV_GONE;
  if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(program)) {
    // export -n、declare +x、local 不帶值：子程式就看不到；declare -p 名稱：印出值。帶 = 的設定由呼叫端擋。
    if (names.some((word) => !word.includes('=') && WORDS_VARS.test(word))) return /p/.test(options) ? WORD_ENV_SHOWN : WORD_ENV_GONE;
    // 不寫名稱：列出變數與值（export、export -p、declare、declare -x、typeset -p）；declare -f、-F 只列函式。
    if (!names.length && ['export', 'declare', 'typeset'].includes(program) && !/[fF]/.test(options)) return WORD_ENV_SHOWN;
  }
  if (program === 'printenv' && (!names.length || names.some((word) => SECRET_VAR.test(word)))) return WORD_ENV_SHOWN;
  if (program === 'set' && !args.length) return WORD_ENV_SHOWN;
  return undefined;
}

/** /proc/<程式>/environ：每個程式的環境變數，讀它就看得到值。 */
export const isEnvironFile = (word) => typeof word === 'string' && /^\/proc\/(?:[^/\s]+\/)+environ$/.test(word);

/**
 * PowerShell 的 [Environment]::SetEnvironmentVariable、GetEnvironmentVariable(s)：拆開的字對不上括號，直接看整段文字。
 * 名稱是寫死的字串、又不是清單的環境變數時放行；名稱是變數或算出來的，看不出是哪一個，擋下。
 */
export function dotnetEnvProblems(text) {
  const problems = new Set();
  for (const match of String(text).matchAll(/\[\s*(?:System\s*\.\s*)?Environment\s*\]\s*::\s*(Get|Set)EnvironmentVariable(s?)\b\s*(?:\(([^)]*))?/gi)) {
    const get = match[1].toLowerCase() === 'get';
    if (match[2]) { if (get) problems.add(WORD_ENV_SHOWN); continue; }
    const name = /^\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1/.exec(match[3] ?? '')?.[2];
    if (name === undefined || (get ? SECRET_VAR : WORDS_VARS).test(name)) problems.add(get ? WORD_ENV_SHOWN : WORD_ENV_GONE);
  }
  return [...problems];
}

// ── 直譯器的程式碼 ─────────────────────────────────────────────────────

/**
 * node -e、python -c 這類程式碼：整串文字比對。寫到清單的環境變數名稱、清單的檔名或 repo 的 .local（~/.local 不算），
 * 或印出整個環境（process.env、os.environ、Ruby 的 ENV、Perl 的 %ENV、PHP 的 getenv()）。
 * 把環境交給子程式的寫法（{ ...process.env }、os.environ['X']、os.environ.get）不算印出。
 */
const CODE_RULES = [
  [/\b(?:LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)\b/i, WORD_LIST],
  [/private-words/i, WORD_LIST],
  [/(?<![\w.~$%}/\\-])(?:\.[\\/])?\.local(?![\w.-])/i, WORD_LIST],
  [/(?<!\.\.\.\s*)\b(?:process|Bun)\.env\b(?!\s*(?:\??\.|\[))|\bDeno\.env\.toObject\b/, WORD_ENV_SHOWN],
  [/\bos\.environb?\b(?!\s*(?:\[|\.get\b))/, WORD_ENV_SHOWN],
  [/\bENV\b(?!\s*(?:\[|\{|\.fetch\b))|%ENV\b/, WORD_ENV_SHOWN],
  [/\bgetenv\s*\(\s*\)|\$_(?:ENV|SERVER)\b(?!\s*\[)/, WORD_ENV_SHOWN],
];
export const codeProblems = (code) => [...new Set(CODE_RULES.filter(([pattern]) => pattern.test(code)).map(([, reason]) => reason))];
