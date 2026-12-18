// 私人字詞清單的保護（D-002 第 6 點），給 command-rules.mjs 用：拆好的 Bash、PowerShell、cmd 指令不碰清單。
// - 清單的檔（.local/private-words.txt，給別家 AI 的資料夾放雜湊檔 .local/private-words.hashes）只由使用者建、使用者改：
//   直接寫出檔名、用萬用字元（cat .local/*）、指到 .local 資料夾本身（ls .local、grep -r … .local、rm -rf .local），
//   或在直譯器的程式碼裡寫到它，一律擋下。家目錄的 ~/.local 不算。
// - 雜湊檔的金鑰在家目錄的 .istock-private/private-words.key：金鑰配上雜湊檔就猜得出字，同樣擋檔名、萬用字元與那個資料夾本身。
// - 產生清單的指令（tools/leak-scan.mjs 的 --hash-words、--hash-words-to）也只由使用者跑：AI 跑得動它，就能從自己放的空清單替別份 clone 簽一份空的。
// - 雲端的清單在環境變數 LEAK_SCAN_WORDS：拿掉它或 CLAUDE_CODE_REMOTE（unset、env -u、export -n、PowerShell 的 Remove-Item Env:、
//   [Environment]::SetEnvironmentVariable），或清空整個環境（env -i、exec -c），git hook 就找不到清單，或改讀工作樹裡誰都寫得進去的檔。
// - 換掉它們的值：X=…、X+=…、X[0]=…，不寫「名稱=值」的 read、mapfile、getopts、printf -v、wait -p、for、select、let、((…))、coproc，
//   經由別名或間接取值改到、讀到它們（declare -n r=X、declare -i n=X，${!r} 一律請 Claude 改寫）。git hook 就拿自編的清單比對。
// - 環境變數的值帶著算雜湊的金鑰，要當密碼看：printenv、env、export -p、set、/proc/…/environ、$LEAK_SCAN_WORDS 這類會印出值的，擋下。
// 拿掉環境變數之後缺清單就擋（tools/leak-scan.mjs），要同時在工作樹放了清單檔才繞得過；換成自編的值一步就繞得過。這裡兩種都擋，
// 但只看得到指令裡直接寫出來的：寫成腳本檔再執行、用變數拼出名稱這類刻意繞過的寫法擋不住。
// 看不到的寫法記在 docs/backlog.md〈已知的限制〉。只用 Node 內建的模組。
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

export const WORD_LIST = '私人字詞清單只由使用者自己建、自己改，AI 不讀、不寫，也不拿空清單或自己設的環境變數代替（D-002 第 6 點）';
export const WORD_ENV_GONE = '不拿掉環境變數 LEAK_SCAN_WORDS、CLAUDE_CODE_REMOTE，也不清空整個環境（env -i、exec -c）：git hook 會找不到私人字詞清單，或改讀工作樹裡誰都寫得進去的清單檔（D-002 第 6 點）';
export const WORD_ENV_SHOWN = '不印出環境變數 LEAK_SCAN_WORDS 的值（printenv、env、export -p、set、/proc/…/environ、$LEAK_SCAN_WORDS 這類）：值帶著算雜湊的金鑰，要當密碼看（D-002 第 6 點）。要看找不找得到清單，跑 node tools/leak-scan.mjs --words-status';
/** 不知道目前在哪個資料夾時的萬用字元：請 Claude 自己改寫法，不是請使用者動手（command-rules.mjs 的 selfFix）。 */
export const WORD_GLOB_CWD = '萬用字元前面沒寫資料夾，又看不出目前在哪個資料夾（cd 到變數、cd - 之後），就看不出會不會比對到私人字詞清單的檔（D-002 第 6 點）。把資料夾寫在萬用字元前面（ls "$TMP"/*.txt），或不先 cd';
/** 間接取值：看不出取的是哪個變數，請 Claude 直接寫出名稱。 */
export const WORD_INDIRECT = '不用 ${!名稱} 間接取值：看不出取的是哪個變數，可能讀到 LEAK_SCAN_WORDS 的值（D-002 第 6 點）。直接寫出要的變數（"$HOME"），或改用陣列、case 選值';
/** 大括號展開太多種：同上，請 Claude 自己改寫法。 */
export const WORD_BRACES = '一個字的大括號展開超過 1024 種，看不完會不會碰到私人字詞清單（D-002 第 6 點）。引號裡的 JSON 也算（分不出有沒有引號）：把資料用 Write 工具寫進檔，再傳檔名（curl -d @檔名、--body-file 檔名），或拆成幾個指令';

