// 資訊外流的偵測器（docs/decisions/D-002.md 第 4～6 點）。只用 Node 內建的模組，Node 20 以上直接跑。
// 提交前的檢查（tools/check.mjs）、git hook 與 Claude 的 hook 都用這裡的規則：同一套規則只寫一份。
// 用法：
//   node tools/leak-scan.mjs --commit-msg <訊息檔>      .githooks/commit-msg：commit 訊息（含 Step、Next 的格式）、作者、committer、分支名稱
//   node tools/leak-scan.mjs --pre-push <remote> [網址]  .githooks/pre-push：這次要推的每個 commit（標準輸入是 git 給的 ref 清單）、有沒有讀過稿
//   node tools/leak-scan.mjs --history                  CI：HEAD 走得到的每個 commit（要完整的 clone）；有清單才比對私人字詞
//   node tools/leak-scan.mjs --words-status             私人字詞清單找不找得到、有幾個字（不印出字）
//   node tools/leak-scan.mjs --hash-words               用 .local/private-words.txt 產生雲端環境變數的值，寫進 .local/private-words.env
// 擋下時只寫在哪裡、哪條規則、怎麼修，不印出抓到的內容：擋下的訊息也可能被貼出去。
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookGuardProblem } from './cloud-guard/paths.mjs';
import { isPlainMergeMessage, isSquashMessage, parseProgress, stripComments } from './commit-progress.mjs';

export const WORDS_FILE = '.local/private-words.txt';
export const WORDS_ENV = 'LEAK_SCAN_WORDS';
const WORDS_ENV_FILE = '.local/private-words.env';

// ── 規則 ────────────────────────────────────────────────────────────────

/** 硬規則沒有例外；軟規則可以在同一行寫 leak-ok: 理由 放行，但 Markdown、commit 訊息、分支名稱與 PR 文字不接受。 */
const RULES = {
  'private-key': { soft: false, what: '看起來是私鑰或憑證', fix: '拿掉；憑證與私鑰只放在使用者的電腦' },
  vendor: { soft: false, what: '看起來是金鑰', fix: '拿掉這一行的金鑰，改從環境變數讀；已經推上去的金鑰要到服務商那裡作廢、換新的' },
  'tw-id': { soft: false, what: '看起來是身分證字號（通過檢查碼）', fix: '拿掉；測試用的號碼改用不合檢查碼的假號碼，在執行時才組出來' },
  email: { soft: false, what: '有 email', fix: '拿掉，或換成 …@example.com；commit 作者用 noreply 的信箱' },
  'private-word': { soft: false, what: '有私人字詞清單裡的字', fix: '拿掉那個字（清單在使用者電腦的 .local/private-words.txt 或雲端環境變數，這裡不印出那個字）' },
  'words-key': { soft: false, what: '有私人字詞清單的值', fix: '拿掉；環境變數的值不寫進任何檔案或訊息' },
  'home-path': { soft: true, what: '有帶使用者名稱的本機路徑', fix: '改成相對路徑，或用 <使用者> 這類佔位符' },
  'machine-name': { soft: true, what: '有電腦或裝置的名稱', fix: '拿掉人名，或改成「使用者的 iPhone」這類說法；不是人名時（例如「看盤用的」接裝置），把裝置名稱寫在前面，像「iPad 看盤時」' },
  server: { soft: true, what: '有伺服器位址（WebSocket 網址、IP 或私人網路的網域）', fix: '伺服器位址執行時才輸入；文件與測試用 localhost 或 example.com' },
  'assigned-secret': { soft: true, what: '看起來是寫死的金鑰或密碼', fix: '改從環境變數讀；只是範例的話換成 <佔位符>' },
  entropy: { soft: true, what: '有一段看起來很亂的長字串，可能是金鑰', fix: '金鑰改從環境變數讀' },
  'env-example': { soft: true, what: '.env.example 的值不是空的或佔位符', fix: '範本只寫名稱，值留空或寫 <佔位符>' },
};
const SOFT_NOTE = '確定不是外流的話，在同一行寫 leak-ok: 理由（Markdown、commit 訊息、分支名稱與 PR 文字不接受）';

/** 雲端私人字詞清單的值的開頭（v1:<金鑰>:），格式見 hashWordList。 */
const WORDS_VALUE = /(?<![A-Za-z0-9_-])v1:[A-Za-z0-9_-]{22}:/g;
/** 有固定開頭的廠商金鑰。 */
const VENDOR = [
  /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/,
  /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+/,
];
/** PEM 的開頭：私鑰、憑證、PGP 的金鑰。憑證的主旨欄可能就是身分證字號，公鑰憑證也擋。 */
const PEM = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|CERTIFICATE|PKCS7|PGP (?:PRIVATE|PUBLIC) KEY BLOCK)[A-Z0-9 ]*-----/;

/** 身分證與新式居留證：字母、1 2 8 9 其中一個、8 位數字，再看檢查碼。 */
const TW_ID = /(?<![A-Za-z0-9])[A-Za-z][1289]\d{8}(?![A-Za-z0-9])/g;
/** 字母對應的兩位數 10～35，依序排。 */
const ID_LETTERS = 'ABCDEFGHJKLMNPQRSTUVXYWZIO';
function validTwId(id) {
  const code = 10 + ID_LETTERS.indexOf(id[0].toUpperCase());
  if (code < 10) return false;
  const digits = [Math.floor(code / 10), code % 10, ...[...id.slice(1)].map(Number)];
  const weights = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  return digits.reduce((sum, digit, at) => sum + digit * weights[at], 0) % 10 === 0;
}

const EMAIL = /(?<![\w.%+-])([\w.%+-]+)@((?:[a-z0-9-]+\.)+([a-z]{2,}))(?![\w-])/gi;
/** 長得像 email、其實是檔名（icon@2x.png）或套件版本的：最後一段是常見的副檔名就不算。 */
const FILE_TLD = new Set(['js', 'mjs', 'cjs', 'ts', 'mts', 'cts', 'tsx', 'jsx', 'json', 'md', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'css', 'scss', 'html', 'htm', 'yml', 'yaml', 'txt', 'lock', 'map', 'vue', 'svelte']);
function allowedEmail(local, domain) {
  const address = `${local}@${domain}`.toLowerCase();
  domain = domain.toLowerCase();
  return address === 'noreply@anthropic.com' || address === 'noreply@github.com'
    || domain === 'users.noreply.github.com'
    || /^example\.[a-z]+$/.test(domain) || /\.example\.(?:com|org|net)$/.test(domain)
    || local.toLowerCase() === 'git'; // ssh 的 git@github.com:owner/repo
}