/**
 * 已知會誤擋的寫法（docs/backlog.md〈已知的限制〉）：擋下的訊息附上 Claude 自己改寫就能過的方法。
 * 只寫誤擋時的改法；真的要讀寫清單、拿掉或印出那兩個環境變數，照樣請使用者自己執行。
 */
export const WORD_HINTS = new Map([
  [WORD_LIST, '私人字詞清單那條如果只是提到這些字（搜尋文件、測試名稱、程式碼裡的字串、commit 訊息），不會讀寫清單、也不動那兩個環境變數：搜尋時把點寫成 \\.（grep -rn \'\\.local\' docs、git grep \'private-words\\.txt\'）；(( ))、[[ ]]、${…[…]} 裡寫到那兩個名稱時，把名稱移到括號外；commit 訊息、gh 的文字用 Write 工具寫進檔，再用 -F 檔名、--body-file 檔名；程式碼的字串改寫那段文字。不用請使用者動手。要看找不找得到清單，跑 node tools/leak-scan.mjs --words-status。'],
  [WORD_ENV_SHOWN, '印出環境變數那條如果是要把環境交給子程式，只取需要的變數：JS 寫 { ...process.env, X: \'1\' } 或 process.env.X，Python 寫 os.environ[\'X\'] 或 os.environ.get(\'X\')；不要把整個環境印出來。不用請使用者動手。'],
  [WORD_ENV_GONE, '拿掉環境變數那條如果是要測試乾淨的環境：用 env -u 只拿掉要測的變數（env -u HOME …），或把測試寫成檔，在程式裡 spawn 時自己給 env 並留著那兩個變數，不用請使用者動手。'],
]);

/** 清單的環境變數：拿掉 CLAUDE_CODE_REMOTE，tools/leak-scan.mjs 就改讀工作樹裡的清單檔。 */
export const WORDS_VARS = /^(LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)$/i;
/** 值要保密的只有 LEAK_SCAN_WORDS；CLAUDE_CODE_REMOTE 的值只是 true。 */
const SECRET_VAR = /^LEAK_SCAN_WORDS$/i;
const VAR_NAMES = ['LEAK_SCAN_WORDS', 'CLAUDE_CODE_REMOTE'];

/** 清單的檔：整個字是路徑，--file=、@ 後面接的也算。 */
const LIST_FILE = /(^|[\\/=@])private-words\.(txt|env|hashes|key)$/i;
/**
 * 有空白的字只有看起來是路徑時才看（/、~、./、..\、C:\、$HOME/、%USERPROFILE%\ 開頭）：Windows 的使用者資料夾常有空白；
 * commit 訊息這類有空白的文字不算。
 */
const PATH_START = /^(?:[\\/~]|\.{1,2}[\\/]|[A-Za-z]:[\\/]|\$(?:\{?HOME\}?|env:\w+)[\\/]|%\w+%[\\/])/i;
/** 有空白、又不像路徑的字：一段文字，不是要讀寫的檔。 */
const isProse = (word) => /\s/.test(word) && !PATH_START.test(word);
const LIST_NAMES = ['private-words.txt', 'private-words.env', 'private-words.hashes', 'private-words.key'];
/** 金鑰的資料夾（tools/leak-scan.mjs 的 KEY_DIR）：名稱只用在這裡，不分在哪一層都算。 */
const KEY_DIR = '.istock-private';
/** 產生清單的參數（tools/leak-scan.mjs 的 --hash-words、--hash-words-to）。 */
const HASH_WORDS = /^--hash-words(?:-to)?(?:=|$)/i;

// ── 萬用字元與路徑 ─────────────────────────────────────────────────────

/**
 * bash 的大括號展開（a{b,c}d → abd、acd），一個一個產生；沒有逗號的大括號照原樣。
 * from 之前已經看過、沒有要展開的大括號：換上一個選項之後從那組大括號的位置接著看，很長的字不用每次從頭看。
 */
function* expansions(word, from = 0) {
  let depth = 0;
  let open = -1;
  const commas = [];
  for (let i = from; i < word.length; i++) {
    const c = word[i];
    if (c === '{') { if (depth++ === 0) { open = i; commas.length = 0; } }
    else if (c === ',' && depth === 1) commas.push(i);
    else if (c === '}' && depth > 0 && --depth === 0 && commas.length) {
      const cuts = [open, ...commas, i];
      for (let k = 0; k + 1 < cuts.length; k++) yield* expansions(word.slice(0, open) + word.slice(cuts[k] + 1, cuts[k + 1]) + word.slice(i + 1), open);
      return;
    }
  }
  yield word;
}

const MAX_BRACES = 1024;
/**
 * 展開後有沒有一個字讓 test 回傳 true（bash 才展開）：有就是 true，都沒有是 false，展開超過 1024 種還沒找到時回傳 undefined。
 * 邊產生邊比對，找到就停。分不出字有沒有引號（引號裡的 JSON 也展開），所以上限放寬，超過才另外擋。
 */
function someExpansion(word, mode, test) {
  if (mode !== 'bash') return test(word);
  let count = 0;
  for (const text of expansions(word)) {
    if (++count > MAX_BRACES) return undefined;
    if (test(text)) return true;
  }
  return false;
}