/** 使用者資料夾的路徑。名稱一段到斜線或空白為止。 */
const WIN_HOME = /(?<![a-z0-9])[a-z]:(?:\\|\/)+(?:users|documents and settings)(?:\\|\/)+([^\\/\s"'`<>|?*:;,)\]}]+)/gi;
const NIX_HOME = /(?:(?<=^|[\s"'`(=:,[{<>|;])|(?<=file:\/\/))\/(?:Users|home)\/([^/\s"'`<>|?*:;,)\]}]+)/g;
/** Git Bash（/c/Users/）、WSL（/mnt/c/Users/）、Cygwin（/cygdrive/c/Users/）寫的 Windows 使用者資料夾。 */
const DRIVE_HOME = /(?:(?<=^|[\s"'`(=:,[{<>|;])|(?<=file:\/\/))(?:\/mnt|\/cygdrive)?\/[a-z]\/(?:users|documents and settings)\/([^/\s"'`<>|?*:;,)\]}]+)/gi;
/** 不是人名的資料夾：雲端與 CI 的帳號、系統資料夾、常見的佔位字。 */
const GENERIC_USERS = new Set(['claude', 'runner', 'user', 'username', 'user-name', 'user_name', 'yourname', 'your-name', 'your_name',
  'you', 'me', 'name', 'someone', 'somebody', 'example', 'public', 'default', 'default user', 'all users', 'shared', 'admin',
  'ubuntu', 'vscode', 'codespace', 'node', 'linuxbrew', 'foo', 'bar', 'path']);
const isPlaceholder = (text) => /[<>{}$%[\]]/.test(text) || /^(?:x+|\.+|…+|\*+|_+|-+)$/i.test(text);

/** Windows 預設的電腦名稱，以及人名接裝置的寫法（「某某的iPhone」「<名字>'s iPhone」）；iOS 預設的名稱有沒有空白待驗證，見 ownerIsName。 */
const WIN_PC = /(?<![A-Za-z0-9])(?:DESKTOP|LAPTOP)-[A-Z0-9]{7}(?![A-Za-z0-9])/g;
const DEVICE = '(?:iPhone|iPad|iPod|MacBook(?:\\s?(?:Air|Pro))?|iMac|Mac\\s?(?:mini|Studio|Pro))';
const OWNED_EN = new RegExp(`(?<![A-Za-z])([A-Z][\\w.-]*)['’]s\\s+${DEVICE}(?![A-Za-z])`, 'g');
const OWNED_ZH = new RegExp(`(\\p{Script=Han}{1,6})的(\\s?)${DEVICE}(?![A-Za-z])`, 'gu');
const GENERIC_OWNERS_EN = new Set(['user', 'someone', 'somebody', 'owner', 'person', 'everyone', 'family', 'apple', 'customer', 'tester', 'test', 'developer', 'member']);
const GENERIC_OWNERS_ZH = ['使用者', '用戶', '自己', '某某', '你', '您', '我', '他', '她', '們', '人', '大家', '朋友', '測試', '公司', '家裡', '誰',
  // 形容裝置的詞，不是人名。「新」「舊」也可能是名字的最後一個字，只在前面沒有別的漢字時當成形容（見 ownerIsName）。
  '不同', '一樣', '同樣', '其他', '其它', '原本', '一般', '預設', '手上', '這支', '那支', '這台', '那台', '每支', '每台', '最新', '全新', '較新', '最舊', '較舊', '二手', '一點'];
/**
 * 「某某的iPhone」的某某是不是人名：一般的稱呼與形容詞不算；只有一個字（新的iPhone、舊的iPad）也不算。
 * iOS 預設的裝置名稱「的」後面有沒有空白還沒查證（待驗證），兩種寫法都擋。有空白的寫法一般文章也常用（「舊一點的 iPad」）：
 * 前面整段漢字只有 2 到 4 個字時才算名字；剛好 2 到 4 個字的一般說法（例如「看盤用的」接 iPad）會誤擋，見 docs/backlog.md〈已知的限制〉。
 */
function ownerIsName(line, match) {
  const owner = [...match[1]];
  if (owner.length < 2 || GENERIC_OWNERS_ZH.some((word) => match[1].endsWith(word))) return false;
  if (!match[2]) return true;
  return owner.length <= 4 && !/\p{Script=Han}/u.test(line[match.index - 1] ?? '');
}

/** 伺服器位址：WebSocket 網址的主機、IPv4、動態網域與私人網路的網域。 */
const WS_URL = /\bwss?:\/\/([^\s"'`<>/?#]*)/gi;
const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)/g;
const PRIVATE_DOMAIN = new RegExp(`(?<![\\w.-])(?:[a-z0-9-]+\\.)+(?:${[
  'ddns\\.net', 'no-ip\\.(?:com|org|biz|info)', 'noip\\.me', 'hopto\\.org', 'zapto\\.org', 'sytes\\.net', 'duckdns\\.org',
  'dynu\\.(?:com|net)', 'freeddns\\.org', 'dyndns\\.(?:org|info|biz)', 'dynv6\\.net', 'afraid\\.org', 'changeip\\.com',
  'synology\\.me', 'myds\\.me', 'diskstation\\.me', 'quickconnect\\.to', 'asuscomm\\.com', 'tplinkdns\\.com', 'mynetgear\\.com',
  'myqnapcloud\\.com', 'ts\\.net', 'ngrok(?:-free)?\\.(?:io|app|dev)', 'trycloudflare\\.com', 'loca\\.lt', 'local', 'lan', 'home\\.arpa',
].join('|')})(?![\\w-]|\\.[a-z0-9])`, 'gi');
function allowedHost(host) {
  host = host.replace(/^[^@]*@/, '').toLowerCase();
  if (!host || isPlaceholder(host.replace(/^\[[^\]]*\]/, ''))) return true;
  if (host.startsWith('[')) return /^\[::1?\]/.test(host);
  host = host.replace(/:\d*$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '0.0.0.0'
    || /(?:^|\.)example(?:\.[a-z]+)?$/.test(host) || /\.(?:test|invalid)$/.test(host)
    || /^(?:your[-_]?)?(?:host|hostname|server|domain|ip|address)$/.test(host);
}
function allowedIp(octets) {
  const [a, b, c] = octets;
  return a === 127 || a === 255 || octets.every((part) => part === 0)
    || (a === 192 && b === 0 && c === 2) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
}

/**
 * 指定式金鑰：名稱裡有 key、secret、token、pass…、person_id 這一段（後面只接 2、prod、value 這類修飾），右邊是 8 字以上的值。
 * 值有引號時取到對應的引號為止（中間的空白、逗號、分號、`$ % * ( ) [ ] { } <` 都算值的一部分）；沒有引號時，
 * .env 那種一行一個「NAME=值」的取到空白為止，程式裡的取到空白或標點為止（`token: accessToken` 這類是程式，不是值）。
 */
const ASSIGN_NAME = /(?<![\w.-])[\d.-]*([A-Za-z_][\w.-]*)["']?\s*(?:=|:|=>|:=)\s*/g;
const ENV_LINE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/;
/** 名稱最後面的修飾：API_KEY_2、SECRET_KEY_PROD、token_value。 */
const NAME_QUALIFIER = /^(?:\d+|v\d+|prod|production|dev|development|test|testing|staging|stage|live|sandbox|value|val|b64|base64|hex|raw|old|new)$/;
function secretName(name) {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[_.-]+/).filter(Boolean);
  let end = parts.length;
  while (end > 1 && NAME_QUALIFIER.test(parts[end - 1])) end--;
  const last = parts[end - 1] ?? '';
  return /^(?:api|secret|private|access|auth|client|refresh|bearer|session)?(?:key|secret|token)s?$/.test(last)
    || last.startsWith('passw') || last === 'pass' || last === 'passphrase' || last === 'pwd'
    || last === 'personid' || (last === 'id' && parts[end - 2] === 'person');
}
/** 值裡有佔位或代入的寫法（<名稱>、${…}、{{…}}、%NAME%、$NAME）：是範本或引用，不是寫死的值。 */
const PLACEHOLDER_PART = /<[^<>]*>|\$\{|\{\{|%[A-Za-z_]\w*%|(?<![\w$])\$[A-Za-z_]\w*/;
const PLACEHOLDER_CONFIG = /<[^<>]*>|\$\{|\{\{|%[A-Za-z_]\w*%|(?<![\w$])\$[A-Z_][A-Z0-9_]*(?!\w)/;
function secretValue(value, quoted, name, config = false) {
  // 設定檔裡 $ 開頭的代入只認環境變數的樣子（$NAME、$NAME/…）：$Zq8Lm2 這種是值（R3-S2）。
  const placeholder = config && !quoted ? PLACEHOLDER_CONFIG : PLACEHOLDER_PART;
  if (value.length < 8 || placeholder.test(value) || /^(?:x+|\.+|…+|\*+|_+|-+)$/i.test(value)) return false;
  if (/example|placeholder|changeme|your[-_]|dummy|fake|sample|redacted|replace[-_]?me|todo|xxx/i.test(value)) return false;
  // yaml 的參照（*名稱，只有 yaml 與 compose 才有：R3-S2）與 ini 的代入（%(名稱)s：R3-S1）：值在別的地方。
  if (!quoted && config !== 'other' && /^\*[a-z_][a-z0-9_-]*$/.test(value) && codeName(value.slice(1).replace(/-/g, '_'))) return false;
  if (!quoted && /^%\(\w+\)s$/.test(value)) return false;
  // 路徑（兩段以上、最後一段有副檔名：/etc/ssl/server.key）：指到檔，不是值本身（R3-S1）。
  if (!quoted && /^(?:\/[\w.-]+)+\/[\w-]+\.[A-Za-z]{1,8}$/.test(value)) return false;
  // 設定檔（yaml、ini、properties、toml、compose…）裡沒有引號的值一律是值：那裡沒有程式（R2-S1）。
  // 其他的（程式、Markdown、commit 訊息與 PR 文字）：長得像程式（token: accessToken、key = item.id、apiKey = getKey(name)、
  // key = keys[0]）才放行；值裡有特殊字元但不是這種樣子的照樣擋（R1-S6、R2-M1）。
  if (!quoted && !config && looksLikeCode(value)) return false;
  return /\d/.test(value) || value.length >= 16 || /pass|pwd/i.test(name);
}
/**
 * 程式裡的名稱：英文字開頭，數字只有一段、最多 2 個（API_KEY_2、oauth2Client、v1、base64）。
 * 亂數的值（Zq8Lm2、hunter2hunter2）數字分好幾段或很多個。
 */
function codeName(name) {
  if (!/^#?[A-Za-z_$][\w$]*$/.test(name)) return false;
  // 數字只有一段（sha256、ed25519、p256dh、x509 是常見的名稱：R2-S2）；分好幾段的是亂數。
  return (name.match(/\d+/g) ?? []).length <= 1;
}
/** 括號裡的東西：每一段（用標點與空白分開）都是名稱、數字或 0x 開頭的十六進位。 */
function codeInside(inside) {
  return inside.split(/[^\w$#]+/).filter(Boolean).every((part) => codeName(part) || /^\d+$/.test(part) || /^0x[0-9a-f]+$/i.test(part));
}
/**
 * 沒有引號的值是不是程式：一個名稱，後面接著 .名稱、?.名稱、[…]、(…)、<…>（最後一個可以還沒關，值讀到空白或引號就停了）；
 * 括號裡只有英數字的話也要像名稱（Pa5sW(rd9Xk2 這種是值）。只有一個名稱時照舊：全是英文字才算程式（hunter2 是值）。
 * 另外：正規表示式（/ 開頭）、展開或省略（... 開頭）、yaml 的參照（*名稱、&名稱）、Python 的 %(名稱)s。
 */
function looksLikeCode(text) {
  // 正規表示式（/…/旗標，可以再接 .test(…)；值讀到逗號就停的話沒關，看有沒有 base64 不會有的 [](){}\^$|?*）與兩段以上的路徑；
  // 其他 / 開頭的是值（base64 每 64 個有 1 個 / 開頭：R2-M1）。
  if (/^\/.*[[\](){}\\$*]/.test(text) || /^\/(?:[^/\\\s]|\\.)+\/[dgimsuyv]*(?:\.[A-Za-z_$][\w$]*\(.*)?[;,)]*$/.test(text)) return true;
  if (text.startsWith('...')) return true;
  // 開頭的 !、!!、(、[...、{...（!!options.token、(options.key ?? fallback)、[...tokens].pop()：R2-S2）。
  let value = text.replace(/^(?:!+|\(+)/, '');
  const spread = /^(?:\[\.\.\.([A-Za-z_$][\w$]*)\]|\{\.\.\.([A-Za-z_$][\w$]*)\})/.exec(value);
  if (spread) return codeName(spread[1] ?? spread[2]);
  // 開頭的 !、( 拿掉之後，要有屬性、呼叫或索引才算程式；只剩一個名稱的（!WelcomeTaipei）是值（R3-M1）。
  if (value !== text && !/[.([]/.test(value)) return false;
  // TypeScript 的非 null 斷言：後面接著 .、[、( 的（vault!.names()），或一串屬性與呼叫最後的（a.b!、f(x)!）。
  // 只有一個名稱加 ! 的（Welcome!）是值（R2-M1）。
  value = value.replace(/([\w$)\]])!(?=[.[(])/g, '$1');
  if (/[.)\]]/.test(value)) value = value.replace(/([\w$)\]])!(?=[;,)]*$)/, '$1');
  const first = /^[A-Za-z_$][\w$]*/.exec(value)?.[0];
  if (!first) return false;
  let rest = value.slice(first.length);
  // 一個名稱後面只剩收尾的標點（Taipei2024)、Taipei2024。）：照「只有一個名稱」判斷，全是英文字才算程式（R3-M1）。
  if (!rest || /^(?:[;,)\]}]+(?:$|[^\x00-\x7f])|[、。」』】])/.test(rest)) return /^[A-Za-z_$]+$/.test(first);
  if (!codeName(first)) return false;
  const closer = { '[': ']', '(': ')', '<': '>' };
  while (rest) {
    const dot = /^\??\.(#?[A-Za-z_$][\w$]*)/.exec(rest);
    if (dot) {
      if (!codeName(dot[1])) return false;
      rest = rest.slice(dot[0].length);
      continue;
    }
    const open = rest[0];
    // 運算式後面只剩標點（;、,、:、)、]、}，之後可以接註解裡的中文：全形的標點掃之前已經轉成半形）、讀到引號停下的半截屬性（a.）、
    // 或沒有半形的中文標點（、。」）：前面那一串就是程式。標點後面接英數字（abcDe)Xv7Tn4）、名稱後面直接接中文字（Hunter密碼123）
    // 是值（R2-S1、R2-M1）。
    // ?.[、?.( 是可選的索引與呼叫（match?.[1]：R3-N2）。
    if (/^\?\.[[(]/.test(rest)) { rest = rest.slice(2); continue; }
    if (!(open in closer)) return /^(?:[;,)\]}]+(?:$|[^\x00-\x7f])|\??\.$|[、。」』】])/.test(rest);
    const end = rest.indexOf(closer[open]);
    const inside = rest.slice(1, end < 0 ? undefined : end);
    if (!codeInside(inside)) return false;
    if (end < 0) return true;
    rest = rest.slice(end + 1);
  }
  return true;
}
/** 從 at 開始讀一個值：有引號的讀到對應的引號（反斜線跳脫的不算；一行裡沒有對應的引號就讀到空白），回傳值、有沒有引號、讀到哪裡。 */
function readValue(line, at, envLine) {
  const quote = line[at];
  if (quote === '"' || quote === "'" || quote === '`') {
    for (let i = at + 1; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] !== quote) continue;
      const value = line.slice(at + 1, i);
      // 裡面還有別種引號：多半是程式把字串拆開接起來（'a', 'b' 這種），照沒有引號的讀法讀到第一個標點為止。
      if (!/["'`]/.test(value)) return { value, quoted: true, end: i + 1 };
      break;
    }
    const rest = /^[^\s"'`]*/.exec(line.slice(at + 1))[0];
    return { value: rest, quoted: true, end: at + 1 + rest.length };
  }
  const value = (envLine ? /^\S*/ : /^[^\s"'`,;]*/).exec(line.slice(at))[0];
  return { value, quoted: envLine && value.length > 0, end: at + value.length };
}
/**
 * 「名稱 = 值」以外設定金鑰的寫法（第 4 段第一輪審查 R1-N6；骨架第 6 段 6c）：每個樣式比對到值的前面，名稱在第 1 組。
 * PowerShell 的 $env:NAME = 值、Set-Item Env:NAME 值、[Environment]::SetEnvironmentVariable("NAME", 值)；cmd 的 setx NAME 值；
 * 命令列的 --api-key 值（空白隔開；--api-key=值 原本就擋）；帶型別標註的 const apiKey: string = 值、api_key: str = 值。
 */
const EXTRA_ASSIGN = [
  /\$env:([A-Za-z_]\w*)\s*=\s*/gi,
  /\$\{env:([A-Za-z_]\w*)\}\s*=\s*/gi,
  /\b(?:Set-Item|New-Item|Set-Content|Add-Content)\s+(?:-Path\s+)?Env:\\?([A-Za-z_]\w*)\s+(?:-Value\s+)?/gi,
  /\[(?:System\.)?Environment\]::SetEnvironmentVariable\(\s*["']([A-Za-z_]\w*)["']\s*,\s*/gi,
  /\bsetx(?:\.exe)?\s+(?:\/m\s+)?([A-Za-z_]\w*)\s+/gi,
  // Dockerfile 的 ENV NAME 值（名稱與值用空白隔開；ENV NAME=值 原本就擋）。
  /^\s*ENV\s+([A-Za-z_]\w*)\s+(?=[^\s=])/g,
  /(?<![\w-])--([A-Za-z][\w-]*)\s+(?=[^-\s])/g,
  // 名稱前面不是字元（(?<!\w)）：一行很長的英數字不會從每個位置重試，免得變成平方時間（第 6 段補審 129）。
  /(?<!\w)([A-Za-z_]\w*)\??\s*:\s*[A-Za-z_][\w.]*(?:<[^<>=]*>|\[[^\]=]*\])?(?:\s*\|\s*[A-Za-z_][\w.]*(?:<[^<>=]*>|\[[^\]=]*\])?)*\s*=(?![=>])\s*/g,
];
/** 值寫在名稱前面的：Set-Item -Value 值 -Path Env:NAME（第 6 段補審 N8）。比對到值的前面，名稱在值後面另外看。 */
const VALUE_FIRST = /\b(?:Set-Item|New-Item|Set-Content|Add-Content)\s+-Value\s+/gi;
const VALUE_FIRST_NAME = /^\s+-Path\s+Env:\\?([A-Za-z_]\w*)/i;
/**
 * HTTP 的認證標頭：Authorization: Bearer 值、curl -H、物件裡的 "Authorization": "Bearer 值"、headers.set('Authorization', 'Bearer 值')。
 * 值就是金鑰，不看名稱（第 6 段補審 N8 與它的再審）。值是單層大括號的範本（{personal_access_token}）不算。
 */
const AUTH_HEADER = /\bAuthorization["']?\s*:\s*["']?(?:Bearer|Basic|Token)\s+|\b(?:set|append)\(\s*["']Authorization["']\s*,\s*["'](?:Bearer|Basic|Token)\s+/gi;

/** 網址查詢字串裡的金鑰：?token=…、&api_key=…、&sig=…。 */
const QUERY_SECRET = /[?&]([A-Za-z_][\w.-]*)=([^&#\s"'`<>]+)/g;
const QUERY_NAMES = new Set(['sig', 'signature', 'auth', 'code', 'access_token', 'id_token', 'refresh_token', 'client_secret']);

const decodeURIComponentSafe = (text) => { try { return decodeURIComponent(text); } catch { return text; } };

/**
 * 高熵字串：40 字以上，每個字的熵夠高。大小寫與數字三種都有時，未滿 48 字要 4.2 以上、48 字以上要 4.4 以上；
 * 只有其中兩種時（隨機的 40 字約千分之一沒有數字）要 4.6 以上。隨機的 40 字假金鑰約萬分之四漏掉（原本約 0.5%）。
 */
const LONG_TOKEN = /[A-Za-z0-9+/=_-]{40,}/g;
function entropy(text) {
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / text.length) * Math.log2(count / text.length);
  return bits;
}
/** 套件的鎖檔：裡面的雜湊都很亂，熵的規則不看。 */
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'deno.lock',
  'cargo.lock', 'poetry.lock', 'pipfile.lock', 'uv.lock', 'gemfile.lock', 'composer.lock', 'go.sum', 'flake.lock', 'podfile.lock',
  'package.resolved', 'packages.lock.json']);

// ── 掃一段文字 ──────────────────────────────────────────────────────────

/** 比對前先統一寫法：全形轉半形、拿掉看不見的格式字元（零寬空白），避免換個寫法就繞過。 */
const clean = (line) => line.normalize('NFKC').replace(/\p{Cf}/gu, '');

/** 一行裡命中的規則與欄位。 */
/** 設定檔：沒有引號的值一律當成值（裡面沒有程式）。 */
/**
 * 設定檔：沒有引號的值一律當成值（裡面沒有程式）。回傳 'yaml'（yaml，含 compose 的檔：認得參照 *名稱）、'other' 或 false。
 * 範本的尾巴（.j2、.tmpl、.example、.sample、.dist）去掉再認。程式與文件（env.ts、compose.ts、Dockerfile.md）不算（R3-S1）。
 */
function isConfigFile(path) {
  if (!path) return false;
  const base = posix.basename(path.replace(/\\/g, '/')).toLowerCase().replace(/(?:\.(?:j2|jinja2?|tmpl|tpl|example|sample|dist|template))+$/, '');
  if (/\.ya?ml$/.test(base)) return 'yaml';
  if (/\.(?:ini|properties|toml|conf|cfg|cnf|tfvars|service|env)$/.test(base)) return 'other';
  if (/^\.(?:env(?:\.[\w-]+)*|envrc|npmrc|pypirc)$/.test(base)) return 'other';
  if (/^(?:dockerfile|containerfile)(?:\.[\w-]+)?$/.test(base) && !/\.(?:[cm]?[jt]sx?|md|py)$/.test(base) || /\.dockerfile$/.test(base)) return 'other';
  return false;
}
function scanLine(line, { path, words }) {
  const config = isConfigFile(path);
  const hits = [];
  const hit = (rule, index) => hits.push({ rule, col: index + 1 });
  if (PEM.test(line)) hit('private-key', line.search(PEM));
  for (const re of VENDOR) if (re.test(line)) hit('vendor', line.search(re));
  for (const match of line.matchAll(TW_ID)) if (validTwId(match[0])) hit('tw-id', match.index);
  for (const match of line.matchAll(EMAIL)) {
    // 最後一段是副檔名時拿掉再看一次：「帳號@信箱網域.md」是帶 email 的檔名，icon@2x.png 不是 email。
    const domain = FILE_TLD.has(match[3].toLowerCase()) ? match[2].replace(/\.[^.]+$/, '') : match[2];
    if (/\.[a-z]{2,}$/i.test(domain) && !allowedEmail(match[1], domain)) hit('email', match.index);
  }
  for (const re of [WIN_HOME, NIX_HOME, DRIVE_HOME]) {
    for (const match of line.matchAll(re)) {
      const name = match[1].replace(/[.,]+$/, '');
      if (!GENERIC_USERS.has(name.toLowerCase()) && !isPlaceholder(name)) hit('home-path', match.index);
    }
  }
  for (const match of line.matchAll(WIN_PC)) hit('machine-name', match.index);
  for (const match of line.matchAll(OWNED_EN)) if (!GENERIC_OWNERS_EN.has(match[1].toLowerCase())) hit('machine-name', match.index);
  for (const match of line.matchAll(OWNED_ZH)) if (ownerIsName(line, match)) hit('machine-name', match.index);
  for (const match of line.matchAll(WS_URL)) if (!allowedHost(match[1])) hit('server', match.index);
  for (const match of line.matchAll(IPV4)) {
    const octets = match.slice(1, 5).map(Number);
    if (octets.every((part) => part <= 255) && !allowedIp(octets)) hit('server', match.index);
  }
  for (const match of line.matchAll(PRIVATE_DOMAIN)) hit('server', match.index);
  // .env 那種一行一個「NAME=值」的：只有行首那一個名稱的值讀到空白為止。
  const envNameAt = ENV_LINE.test(line) ? /^\s*(?:export\s+)?/.exec(line)[0].length : -1;
  ASSIGN_NAME.lastIndex = 0;
  for (let match; (match = ASSIGN_NAME.exec(line));) {
    // 名稱前面的數字、點、連字號（--api-key=）不算名稱；at 是名稱開頭的位置。
    const skip = match[0].indexOf(match[1]);
    const at = match.index + skip;
    const opener = line[at - 1];
    // `token=` 這種名稱在引號或 Markdown 的程式碼裡、等號後面緊接著收尾的引號：沒有值。
    if (/["'`]/.test(opener ?? '') && line[ASSIGN_NAME.lastIndex] === opener && match[0][skip + match[1].length] !== opener) continue;
    const { value, quoted, end } = readValue(line, ASSIGN_NAME.lastIndex, at === envNameAt);
    if (secretName(match[1]) && secretValue(value, quoted, match[1], config)) hit('assigned-secret', at);
    // 值本身不再當成名稱找（和整段讀過去一樣）；網址的查詢字串另外看。
    ASSIGN_NAME.lastIndex = Math.max(end, ASSIGN_NAME.lastIndex);
  }
  for (const re of EXTRA_ASSIGN) {
    for (const match of line.matchAll(re)) {
      if (!secretName(match[1])) continue;
      const { value, quoted } = readValue(line, match.index + match[0].length, false);
      if (secretValue(value, quoted, match[1], config)) hit('assigned-secret', match.index);
    }
  }
  for (const match of line.matchAll(VALUE_FIRST)) {
    const { value, quoted, end } = readValue(line, match.index + match[0].length, false);
    const name = VALUE_FIRST_NAME.exec(line.slice(end));
    if (name && secretName(name[1]) && secretValue(value, quoted, name[1], config)) hit('assigned-secret', match.index);
  }
  for (const match of line.matchAll(AUTH_HEADER)) {
    const { value, quoted } = readValue(line, match.index + match[0].length, false);
    if (!/^\{[\w.-]+\}$/.test(value) && secretValue(value, quoted, 'authorization', config)) hit('assigned-secret', match.index);
  }
  for (const match of line.matchAll(QUERY_SECRET)) {
    const name = match[1].toLowerCase();
    if ((secretName(match[1]) || QUERY_NAMES.has(name)) && secretValue(decodeURIComponentSafe(match[2]), true, match[1])) hit('assigned-secret', match.index);
  }
  if (!LOCKFILES.has(posix.basename(path ?? '').toLowerCase())) {
    // claude.ai 的連結（對話、文件的編號）不算。
    const skip = [...line.matchAll(/https?:\/\/claude\.ai\/\S*/g)].map((url) => [url.index, url.index + url[0].length]);
    for (const match of line.matchAll(LONG_TOKEN)) {
      const token = match[0];
      const kinds = [/[A-Z]/, /[a-z]/, /\d/].filter((re) => re.test(token)).length;
      if (kinds < 2 || /^sha(?:256|384|512)-/.test(token)) continue;
      const bits = entropy(token);
      if (kinds === 2 ? bits < 4.6 : bits < (token.length < 48 ? 4.2 : 4.4)) continue;
      if (skip.some(([start, end]) => match.index >= start && match.index < end)) continue;
      hit('entropy', match.index);
    }
  }
  if (words) {
    for (const col of words.find(line)) hit('private-word', col - 1);
    if (words.key && line.includes(words.key)) hit('words-key', line.indexOf(words.key));
  }
  // 清單的值帶著金鑰，拿到整串的人可以猜字驗證，和清單本身一樣不能外流：照格式擋，沒載入清單時也擋。
  for (const match of line.matchAll(WORDS_VALUE)) hit('words-key', match.index);
  return hits;
}

const isMarkdown = (path) => /\.(?:md|markdown|mdx)$/i.test(path ?? '');

/**
 * 掃一段文字，回傳命中的地方（沒有就是空陣列）。
 * @param {string} text
 * @param {{ path?: string, kind?: 'file'|'message'|'path'|'ref', words?: Matcher }} options
 *   kind 是 file 而且不是 Markdown 時，軟規則接受同一行的 leak-ok: 理由。
 * @returns {{ line: number, col: number, rule: string }[]}
 */
export function scanText(text, { path, kind = 'file', words } = {}) {
  const allowOk = kind === 'file' && !isMarkdown(path);
  const findings = [];
  text.split('\n').forEach((raw, index) => {
    const line = clean(raw);
    const ok = allowOk && /leak-ok:\s*\S/.test(line);
    for (const hit of scanLine(line, { path, words })) {
      if (ok && RULES[hit.rule].soft) continue;
      findings.push({ line: index + 1, ...hit });
    }
  });
  return findings;
}

/** 把命中的地方寫成給人看的一句話：在哪裡、哪條規則、怎麼修。 */
export function describe(where, finding) {
  const rule = RULES[finding.rule] ?? { what: finding.what, fix: finding.fix };
  const at = finding.line ? `${where}:${finding.line}${finding.col ? `:${finding.col}` : ''}` : where;
  return `${at}  ${finding.what ?? rule.what}。${finding.fix ?? rule.fix}${rule.soft && finding.softOk !== false ? `；${SOFT_NOTE}` : ''}`;
}

// ── 檔名與檔案 ─────────────────────────────────────────────────────────

/** 不分大小寫一律擋的副檔名：憑證與金鑰、設定、資料、輸出、壓縮檔、照片與文件。 */
const BLOCKED_EXT = new Set([
  'pfx', 'p12', 'pem', 'key', 'cer', 'crt', 'der', 'csr', 'jks', 'keystore', 'p7b', 'p7c', 'p8', 'ppk', 'pkcs12', 'asc', 'gpg', 'pgp',
  'kdbx', 'ovpn', 'mobileprovision',
  'env', 'envrc', 'npmrc', 'pypirc', 'netrc',
  'sqlite', 'sqlite3', 'db', 'db3', 'mdb', 'accdb', 'csv', 'tsv', 'xls', 'xlsx', 'xlsm', 'ods', 'numbers', 'parquet', 'feather', 'h5',
  'hdf5', 'pkl', 'pickle', 'npy', 'npz', 'dat', 'bak', 'dump', 'jsonl', 'ndjson',
  'log', 'har', 'ipynb', 'pcap', 'pcapng', 'heapsnapshot', 'cpuprofile', 'dmp', 'hprof', 'trace',
  'zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'cab', 'iso', 'dmg',
  'jpg', 'jpeg', 'heic', 'heif', 'tif', 'tiff', 'bmp', 'raw', 'dng', 'cr2', 'nef', 'arw', 'pdf', 'doc', 'docx', 'ppt', 'pptx', 'pages',
]);
/** 沒有副檔名、但一看名稱就知道放金鑰或帳號的檔。 */
const BLOCKED_NAME = /^(?:\.env(?!\.example$).*|\.envrc|\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.htpasswd|\.dockercfg|credentials\.json|client_secret.*\.json|known_hosts|authorized_keys|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/i;
/** 可以進 repo 的二進位檔：資料夾與副檔名都要對，300 KB 以下。 */
const BINARY_DIRS = { 'assets/icons/': ['png', 'ico', 'gif', 'webp'], 'assets/fonts/': ['woff', 'woff2', 'ttf', 'otf'] };
const BINARY_MAX = 300 * 1024;
const FIXTURE_MAX = 64 * 1024;
/** 測試程式裡寫死的資料的上限：整個檔與一行。大段的資料放 fixtures/，由產生器產生（D-002 第 7 點 C 批）。 */
const TEST_CODE_MAX = 128 * 1024;
const TEST_LINE_MAX = 1000;
const TEXT_MAX = 1024 * 1024;
const TEST_CODE = /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx|py)$/i;
/** 測試的資料夾：任何一層叫 tests、test、__tests__ 的資料夾（每個套件自己的 tests/ 也算）。 */
const TEST_DIRS = new Set(['tests', 'test', '__tests__']);

/**
 * 路徑在測試的資料夾裡時：{ dir: 那個測試資料夾（例如 packages/model/tests/）, fixture: 是不是在它的 fixtures/ 底下 }；不在時是 undefined。
 */
function testPlace(path) {
  const parts = path.split('/');
  // 不分大小寫：Windows 與 macOS 上 Tests/ 和 tests/ 是同一個資料夾。
  const at = parts.findIndex((part, index) => TEST_DIRS.has(part.toLowerCase()) && index < parts.length - 1);
  if (at < 0) return undefined;
  return { dir: `${parts.slice(0, at + 1).join('/')}/`, fixture: parts[at + 1].toLowerCase() === 'fixtures' && parts.length > at + 2 };
}

/**
 * 測試資料（fixtures/ 底下的檔）的第一行要寫是哪個產生器、用什麼種子與參數做出來的（D-002 第 7 點 C 批），
 * 例如 `# generator: adapters/sim/fixtures.ts seed: 7 params: {"instruments":3}`，JSON 寫成第一個欄位
 * `{"fixture": {"generator": "adapters/sim/fixtures.ts", "seed": 7, "params": {}}, …`。註解符號不限。
 * 照著重新產生、逐字比對在第 1 段和產生器一起做（docs/tasks/skeleton.md）。
 */
const FIXTURE_HEADER = [
  /\bgenerator["']?\s*[:=]\s*["']?[\w@-][\w@./-]*\.(?:mjs|cjs|js|mts|cts|ts|py)\b/,
  /\bseed["']?\s*[:=]\s*["']?\d+/,
  /\bparams["']?\s*[:=]/,
];

const extOf = (path) => {
  const base = posix.basename(path);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
};

/**
 * 檢查一個檔名（新增或改到的檔）：副檔名黑名單、測試資料的位置，與檔名裡的個資。
 * @returns {{ line: number, col: number, rule: string, what?: string, fix?: string }[]}
 */
export function checkPath(path, { words } = {}) {
  const findings = [];
  const add = (what, fix) => findings.push({ line: 0, col: 0, rule: 'path', what, fix });
  if (BLOCKED_EXT.has(extOf(path)) || BLOCKED_NAME.test(posix.basename(path))) {
    add('這種檔不能進 repo（憑證與金鑰、設定、資料、輸出、壓縮檔、照片與文件）', `用 git rm --cached -- "${path}" 拿出暫存區；要留在電腦上的放進 .local/`);
  }
  const place = testPlace(path);
  if (place && !place.fixture && !TEST_CODE.test(path) && posix.basename(path) !== 'README.md') {
    add(`測試資料只放 ${place.dir}fixtures/`, `搬到 ${place.dir}fixtures/，用自編的股票代號與固定種子的產生器做出來`);
  }
  for (const finding of scanText(path, { kind: 'path', words })) findings.push({ ...finding, line: 0, what: `檔名${RULES[finding.rule].what}`, softOk: false });
  return findings;
}

/** UTF-16 的檔：開頭的 BOM，或前面的位元組一半是 0。 */
function isUtf16(bytes) {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return true;
  const head = bytes.subarray(0, 1000);
  if (head.length < 4) return false;
  let even = 0;
  let odd = 0;
  head.forEach((byte, at) => { if (byte === 0) (at % 2 ? odd++ : even++); });
  return Math.max(even, odd) > head.length / 4 && Math.min(even, odd) < head.length / 50;
}
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** .env.example 的值只能是空的或佔位符。 */
function envExampleFindings(text) {
  const findings = [];
  text.split('\n').forEach((line, index) => {
    const match = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || /leak-ok:\s*\S/.test(line)) return;
    const value = match[1].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
    if (value && !isPlaceholder(value) && !/^(?:your|example|changeme|placeholder|replace)/i.test(value)) {
      findings.push({ line: index + 1, col: 1, rule: 'env-example' });
    }
  });
  return findings;
}

/**
 * 檢查一個要進 repo 的檔：檔名、二進位與編碼、大小、內容。
 * @param {{ path: string, bytes: Buffer, mode?: string, words?: Matcher }} file
 * @returns {{ findings: object[], text?: string }} text 是能掃內容的 UTF-8 文字（給 check.mjs 其他的檢查用）
 */
export function checkFile({ path, bytes, mode, words }) {
  if (mode === '160000') return { findings: [] };
  const findings = checkPath(path, { words });
  const add = (what, fix) => findings.push({ line: 0, col: 0, rule: 'file', what, fix });
  if (isUtf16(bytes)) {
    add('是 UTF-16 編碼的檔，內容掃不到', '用編輯器另存成 UTF-8（Windows 的 PowerShell 用 Out-File -Encoding utf8）');
    return { findings };
  }
  let text;
  if (!bytes.subarray(0, 8000).includes(0)) {
    try { text = utf8.decode(bytes); } catch { /* 不是 UTF-8 */ }
  }
  if (text === undefined) {
    const dir = Object.keys(BINARY_DIRS).find((prefix) => path.startsWith(prefix));
    if (!dir || !BINARY_DIRS[dir].includes(extOf(path))) {
      add('是二進位檔，或不是 UTF-8 的文字檔，內容掃不到', `截圖、資料庫這類檔不進 repo；圖示與字型放 ${Object.keys(BINARY_DIRS).join('、')}；文字檔另存成 UTF-8`);
    } else if (bytes.length > BINARY_MAX) {
      add(`二進位檔超過 ${BINARY_MAX / 1024} KB`, '縮小或換成向量圖（SVG）');
    }
    return { findings };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const place = testPlace(path);
  if (place && !place.fixture && TEST_CODE.test(path)) {
    if (bytes.length > TEST_CODE_MAX) add(`測試程式超過 ${TEST_CODE_MAX / 1024} KB`, `大段的資料改由產生器產生，放 ${place.dir}fixtures/；測試本身太長就拆成幾個檔`);
    const long = text.split('\n').findIndex((line) => line.length > TEST_LINE_MAX);
    if (long >= 0) add(`測試程式第 ${long + 1} 行超過 ${TEST_LINE_MAX} 個字`, `大段的資料改由產生器產生，放 ${place.dir}fixtures/`);
  }
  if (place?.fixture && posix.basename(path) !== 'README.md') {
    if (bytes.length > FIXTURE_MAX) add(`測試資料超過 ${FIXTURE_MAX / 1024} KB`, '改成更小的自編資料');
    const first = text.split('\n', 1)[0];
    if (!FIXTURE_HEADER.every((pattern) => pattern.test(first))) {
      add('測試資料的第一行沒寫產生器、種子與參數', '由產生器輸出這個檔，第一行寫 generator: <產生器的路徑> seed: <整數> params: <參數>（寫法見 tools/leak-scan.mjs 的 FIXTURE_HEADER）');
    }
  }
  if (bytes.length > TEXT_MAX && !LOCKFILES.has(posix.basename(path).toLowerCase())) add(`檔案超過 ${TEXT_MAX / 1024 / 1024} MB`, '大的資料或輸出不進 repo，放進 .local/');
  if (posix.basename(path) === '.env.example') findings.push(...envExampleFindings(text));
  findings.push(...scanText(text, { path, kind: 'file', words }));
  return { findings, text };
}

/**
 * 作者、committer 與標籤的 tagger 只准用這幾個名稱（D-017）：雲端帳號的顯示名稱可能帶個人資訊，提交到公開的 repo 就收不回來。
 * 三家 AI 各用各的，看得出是哪一家寫的；GitHub 是網頁上合併時的 committer；最後一個是 repo 擁有者的 GitHub 名稱，早就在公開的歷史裡。
 * 只有使用者同意才加新的名稱。
 */
const IDENT_NAMES = new Set(['Claude', 'Gemini', 'Codex', 'GitHub', 'Kuo.Happiness']);

/**
 * commit-msg 檢查過了，就在訊息最後加這一行。這幾個 committer 的 commit 沒有它就擋（pre-push 與 CI）：跳過檢查做的、
 * 或在還沒裝外層腳本的雲端做的，commit-msg 都沒跑過。擋的是不小心，擋不住故意自己寫上去的。
 * Gemini 的雲端沒裝好時，committer 是帳號的名稱，所以 repo 擁有者的名稱也算；Claude 有自己的 hook，GitHub 網頁上做的沒有 git hook。
 */
const CHECKED = ['Hook-Check', 'passed'];
const CHECKED_COMMITTERS = new Set(['Gemini', 'Codex', 'Kuo.Happiness']);
/** git revert 自己寫的訊息：git 做 revert 與 cherry-pick 時不跑 commit-msg，所以認訊息；cherry-pick 留著原本的作者與訊息，看作者就好。 */
const PLAIN_REVERT = /^(Revert|Reapply) ".*"\n\nThis reverts commit [0-9a-f]{40,64}(\.|, reversing\nchanges made to [0-9a-f]{40,64}\.)\n*$/;
/** 從這一天起才有記號（秒）；以前的 commit 沒有，改不了。看作者的時間：cherry-pick 以前的 commit 留著原本的作者時間。 */
const CHECKED_SINCE = Date.parse('2026-12-23T00:00:00Z') / 1000;
/** 這個 commit 該有記號卻沒有。 */
const unchecked = ({ author, committer, message }) => committer && author?.time >= CHECKED_SINCE && CHECKED_COMMITTERS.has(committer.name) && CHECKED_COMMITTERS.has(author?.name)
  && !new RegExp(`^${CHECKED[0]}: *${CHECKED[1]}$`, 'm').test(message) && !PLAIN_REVERT.test(message);

/** commit 的作者與 committer：名稱只准清單裡的，信箱只准 noreply。訊息不印出那個名稱：它可能就是個人資訊，CI 的 log 是公開的。 */
export function checkIdent(name, email) {
  const findings = [];
  if (!IDENT_NAMES.has(name)) {
    findings.push({ line: 0, col: 0, rule: 'ident', what: '名稱不在允許的清單裡（這裡不印出來）', fix: `名稱設成自己是哪一家：Claude、Gemini 或 Codex，使用者自己提交時用 GitHub 帳號的名稱。例如 git config user.name Claude（只改這個 repo；有設環境變數 GIT_AUTHOR_NAME、GIT_COMMITTER_NAME 的話要一起改），再用 git commit --amend --no-edit --reset-author 重做這個 commit` });
  }
  const [local, domain] = [email.slice(0, email.lastIndexOf('@')), email.slice(email.lastIndexOf('@') + 1)];
  if (!email.includes('@') || !allowedEmail(local, domain) || !/noreply/i.test(email)) {
    findings.push({ line: 0, col: 0, rule: 'email', what: '信箱不是 noreply 的地址', fix: '用 git config user.email 改成 GitHub 給的 …@users.noreply.github.com（或 noreply@anthropic.com），再用 git commit --amend --reset-author 重做這個 commit' });
  }
  return findings;
}

// ── 私人字詞 ───────────────────────────────────────────────────────────

/**
 * 比對用的寫法：全形轉半形、小寫，只留字母與數字（王 小 明、0912-345-678 也比得到）。
 * 回傳每個字（code point）和它在整理過的那一行裡的位置。
 */
export function compact(text) {
  const norm = clean(text).toLowerCase();
  const chars = [];
  const at = [];
  for (const match of norm.matchAll(/[\p{L}\p{N}]/gu)) {
    chars.push(match[0]);
    at.push(match.index);
  }
  return { norm, chars, at };
}
/** 字的種類：中日韓文字前後不用分隔；英文字母或數字要和前後的同類字分開，chen 才不會比到 kitchen。 */
function charClass(char) {
  if (!char) return 'none';
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(char)) return 'cjk';
  if (/\p{L}/u.test(char)) return 'letter';
  if (/\p{N}/u.test(char)) return 'digit';
  return 'other';
}
function separated({ norm, chars, at }, start, end) {
  const first = chars[start];
  const last = chars[end - 1];
  const before = [...norm.slice(0, at[start])].at(-1);
  const after = [...norm.slice(at[end - 1] + last.length)][0];
  const clash = (a, b) => { const kind = charClass(a); return (kind === 'letter' || kind === 'digit') && kind === charClass(b); };
  return !clash(first, before) && !clash(last, after);
}

/**
 * @typedef {{ find(line: string): number[], size: number, key?: string }} Matcher
 * find 回傳一行裡命中的欄位（從 1 算）；size 是清單有幾個字；key 是雜湊的金鑰（雲端的清單才有）。
 */
function makeMatcher(lengths, has, size, key) {
  return {
    size,
    key,
    find(line) {
      const cols = [];
      if (!lengths.size) return cols;
      const parts = compact(line);
      for (const length of lengths) {
        for (let start = 0; start + length <= parts.chars.length; start++) {
          if (has(parts.chars.slice(start, start + length).join('')) && separated(parts, start, start + length)) cols.push(parts.at[start] + 1);
        }
      }
      return cols.sort((a, b) => a - b);
    },
  };
}
const hashWord = (key, word) => createHmac('sha256', key).update(word, 'utf8').digest().subarray(0, 12).toString('base64url');

/** 明文清單：一行一個字，# 開頭是註解。字太短（整理後不到 2 個字）會誤擋一大片，當成清單有錯。 */
export function parseWordList(bytes) {
  if (isUtf16(bytes)) return { error: '私人字詞清單是 UTF-16 編碼，用記事本另存成 UTF-8' };
  let text;
  try { text = utf8.decode(bytes); } catch { return { error: '私人字詞清單不是 UTF-8，用記事本另存成 UTF-8' }; }
  const words = new Set();
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    // # 開頭的行、行尾空一格再接 # 的部分是註解（王小明 # 本人）：不拿掉的話註解會併進那個字，那個字就比對不到。
    const line = raw.replace(/\s#.*$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const word = compact(line).chars;
    if (word.length < 2) return { error: `私人字詞清單第 ${index + 1} 行太短：整理後要有 2 個以上的字母、數字或中文字` };
    words.add(word.join(''));
  }
  return { words: [...words] };
}

/** 雲端環境變數的值：v1:<金鑰>:<字數>.<雜湊>,… ；沒有要擋的字時是 v1:<金鑰>:。 */
const ENV_VALUE = /^v1:([A-Za-z0-9_-]{22}):((?:\d{1,3}\.[A-Za-z0-9_-]{16})(?:,\d{1,3}\.[A-Za-z0-9_-]{16})*)?$/;
export function hashWordList(words, key = randomBytes(16)) {
  const entries = [...new Set(words.map((word) => `${[...word].length}.${hashWord(key, word)}`))];
  return `v1:${key.toString('base64url')}:${entries.join(',')}`;
}

/**
 * 找私人字詞清單：使用者的電腦用 .local/private-words.txt，雲端（CLAUDE_CODE_REMOTE=true）只認環境變數 LEAK_SCAN_WORDS，
 * 工作樹裡的檔誰都寫得進去。
 * @returns {{ matcher: Matcher, source: string } | { missing: true } | { error: string }}
 */
export function loadWords({ root, env = process.env }) {
  const file = env.CLAUDE_CODE_REMOTE === 'true' ? undefined : wordsFile(root);
  if (file) {
    const parsed = parseWordList(readFileSync(file.path));
    if (parsed.error) return parsed;
    const set = new Set(parsed.words);
    return { matcher: makeMatcher(new Set(parsed.words.map((word) => [...word].length)), (word) => set.has(word), set.size), source: file.source };
  }
  const value = env[WORDS_ENV]?.trim();
  if (!value) return { missing: true };
  const match = ENV_VALUE.exec(value);
  if (!match) return { error: `環境變數 ${WORDS_ENV} 的格式不對：用 tools/private-words.html 重新產生，整串貼上` };
  const key = Buffer.from(match[1], 'base64url');
  const entries = match[2] ? match[2].split(',') : [];
  const hashes = new Set(entries.map((entry) => entry.split('.')[1]));
  const lengths = new Set(entries.map((entry) => Number(entry.split('.')[0])));
  return { matcher: makeMatcher(lengths, (word) => hashes.has(hashWord(key, word)), hashes.size, match[1]), source: `環境變數 ${WORDS_ENV}` };
}

/**
 * 使用者電腦上的清單檔：先找這個工作樹的 .local/；git worktree add 開的工作樹沒有 .local/，再找主要工作樹的。
 * 回傳 { path, source }，都沒有時回傳 undefined。
 */
function wordsFile(root) {
  const here = join(root, WORDS_FILE);
  if (existsSync(here)) return { path: here, source: WORDS_FILE };
  let common;
  try { common = resolve(root, git(['rev-parse', '--git-common-dir'], { cwd: root }).toString('utf8').trim()); } catch { return undefined; }
  if (basename(common) !== '.git') return undefined;
  const main = join(dirname(common), WORDS_FILE);
  return existsSync(main) ? { path: main, source: `主要工作樹的 ${WORDS_FILE}` } : undefined;
}

/** 這個資料夾所在的 git 工作樹的最上層；不是 repo、git 找不到時 undefined。 */
export function repoTop(dir) {
  if (!dir) return undefined;
  try { return git(['rev-parse', '--show-toplevel'], { cwd: dir, timeout: 10_000 }).toString('utf8').trim() || undefined; } catch { return undefined; }
}

/** 怎麼建私人字詞清單。這一步只有使用者能做。 */
const WORDS_HOWTO = '這一步要使用者自己做，AI 不建、不改清單，也不拿空清單代替：'
  + `使用者的電腦把要擋的字一行一個寫進 ${WORDS_FILE}；雲端到雲端環境的設定加上環境變數 ${WORDS_ENV}，值用 tools/private-words.html 產生。`
  + '確認沒有要擋的字時，也照樣產生一份空的清單。';
/**
 * 缺清單或清單有錯時，給人看的說明。缺清單一律擋（D-002 第 6 點），用到清單的地方都是：commit-msg 與 pre-push（這個檔的 main）、
 * pre-commit（tools/check.mjs --staged）、gh 送出的文字（command-rules.mjs）、GitHub 工具送出的文字（tool-rules.mjs）、session 開場的說明（cloud-setup.mjs）。
 * 只有看整個 repo 的 tools/check.mjs（CI 沒有清單）缺清單時不擋。
 */
export function wordsProblem(loaded) {
  if (loaded.error) return `${loaded.error}（D-002 第 6 點）`;
  return `找不到私人字詞清單，先不放行（D-002 第 6 點：缺清單就擋，不是略過）。${WORDS_HOWTO}`;
}

// ── git ────────────────────────────────────────────────────────────────

const git = (args, options = {}) => execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
  maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], ...options,
});
const ZERO = /^0+$/;

/** 一次讀很多個 git 物件：回傳 oid → 內容。 */
export function readObjects(oids, cwd) {
  const out = new Map();
  const list = [...new Set(oids)];
  if (!list.length) return out;
  const data = git(['cat-file', '--batch'], { cwd, input: `${list.join('\n')}\n` });
  let at = 0;
  for (const oid of list) {
    const end = data.indexOf(0x0a, at);
    const header = data.subarray(at, end).toString('latin1').split(' ');
    if (header[1] === 'missing') { at = end + 1; continue; }
    const size = Number(header[2]);
    out.set(oid, data.subarray(end + 1, end + 1 + size));
    at = end + 1 + size + 1;
  }
  return out;
}

/** commit 或 tag 物件：作者（或 tagger）、committer、訊息。 */
function parseObject(raw) {
  const text = raw.toString('utf8');
  const split = text.indexOf('\n\n');
  const headers = (split < 0 ? text : text.slice(0, split)).split('\n');
  const ident = (field) => {
    const line = headers.find((header) => header.startsWith(`${field} `));
    const match = line && /^\S+ (.*?) <([^>]*)>(?: (\d+))?/.exec(line);
    return match ? { name: match[1], email: match[2], time: Number(match[3] ?? Infinity) } : undefined;
  };
  const object = /^object ([0-9a-f]+)$/.exec(headers.find((header) => header.startsWith('object ')) ?? '')?.[1];
  return { author: ident('author') ?? ident('tagger'), committer: ident('committer'), message: split < 0 ? '' : text.slice(split + 2), object };
}

const refName = (ref) => ref.replace(/^refs\/(?:heads|tags|remotes)\//, '');

/**
 * 掃 push 要送出去的東西：每個新的 commit 的訊息、作者、committer、新增與改到的檔與檔名，加上分支與標籤的名稱。
 * 新的 commit = 這次推的 commit 能走到、但遠端已知的分支走不到的。merge 進來的 commit 一樣算；
 * merge commit 本身比對第一個 parent，解衝突時加的內容也掃得到。
 * 標籤一層一層往下看（標籤指到標籤），每層的訊息與 tagger 都掃；最後指到檔（blob）或資料夾（tree）時，掃那個檔或資料夾裡的每個檔。
 * requireRead 只有 pre-push 開：另外查進度的格式，與有沒有讀過稿（unreadCommits）。CI 的整段歷史不查：以前的 commit 沒有，squash 過的好幾則接在一起。
 * @param {string} stdin git 給 pre-push 的 ref 清單
 * @returns {string[]} 擋下的原因
 */
export function scanPush({ remote, stdin, cwd, words, requireRead = false }) {
  const problems = [];
  const remotes = git(['remote'], { cwd }).toString('utf8').split('\n').filter(Boolean);
  const exclude = remotes.includes(remote) ? [`--remotes=${remote}`] : [];
  const files = new Map();
  for (const line of stdin.split('\n')) {
    const [localRef, localOid, remoteRef, remoteOid] = line.trim().split(/\s+/);
    if (!localRef || !localOid || ZERO.test(localOid)) continue;
    // 擋下的訊息只說是哪個物件，不寫分支或標籤的名稱：名稱本身可能就是要擋的字，或被擋的 tagger 名稱。
    const pushed = `物件 ${localOid.slice(0, 7)}`;
    for (const ref of new Set([localRef, remoteRef].filter(Boolean))) {
      for (const finding of scanText(refName(ref), { kind: 'ref', words })) problems.push(describe(`指到${pushed} 的分支或標籤名稱`, { ...finding, line: 0, softOk: false }));
    }
    const known = remoteOid && !ZERO.test(remoteOid) && hasObject(remoteOid, cwd) ? [remoteOid] : [];
    let oid = localOid;
    let type = objectType(oid, cwd);
    // 直接推檔或資料夾：沒有訊息可以寫讀稿結果。外面包一層有訊息的標籤就有。
    if (requireRead && (type === 'blob' || type === 'tree')) problems.push(`推送的${pushed} 直接是${type === 'blob' ? '檔' : '資料夾'}，沒有訊息可以寫 Leak-Read: clean，不放行：先提交成 commit，或改用有訊息的標籤（git tag -a）`);
    for (let depth = 0; type === 'tag'; depth++) {
      if (depth > 20) { problems.push(`${pushed}：標籤一層包一層超過 20 層，不放行`); break; }
      const tag = parseObject(readObjects([oid], cwd).get(oid));
      const label = `標籤物件 ${oid.slice(0, 7)} `;
      for (const finding of scanText(tag.message, { kind: 'message', words })) problems.push(describe(`${label}的訊息`, { ...finding, softOk: false }));
      if (requireRead && !parseProgress(tag.message).clean) problems.push(`${label}的訊息沒有 Leak-Read: clean。${READ_HOWTO}`);
      problems.push(...identProblems(tag.author, `${label}的 tagger`));
      if (!tag.object) { problems.push(`${label}讀不出指到哪個物件，不放行`); break; }
      oid = tag.object;
      type = objectType(oid, cwd);
    }
    if (type === 'tag') continue;
    if (type === 'blob') {
      const path = refName(remoteRef || localRef);
      if (!files.has(`${path}\0${oid}`)) files.set(`${path}\0${oid}`, { path, oid, mode: '100644', label: `直接推送的檔（${pushed}）` });
      continue;
    }
    if (type === 'tree') {
      const entries = git(['ls-tree', '-r', '-z', '--full-tree', oid], { cwd }).toString('utf8').split('\0').filter(Boolean);
      for (const entry of entries) {
        const tab = entry.indexOf('\t');
        const [mode, , blob] = entry.slice(0, tab).split(' ');
        const path = entry.slice(tab + 1);
        if (!files.has(`${path}\0${blob}`)) files.set(`${path}\0${blob}`, { path, oid: blob, mode, label: `直接推送的資料夾（${pushed}）裡的 ${path}` });
      }
      continue;
    }
    if (type !== 'commit') { problems.push(`${pushed} 的類型是 ${type || '不知道'}，不放行`); continue; }
    const commits = git(['rev-list', oid, '--not', ...exclude, ...known, '--'], { cwd }).toString('utf8').split('\n').filter(Boolean);
    const raws = readObjects(commits, cwd);
    if (requireRead) {
      const unread = unreadCommits(oid, commits, raws, [...exclude, ...known], cwd);
      if (unread.length) problems.push(`${unread.length} 個 commit 還沒讀過稿（訊息最後沒有 Leak-Read: clean）：${unread.slice(0, 5).map((commit) => commit.slice(0, 7)).join('、')}${unread.length > 5 ? '…' : ''}。${READ_HOWTO}`);
    }
    // 進度的格式只查還沒推到任何遠端的：直接推網址時 git 不說是哪個遠端，commits 會是整段歷史，舊的改不了。
    const unpushed = new Set(requireRead ? git(['rev-list', oid, '--not', '--remotes', ...known, '--'], { cwd }).toString('utf8').split('\n') : []);
    for (const commit of commits) {
      const short = commit.slice(0, 7);
      const { author, committer, message } = parseObject(raws.get(commit));
      for (const finding of scanText(message, { kind: 'message', words })) problems.push(describe(`commit ${short} 的訊息`, { ...finding, softOk: false }));
      if (unpushed.has(commit)) problems.push(...parseProgress(message).problems.map((problem) => `commit ${short} 的訊息：${problem}`));
      problems.push(...identProblems(author, `commit ${short} 的作者`), ...identProblems(committer, `commit ${short} 的 committer`));
      if (unchecked({ author, committer, message }) && !cleanMerge(raws.get(commit), cwd)) problems.push(`commit ${short} 沒有 ${CHECKED.join(': ')}：做這個 commit 時提交前的檢查沒有跑。裝好 hook（與外層腳本）再重做：最新的那個用 git commit --amend --no-edit，更早的從 origin/main 另開分支、把改動重新提交`);
      const parents = git(['rev-list', '--parents', '-n', '1', commit], { cwd }).toString('utf8').trim().split(' ').slice(1);
      const diff = parents.length
        ? git(['diff-tree', '-r', '-z', '--no-renames', parents[0], commit], { cwd })
        : git(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--root', commit], { cwd });
      const fields = diff.toString('utf8').split('\0');
      for (let at = 0; at + 1 < fields.length; at += 2) {
        const [, mode, , oid, status] = fields[at].replace(/^:/, '').split(' ');
        if (!status || status.startsWith('D')) continue;
        const key = `${fields[at + 1]}\0${oid}`;
        if (!files.has(key)) files.set(key, { path: fields[at + 1], oid, mode, label: `commit ${short} 的 ${fields[at + 1]}` });
      }
    }
  }
  const blobs = readObjects([...files.values()].filter((file) => file.mode !== '160000').map((file) => file.oid), cwd);
  for (const file of files.values()) {
    if (file.mode === '160000') continue;
    const bytes = blobs.get(file.oid);
    if (!bytes) { problems.push(`${file.label}：讀不到內容，不放行（這份 clone 可能不完整，先 git fetch 或 git fsck）`); continue; }
    const { findings } = checkFile({ path: file.path, bytes, mode: file.mode, words });
    problems.push(...findings.map((finding) => describe(file.label, finding)));
  }
  return problems;
}
/** 作者這類欄位的檢查；讀不出名稱與信箱（格式怪的物件）也擋，不是略過。 */
function identProblems(ident, label) {
  if (!ident) return [`${label}讀不出來，不放行`];
  return checkIdent(ident.name, ident.email).map((finding) => describe(label, finding));
}
const READ_HOWTO = '推送前要先讀稿（.claude/skills/leak-read/SKILL.md）：請沒參與的 AI 讀過這次要推的每個改動與訊息，沒有發現才在最新的 commit 訊息最後一段寫「Leak-Read: clean」（git commit --amend）。';
/**
 * 還沒讀過稿的 commit。一則 Leak-Read: clean 涵蓋它自己和它之前還沒推的全部，所以沒讀過的是：從帶這一行的 commit 都走不到的。
 * 例外只有 git 自己做的合併（cleanMerge）；合併帶進來的 commit 照樣要讀過，包一個 merge 繞不過去。
 */
function unreadCommits(oid, commits, raws, exclude, cwd) {
  const read = commits.filter((commit) => parseProgress(parseObject(raws.get(commit)).message).clean);
  // 帶那一行的 commit 可能很多，從標準輸入給，不放在指令列。
  const input = [oid, ...read.map((commit) => `^${commit}`)].join('\n');
  const left = git(['rev-list', '--stdin', '--not', ...exclude], { cwd, input: `${input}\n` }).toString('utf8').split('\n').filter(Boolean);
  return left.filter((commit) => !cleanMerge(raws.get(commit), cwd));
}
/**
 * git 自己做得出來的合併：訊息是 git 寫的那一行，而且重新合併一次得到一模一樣的內容（沒有衝突，也沒有人順手改東西）。
 * 重新合併要 git 2.38 以上、剛好兩個 parent；做不到就當成有人改過，要讀稿。
 */
function cleanMerge(raw, cwd) {
  if (!raw || !isPlainMergeMessage(parseObject(raw).message)) return false;
  const header = raw.toString('utf8').split('\n\n', 1)[0];
  const tree = /^tree ([0-9a-f]+)$/m.exec(header)?.[1];
  const parents = [...header.matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1]);
  try { return git(['merge-tree', '--write-tree', '--no-messages', ...parents], { cwd }).toString('utf8').trim() === tree; } catch { return false; }
}
function objectType(oid, cwd) {
  try { return git(['cat-file', '-t', oid], { cwd }).toString().trim(); } catch { return ''; }
}
function hasObject(oid, cwd) {
  try { git(['cat-file', '-e', oid], { cwd }); return true; } catch { return false; }
}

/** 註解行的開頭：core.commentString（git 2.45 起）或 core.commentChar，沒設是 #；auto 由 git 每次自己挑，這裡當成 #。 */
function commentMark(cwd) {
  for (const key of ['core.commentString', 'core.commentChar']) {
    try {
      const value = git(['config', '--get', key], { cwd }).toString('utf8').replace(/\n$/, '');
      if (value && value !== 'auto') return value;
    } catch { /* 沒設 */ }
  }
  return '#';
}

/** 正在做的合併是不是 git 自己合得起來、沒人改過內容的（和 cleanMerge 同一個問法，只是 commit 還沒做出來）。 */
function mergingClean(cwd) {
  const read = (...args) => git(args, { cwd }).toString('utf8').trim();
  try {
    const heads = readFileSync(resolve(cwd, read('rev-parse', '--git-path', 'MERGE_HEAD')), 'utf8').split('\n').filter(Boolean);
    return read('merge-tree', '--write-tree', '--no-messages', 'HEAD', ...heads) === read('write-tree');
  } catch { return false; }
}
/** 檢查過的記號：訊息檔最後加一行。自動的合併不加，加了就認不出是自動的；解過衝突的要加，訊息一樣是 git 寫的那一行。 */
function markChecked(file, cwd) {
  if (!CHECKED_COMMITTERS.has(/^(.*?) </.exec(git(['var', 'GIT_COMMITTER_IDENT'], { cwd }).toString('utf8'))?.[1])) return;
  if (isPlainMergeMessage(stripComments(readFileSync(file, 'utf8'), commentMark(cwd))) && mergingClean(cwd)) return;
  git(['interpret-trailers', '--in-place', '--no-divider', '--if-exists', 'doNothing', '--trailer', CHECKED.join(': '), file], { cwd });
}

/** commit-msg：訊息（git 會拿掉的註解行與剪刀線以下不算）與它的進度格式、作者、committer、目前的分支名稱。Leak-Read 有沒有寫由 pre-push 查。 */
export function scanCommitMessage({ message, cwd, words }) {
  const problems = [];
  // 沒開編輯器（-m、-F）時 git 把註解行原樣存進去，也把 GIT_EDITOR 設成「:」告訴 hook：那幾行照樣要查。
  const kept = process.env.GIT_EDITOR === ':' ? message : stripComments(message, commentMark(cwd));
  const progress = parseProgress(kept);
  problems.push(...progress.problems.map((problem) => `commit 訊息：${problem}`));
  if (progress.misplaced.length && !isSquashMessage(kept)) problems.push(`commit 訊息：${progress.misplaced.join('、')} 要寫在訊息的最後一段（前面空一行，那一段只放「名稱: 值」的行，後面可以再接 Co-Authored-By: 這類）`);
  for (const finding of scanText(kept, { kind: 'message', words })) problems.push(describe('commit 訊息', { ...finding, softOk: false }));
  for (const [who, variable] of [['commit 的作者', 'GIT_AUTHOR_IDENT'], ['commit 的 committer', 'GIT_COMMITTER_IDENT']]) {
    const match = /^(.*?) <([^>]*)>/.exec(git(['var', variable], { cwd }).toString('utf8'));
    problems.push(...identProblems(match ? { name: match[1], email: match[2] } : undefined, who));
  }
  let branch = '';
  try { branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd }).toString('utf8').trim(); } catch { /* detached HEAD */ }
  if (branch) for (const finding of scanText(branch, { kind: 'ref', words })) problems.push(describe('目前的分支名稱', { ...finding, line: 0, softOk: false }));
  return problems;
}

// ── 指令列 ─────────────────────────────────────────────────────────────

function main(argv) {
  const root = git(['rev-parse', '--show-toplevel']).toString('utf8').trim();
  const mode = argv[0];
  if (mode === '--hash-words') {
    if (process.env.CLAUDE_CODE_REMOTE === 'true') return fail('雲端不讀明文的私人字詞清單；在使用者的電腦執行，或用 tools/private-words.html 產生');
    const file = join(root, WORDS_FILE);
    if (!existsSync(file)) return fail(`先把要擋的字一行一個寫進 ${WORDS_FILE}`);
    const parsed = parseWordList(readFileSync(file));
    if (parsed.error) return fail(parsed.error);
    writeFileSync(join(root, WORDS_ENV_FILE), `${WORDS_ENV}=${hashWordList(parsed.words)}\n`);
    console.log(`已寫進 ${WORDS_ENV_FILE}（${parsed.words.length} 個字）。用記事本打開，把等號後面的整串貼到雲端環境的環境變數 ${WORDS_ENV}。`);
    return;
  }
  const loaded = loadWords({ root });
  if (mode === '--words-status') {
    if (!loaded.matcher) return fail(wordsProblem(loaded));
    console.log(`私人字詞清單：${loaded.source}，${loaded.matcher.size} 個字`);
    return;
  }
  if (mode === '--history') return scanHistory(root, loaded);
  if (mode !== '--commit-msg' && mode !== '--pre-push') return fail('用法見 tools/leak-scan.mjs 開頭的說明');
  // 該經過外層腳本的雲端（Gemini）：這次的 git 沒經過它就擋（用完整路徑叫 git 也看得出來）。
  const guard = hookGuardProblem();
  if (guard) return fail(guard);
  if (!loaded.matcher) return fail(wordsProblem(loaded));
  const words = loaded.matcher;
  const problems = mode === '--commit-msg'
    ? scanCommitMessage({ message: readFileSync(argv[1], 'utf8'), cwd: root, words })
    : scanPush({ remote: argv[1] ?? '', stdin: readFileSync(0, 'utf8'), cwd: root, words, requireRead: true });
  if (problems.length) {
    const where = mode === '--commit-msg' ? 'commit 訊息與作者' : '這次要推的 commit';
    return fail(`外流檢查沒通過（${where}），${problems.length} 個問題：\n${problems.join('\n')}\n沒通過就修到通過，不用 --no-verify 跳過。`);
  }
  if (mode === '--commit-msg') markChecked(resolve(argv[1]), root);
}
/**
 * 整段歷史（CI 用，D-002 第 7 點 C 批）：HEAD 走得到的每個 commit，照 pre-push 的規則掃（每個 commit 新增或改到的檔、訊息、作者）；
 * 先加後刪的內容也掃得到。淺層 clone 看不到前面的 commit，直接失敗，不要假裝掃完。CI 沒有私人字詞清單，有清單才比對。
 */
function scanHistory(root, loaded) {
  if (loaded.error) return fail(wordsProblem(loaded));
  if (git(['rev-parse', '--is-shallow-repository'], { cwd: root }).toString('utf8').trim() === 'true') {
    return fail('這是淺層 clone，看不到整段歷史，不放行：actions/checkout 要設 fetch-depth: 0，或先 git fetch --unshallow');
  }
  const head = git(['rev-parse', 'HEAD'], { cwd: root }).toString('utf8').trim();
  const count = git(['rev-list', '--count', 'HEAD'], { cwd: root }).toString('utf8').trim();
  const problems = scanPush({ remote: '', stdin: `HEAD ${head} HEAD ${'0'.repeat(head.length)}\n`, cwd: root, words: loaded.matcher });
  if (problems.length) return fail(`整段歷史的外流檢查沒通過（${count} 個 commit），${problems.length} 個問題：\n${problems.join('\n')}\n已經推上去的內容要先當成外流處理（換掉金鑰），再和使用者談要不要改寫歷史。`);
  console.log(`整段歷史的外流檢查通過：${count} 個 commit${loaded.matcher ? '' : '；沒有私人字詞清單，私人字詞沒有比對'}`);
}
function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

/** 是不是直接執行這個檔：兩邊都換成真正的路徑再比，經過符號連結執行時 node 載入的是真正的路徑。 */
function runDirectly() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (runDirectly()) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    fail(`外流檢查本身出錯，不放行（tools/leak-scan.mjs）：${error?.message ?? error}`);
  }
}