const hasGlob = (segment) => /[*?[]/.test(segment);

/** 方括號裡的 POSIX 類別（[[:alpha:]] 的 [:alpha:]）換成正規式的字元範圍。 */
const POSIX_CLASSES = {
  alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-`{-~',
  xdigit: '0-9A-Fa-f', word: '\\w', cntrl: '\\x00-\\x1f\\x7f', print: '\\x20-\\x7e', graph: '\\x21-\\x7e',
};

/**
 * [:alpha:]、[=a=]、[.a.]：方括號裡的類別。這裡的名稱不跨過 [ 與 ]，往後找結尾最多看到下一個方括號為止；
 * bash 會跨過（[[:[:]p] 的類別名稱是 [），那種寫法由 bracket() 當成看不懂。
 */
const CLASS = /\[([:=.])([^[\]]*?)\1\]/y;

/**
 * 從 segment[i]（[）開始的方括號：回傳 { end: 對應的 ] 的位置, pattern }。方括號裡的 [ 是一般字元，只有 [:類別:] 是類別；
 * 沒有對應的 ] 回傳 undefined（[ 當成一般字元）；認不得的類別（[:foo:]、[=a=]、[.a.]）與看不懂的類別寫法，pattern 是 undefined。
 * lastClose 是這一段最後一個 ] 的位置：後面沒有能當結尾的 ] 時直接回傳；lastClasses 是 :]、=]、.] 各自最後的位置。
 * 下一個 [ 或 ] 之前都是一般字元，一段一段切，很長的字也只看一遍。
 */
function bracket(segment, i, lastClose, lastClasses) {
  let j = i + 1;
  const negate = segment[j] === '!' || segment[j] === '^';
  if (negate) j++;
  if (lastClose <= j) return undefined;
  const escape = (text) => text.replace(/[\\\]^[]/g, '\\$&');
  // 第一個字的 ] 是一般字元。
  const leading = segment[j] === ']';
  let body = leading ? '\\]' : '';
  let p = leading ? j + 1 : j;
  let close = segment.indexOf(']', p);
  while (close >= 0) {
    const open = segment.indexOf('[', p);
    if (open < 0 || open > close) return { end: close, pattern: `[${negate ? '^' : ''}${body}${escape(segment.slice(p, close))}]` };
    body += escape(segment.slice(p, open));
    CLASS.lastIndex = open;
    const found = CLASS.exec(segment);
    if (!found) {
      // bash 找類別的結尾不管中間有沒有 [ 或 ]（[[:[:]p] 的類別名稱是 [）：後面還有這種結尾時看不懂，當成比對得到。
      const opener = segment[open + 1];
      if ((opener === ':' || opener === '=' || opener === '.') && lastClasses[opener] > open + 1) return { end: segment.length - 1, pattern: undefined };
      body += '\\[';
      p = open + 1;
      continue;
    }
    const [, kind, name] = found;
    // 認不得的類別（[:foo:]、[=a=]、[.a.]）：bash 怎麼比對看不準，當成比對得到。
    if (kind !== ':' || !Object.hasOwn(POSIX_CLASSES, name)) return { end: segment.length - 1, pattern: undefined };
    body += POSIX_CLASSES[name];
    p = CLASS.lastIndex;
    if (close < p) close = segment.indexOf(']', p);
  }
  return undefined;
}

/**
 * 萬用字元的一段轉成正規式；轉不了（認不得的類別）回傳 undefined，呼叫端當成比對得到。
 * * 以外的每一個（字元、?、一組方括號）剛好比對掉名稱的一個字：比 length 多，或沒有 * 又比 length 少，就比對不到這麼長的名稱，
 * 回傳 null，很長的字不用編成正規式。
 */
function segmentPattern(segment, length = Infinity) {
  const lastClose = segment.lastIndexOf(']');
  const lastClasses = { ':': segment.lastIndexOf(':]'), '=': segment.lastIndexOf('=]'), '.': segment.lastIndexOf('.]') };
  let out = '';
  let atoms = 0;
  let star = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c !== '*' && ++atoms > length) return null;
    if (c === '*') { out += '.*'; star = true; }
    else if (c === '?') out += '.';
    else if (c === '[') {
      const found = bracket(segment, i, lastClose, lastClasses);
      if (!found) { out += '\\['; continue; }
      if (found.pattern === undefined) return undefined;
      out += found.pattern;
      i = found.end;
    } else out += c.replace(/[.+^${}()|\\\]]/g, '\\$&');
  }
  return atoms < length && !star ? null : out;
}

/**
 * 這一段（可能有萬用字元）比對得到這個名稱嗎？分不分大小寫都比，任一個比對得到就算：Windows 的檔案系統不分，
 * 區分大小寫時 [!P] 比對得到 p（不分大小寫的比對會把 p 也排除）。bash 的 * 與 ? 不比對 . 開頭的名稱。
 */
function segmentMatches(segment, name, mode) {
  if (mode === 'bash' && name.startsWith('.') && /^[*?]/.test(segment)) return false;
  if (!hasGlob(segment)) return segment.length === name.length && segment.toLowerCase() === name.toLowerCase();
  const pattern = segmentPattern(segment, name.length);
  if (pattern === null) return false;
  if (pattern === undefined) return true;
  try { return new RegExp(`^${pattern}$`, 'i').test(name) || new RegExp(`^${pattern}$`).test(name); } catch { return true; }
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

/** 一個路徑有沒有指到清單：.local 資料夾本身，或用萬用字元指到清單的檔。回傳擋下的原因，沒有時回傳 undefined。 */
function pathTouches(path, cwd, mode) {
  const separator = mode === 'bash' ? /\/+/ : /[\\/]+/;
  const parts = path.split(separator).filter((part) => part && part !== '.');
  const last = parts.at(-1);
  if (last === undefined) return undefined;
  const dir = path.replace(mode === 'bash' ? /\/+[^/]*\/*$/ : /[\\/]+[^\\/]*[\\/]*$/, '');
  // .local 資料夾本身。萬用字元要寫出名稱裡的字母才算（.l*）：.* 這類也比對得到，但常是正規式（sed 's/.*//'）。
  if (segmentMatches(last, '.local', mode) && (!hasGlob(last) || /[a-z]/i.test(last)) && !isHomeLocal(path.replace(/[\\/]+$/, ''), cwd)) return WORD_LIST;
  // 金鑰的資料夾本身（ls ~/.istock-private）與底下的任何檔（登記表 clones 也算）。萬用字元要寫出名稱裡的字母，或不用 *
  // （.?????????????? 只比對得到同長度的名稱）；.* 這類太常是正規式（sed 's/.*//'），不算。
  const keyDir = (part) => segmentMatches(part, KEY_DIR, mode) && (!hasGlob(part) || /[a-z]/i.test(part) || !part.includes('*'));
  if (keyDir(last) || parts.slice(0, -1).some(keyDir)) return WORD_LIST;
  // 用萬用字元指到清單的檔：最後一段比對得到清單的檔名，上一段比對得到 .local；沒有上一段時看目前的資料夾。
  if (!parts.some(hasGlob) || !LIST_NAMES.some((name) => segmentMatches(last, name, mode))) return undefined;
  const parent = parts.at(-2);
  if (parent === undefined) {
    if (cwd === undefined) return WORD_GLOB_CWD;
    const here = cwd.split(/[\\/]+/).filter(Boolean).at(-1) ?? '';
    return (/^\.local$/i.test(here) && !isHomeLocal(cwd, cwd)) || here.toLowerCase() === KEY_DIR ? WORD_LIST : undefined;
  }
  if (segmentMatches(parent, KEY_DIR, mode)) return WORD_LIST;
  return (parent === '**' || segmentMatches(parent, '.local', mode)) && !isHomeLocal(dir, cwd) ? WORD_LIST : undefined;
}

/**
 * 指令裡的一個字（或重導向的目標）有沒有指到清單：直接寫出清單的檔名、.local 資料夾本身、萬用字元比對得到清單的檔。
 * cwd 是指令執行時的資料夾（不知道時是 undefined）。回傳擋下的原因（WORD_LIST，看不出資料夾的 WORD_GLOB_CWD，大括號太多的 WORD_BRACES），
 * 沒有時回傳 undefined。
 */
export function touchesWordList(word, cwd, mode) {
  if (typeof word !== 'string' || isProse(word)) return undefined;
  let other;
  const found = someExpansion(word, mode, (path) => {
    const reason = LIST_FILE.test(path) || HASH_WORDS.test(path) ? WORD_LIST : pathTouches(path, cwd, mode);
    other ??= reason;
    return reason === WORD_LIST;
  });
  if (found) return WORD_LIST;
  return found === undefined ? WORD_BRACES : other;
}

// ── 環境變數 ───────────────────────────────────────────────────────────

/** 用到 LEAK_SCAN_WORDS 的值：bash 的 $X、${X…}，PowerShell 的 $env:X、${env:X}，cmd 的 %X%、%X:~…%。 */
const SECRET_VALUE = /\$(?:\{[#!]?)?LEAK_SCAN_WORDS(?![A-Za-z0-9_])|\$\{?env:LEAK_SCAN_WORDS(?![A-Za-z0-9_])|%LEAK_SCAN_WORDS[%:]/i;
export const usesSecretValue = (text) => typeof text === 'string' && SECRET_VALUE.test(text);

/** 文字裡寫著清單的環境變數的名稱（前後不接著名稱用的字元）。 */
const VAR_IN_TEXT = /(?<![A-Za-z0-9_])(?:LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)(?![A-Za-z0-9_])/i;

/** 這段文字就是清單的環境變數的名稱嗎：陣列的索引（X[0]）去掉再比。pattern 預設兩個都算。 */
const isNamed = (text, pattern = WORDS_VARS) => typeof text === 'string' && pattern.test(text.replace(/\[.*\]$/, ''));
/** 指令的一個字是清單的環境變數的名稱嗎：bash 先展開大括號（X{,}）。展開太多種、看不完時當成是。 */
export const isWordsVar = (word, mode, pattern = WORDS_VARS) => typeof word === 'string' && (someExpansion(word, mode, (name) => isNamed(name, pattern)) ?? true);
/** 選項後面直接接著名稱（read -aX、read -raX、printf -vX）。 */
function attachedName(word, mode) {
  const letters = /^-[A-Za-z]+/.exec(word)?.[0] ?? '';
  for (let k = 2; k <= letters.length; k++) if (isWordsVar(word.slice(k), mode)) return true;
  return false;
}

/**
 * 不寫「名稱=值」也會換掉變數值的 bash 內建指令，名稱寫在哪裡：any 是任何參數（read、mapfile、getopts 的名稱，read -a 名稱），
 * option 是 -v、-p 後面（printf -v 名稱、wait -p 名稱），first 是第一個參數（for、select 的迴圈變數），expression 是算式裡（let），
 * test 是 [[ … ]] 裡的名稱（-eq 這類比較把兩邊當算式算；-v 名稱 只看有沒有設，不算），subscript 是 test、[ 的 -v 後面陣列的索引
 * （-v a[名稱] 的索引是算式；[ 的 -eq 不把名稱當算式，不看）。
 */
const SETTERS = {
  read: 'any', mapfile: 'any', readarray: 'any', getopts: 'any', printf: 'option', wait: 'option',
  for: 'first', select: 'first', let: 'expression', '[[': 'test', test: 'subscript', '[': 'subscript',
};
/** 算式裡、沒接在 $ 或 ${ 後面的名稱（$名稱、${名稱…} 是取值，由「印出值」那條看）。 */
const BARE_NAME = /(?<![\w$])(?<!\$\{[#!]?)(?:LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)(?!\w)/i;
function setsWordsVar(program, args, mode) {
  const named = (word) => isWordsVar(word, mode);
  switch (SETTERS[program]) {
    case 'any': return args.some((word) => named(word) || attachedName(word, mode));
    case 'option': return args.some((word, i) => attachedName(word, mode) || (/^-[A-Za-z]*[vp]$/.test(word) && named(args[i + 1])));
    case 'first': return named(args[0]);
    case 'expression': return args.some((word) => VAR_IN_TEXT.test(word));
    // -v 只放過名稱本身（[[ -v 名稱 ]]）；-v a[名稱] 的索引照樣是算式。
    case 'test': return args.some((word, i) => BARE_NAME.test(word) && !(args[i - 1] === '-v' && WORDS_VARS.test(word)));
    case 'subscript': return args.some((word, i) => args[i - 1] === '-v' && BARE_NAME.test(word) && !WORDS_VARS.test(word));
    default: return false;
  }
}

/**
 * ${a[名稱]}、${x:名稱}：陣列的索引與位移是算式，錯誤訊息會印出值。拆好的字與會展開的 heredoc 都看。
 * 從 ${ 後面第一個 [ 或 : 看到 } 為止；${x:-…}、${x:=…}、${x:+…}、${x:?…} 是預設值與訊息，不是位移。
 * 不跨過下一個 ${（裡面那個 ${ 有 [ 或 : 時自己會再比一次；${a[${b-名稱}]} 這種巢狀的看不到，記在 backlog），很長的文字也只看一遍；
 * 沒寫到名稱的文字不比。
 */
const PARAM_ARITH = new RegExp(String.raw`\$\{(?:(?!\$\{)[^}[:])*(?:\[|:(?![-=+?]))(?:(?!\$\{)[^}])*?${BARE_NAME.source}`, 'i');
export const usesInArithmetic = (text) => typeof text === 'string' && VAR_IN_TEXT.test(text) && PARAM_ARITH.test(text);

/**
 * ${!r}、${!1}、${!r:-x}、${!@}、${!*}：間接取值，看不出取的是哪個變數（r=名稱、for r in 名稱、set -- 名稱 之後就讀到值；
 * 只有一個位置參數時 ${!@}、${!*} 就是 ${!1}）。${!前綴*}、${!前綴@}、${!陣列[@]} 只列出名稱或索引，不算。
 */
const INDIRECT = /\$\{!(?:[@*]|(?:[A-Za-z_]\w*(?!\w)|\d+(?!\d))(?!\*\}|@\}|\[[*@]\]\}))/;
export const usesIndirect = (text) => typeof text === 'string' && INDIRECT.test(text);

/**
 * 變數設定（X=…、export X=…）：設的是清單的環境變數。export、declare 與 env 的名稱 bash 先展開大括號（export {X,a}=v、env X{,}=v 都設到 X）。
 * 值只是那個名稱（NAME=LEAK_SCAN_WORDS; grep "$NAME"）不算：常見又無害。經由它讀到值的寫法裡，${!NAME}（INDIRECT）、
 * 同一個指令寫完的 declare -n r=名稱、declare -i n=名稱（builtinProblem）有擋；對 NAME 做算式（$((NAME))、(( NAME ))、${a[NAME]}、
 * [[ NAME -eq 0 ]]、let x=NAME）、declare -p "$NAME"，以及先 declare -i r 再 r=名稱（設定那一步就把值當算式算）看不到，記在 backlog。
 */
export const assignProblem = (name, mode = 'bash') => (isWordsVar(name, mode) ? WORD_LIST : undefined);

/** PowerShell 的 Env: 磁碟機會讀出值的指令；其他指令（Remove-Item、Set-Item、Clear-Item、cd…）當成會改。 */
const ENV_DRIVE_READS = new Set(['get-childitem', 'gci', 'dir', 'ls', 'get-item', 'gi', 'get-content', 'gc', 'cat', 'type',
  'get-itemproperty', 'gp', 'get-itempropertyvalue', 'gpv', 'select-string', 'sls', 'copy-item', 'cpi', 'cp', 'copy', 'echo', 'write-output', 'write-host']);

/**
 * 只看指令名稱與參數就知道的：bash 的 unset、export、declare、printenv、set 與換掉值的 read、printf -v 這類（SETTERS），
 * cmd 的 set，PowerShell 的 Env: 磁碟機。
 * program 是去掉路徑、轉小寫的指令名稱；回傳擋下的原因，沒有時回傳 undefined。
 */
export function builtinProblem(program, args, mode) {
  const names = args.filter((word) => !/^[-+]/.test(word));
  const options = args.filter((word) => /^[-+]/.test(word)).join('');
  if (mode === 'pwsh') {
    // 逗號隔開的清單（Remove-Item Env:FOO,Env:LEAK_SCAN_WORDS）每一個都看。
    for (const word of [program, ...args].flatMap((word) => word.split(','))) {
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
  if (setsWordsVar(program, args, mode)) return WORD_LIST;
  if (program === 'unset' && names.some((word) => isWordsVar(word, mode))) return WORD_ENV_GONE;
  if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(program)) {
    // export -n、declare +x、local 不帶值：子程式就看不到；declare -p 名稱：印出值（CLAUDE_CODE_REMOTE 的值只是 true，不算）。
    // 帶 = 的設定由呼叫端擋。
    const bare = names.filter((word) => !word.includes('='));
    // declare -n r=名稱：r 變成它的別名；declare -i n=名稱：值當成算式算，錯誤訊息印出它的值。值也先展開大括號（r={a,名稱}）。
    if (/[ni]/.test(options) && names.some((word) => word.includes('=') && isWordsVar(word.slice(word.indexOf('=') + 1), mode))) return WORD_LIST;
    if (/p/.test(options) && bare.some((word) => isWordsVar(word, mode, SECRET_VAR))) return WORD_ENV_SHOWN;
    if (!/p/.test(options) && bare.some((word) => isWordsVar(word, mode))) return WORD_ENV_GONE;
    // 不寫名稱：列出變數與值（export、export -p、declare、declare -x、typeset -p）；declare -f、-F 只列函式。
    if (!names.length && ['export', 'declare', 'typeset'].includes(program) && !/[fF]/.test(options)) return WORD_ENV_SHOWN;
  }
  if (program === 'printenv' && (!names.length || names.some((word) => isWordsVar(word, mode, SECRET_VAR)))) return WORD_ENV_SHOWN;
  if (program === 'set' && !args.length) return WORD_ENV_SHOWN;
  return undefined;
}

/**
 * /proc/<程式>/environ：每個程式的環境變數，讀它就看得到值。字裡任何地方有 /proc/ 都算（dd if=/proc/…、//proc/…）；
 * 最後一段用萬用字元時要寫出字母才算（envir?n、e*），只有 * 的（ls /proc/*）不算。bash 先展開大括號（/proc/self/{environ,status}）；
 * 展開超過 1024 種的字，touchesWordList 已經擋下（WORD_BRACES）。和 touchesWordList 一樣，有空白又不像路徑的字是文字（commit 訊息），不看。
 */
export function isEnvironFile(word, mode = 'bash') {
  if (typeof word !== 'string' || isProse(word)) return false;
  return someExpansion(word, mode, (path) => {
    const at = path.indexOf('/proc/');
    if (at < 0) return false;
    const last = path.slice(at).split('/').filter(Boolean).at(-1) ?? '';
    return last !== 'proc' && (!hasGlob(last) || /[a-z]/i.test(last)) && segmentMatches(last, 'environ', 'bash');
  }) ?? false;
}

/**
 * PowerShell 的 [Environment]::SetEnvironmentVariable、GetEnvironmentVariable(s)：拆開的字對不上括號，直接看整段文字。
 * 名稱是寫死的字串、又不是清單的環境變數時放行；名稱是變數或算出來的，看不出是哪一個，擋下。
 */
function dotnetEnvProblems(text) {
  const problems = new Set();
  for (const match of String(text).matchAll(/\[\s*(?:System\s*\.\s*)?Environment\s*\]\s*::\s*(Get|Set)EnvironmentVariable(s?)\b\s*(?:\(([^)]*))?/gi)) {
    const get = match[1].toLowerCase() === 'get';
    if (match[2]) { if (get) problems.add(WORD_ENV_SHOWN); continue; }
    // 第一個參數是寫死的字串，後面直接接 , 或 )；"LEAK_SCAN_" + "WORDS" 這類算出來的不算。
    const name = /^\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*(?:,|$)/.exec(match[3] ?? '')?.[2];
    if (name === undefined || (get ? SECRET_VAR : WORDS_VARS).test(name)) problems.add(get ? WORD_ENV_SHOWN : WORD_ENV_GONE);
  }
  return [...problems];
}

/**
 * bash 的算式與 coproc 的名稱：解析器把 ((…)) 拆成一般的字，看不出是算式，直接看整段文字（引號與 heredoc 裡的也算）。
 * 算式裡的名稱會換掉值（(( X = 1 ))），或把值當成算式算，錯誤訊息印出值；coproc X 把 X 換成陣列，子程式就看不到。
 * [[ … ]] 與 ${a[…]} 看拆好的字（SETTERS 的 test、PARAM_ARITH），引號裡的文字不會誤擋。
 */
const BASH_TEXT = new RegExp([
  // ((…))、$((…))、for ((…))：只看到 )) 為止，可以跨過 ] 與換行。
  String.raw`\(\((?:(?!\)\))[\s\S])*?${BARE_NAME.source}`,
  // 舊的 $[…] 算式：看到 ] 為止，不跨過下一個 $[（那個 $[ 自己會再比一次）。
  String.raw`\$\[(?:(?!\$\[)[^\]])*?${BARE_NAME.source}`,
  String.raw`\bcoproc\s+(?:LEAK_SCAN_WORDS|CLAUDE_CODE_REMOTE)(?!\w)`,
].join('|'), 'i');

/** 一整段指令文字（每一層 bash -c、pwsh -Command 的內容各看一次）才看得出來的：PowerShell 的 [Environment]::、bash 的算式。 */
export function scriptProblems(text, mode) {
  if (mode === 'pwsh') return dotnetEnvProblems(text);
  // 先看有沒有寫到名稱（一遍就看完）：沒寫到的長文字不用跑 BASH_TEXT。
  if (mode === 'bash' && VAR_IN_TEXT.test(text) && BASH_TEXT.test(text)) return [WORD_LIST];
  return [];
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
  [/\.istock-private\b/i, WORD_LIST],
  [/--hash-words/i, WORD_LIST],
  [/(?<![\w.~$%}/\\-])(?:\.[\\/])?\.local(?![\w.-])/i, WORD_LIST],
  [/(?<!\.\.\.\s*)\b(?:process|Bun)\.env\b(?!\s*(?:\??\.|\[))|\bDeno\.env\.toObject\b/, WORD_ENV_SHOWN],
  [/\bos\.environb?\b(?!\s*(?:\[|\.get\b))/, WORD_ENV_SHOWN],
  [/\bENV\b(?!\s*(?:\[|\{|\.fetch\b))/, WORD_ENV_SHOWN],
  [/\bgetenv\s*\(\s*\)|\$_(?:ENV|SERVER)\b(?!\s*\[)/, WORD_ENV_SHOWN],
  [/\/proc\/[^\s'"`]*environ/, WORD_ENV_SHOWN],
];
export const codeProblems = (code) => [...new Set(CODE_RULES.filter(([pattern]) => pattern.test(code)).map(([, reason]) => reason))];
