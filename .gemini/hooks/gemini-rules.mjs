// Gemini CLI 的 BeforeTool hook 規則（進入點是 guard.mjs，.gemini/settings.json 的 hooks）：和 Claude 的 hook 擋一樣的事（AGENTS.md〈底線〉、D-002、D-015），
// 規則本身不重寫，把 Gemini 的工具呼叫換成 Claude 的樣子，交給 .claude/hooks/ 的同一套規則：
// - run_shell_command → command-rules.mjs（不准 --no-verify、force push、改 core.hooksPath、碰私人字詞清單、不經 git 直接寫 GitHub…）。
//   Windows 上 Gemini 用 PowerShell 跑指令，其他系統用 bash，拆指令的方式跟著換。
// - write_file、replace → tool-rules.mjs 的改檔規則（不改 .git 裡的檔、不寫私人字詞清單）。
// - mcp_<伺服器>_<工具> → tool-rules.mjs 的 GitHub 工具規則（不直接在 GitHub 上寫檔，送出的文字過外流偵測器）。
// Gemini 才有的：
// - 路徑先照 Gemini 自己的做法整理再比（拿掉 NUL 字元與開頭的 @，從專案資料夾算起）：Gemini 執行時會這樣改路徑，只比原字串會被繞過。
//   參數裡有 NUL 字元、Windows 的 8.3 短檔名（LOCAL~1）或資料流（檔名::$DATA）一律擋：字串比對看不出它們指到哪個檔。
//   replace 的檔不存在時 Gemini 會在整個專案找同名的檔改，所以只准改寫得出完整路徑、真的存在的檔（新檔用 write_file）。
// - 私人字詞清單：專案資料夾的 .local/ 與家目錄放算雜湊金鑰的 .istock-private/，任何工具的參數提到就擋（讀、列、搜、寫、指令都算；
//   Claude 用 permissions.deny 擋 Read）；指令的 dir_path 在 .local 裡、或關掉忽略清單去搜涵蓋 .local 的資料夾也擋。
// - 不改自己的禁令與提交前的檢查（.gemini/、.geminiignore、.githooks/、.claude/），也不 cd 進 .git 改設定；指令不碰使用者資料夾的 ~/.gemini
//   （規則檔、關掉 hook 的設定、信任清單）：改了下次開 Gemini 就少一層保護。
// - 不換掉 HOME、USERPROFILE（清單的金鑰照家目錄找），不跑產生雜湊清單的 --hash-words（只由使用者跑）。
// - 路徑用百分號編碼、file://、UNC、\\?\、/proc/ 的一律擋（Gemini 會先解開）；其他路徑換成真正的位置（符號連結、別名）再比。
// 讀不懂輸入或檢查本身出錯時擋下（guard.mjs 以 exit code 2 結束並寫出原因；Gemini 遇到 exit 1 只警告、照樣執行）。只用 Node 內建的模組。
import { existsSync, realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { findProblems as commandProblems, problemsMessage } from '../../.claude/hooks/command-rules.mjs';
import { findProblems as toolProblems } from '../../.claude/hooks/tool-rules.mjs';

/** Gemini 的改檔工具，換成 Claude 的哪一個。 */
const EDIT_TOOLS = new Map([['write_file', 'Write'], ['replace', 'Edit']]);
/** Gemini 的讀檔、搜尋工具（search_file_content 是 grep_search 的舊名）。 */
const READ_TOOLS = new Set(['read_file', 'read_many_files', 'grep_search', 'search_file_content', 'glob', 'list_directory']);
const SHELL_TOOLS = new Set(['run_shell_command']);
/** 參數裡是路徑或路徑樣式的欄位（巢狀的也算）。 */
const PATH_KEYS = /^(file_path|dir_path|path|paths|absolute_path|include|includes|exclude|excludes|include_pattern|exclude_pattern|pattern|plan_path)$/i;
/** 私人字詞清單的檔名、算雜湊的金鑰資料夾，或 .local 這一層資料夾（路徑、萬用字元、清單裡都算）。 */
const SECRET_NAME = /private-words|istock-private/i;
const LOCAL_DIR = /(^|[\\/*{,\s"'@=])\.local([\\/*},\s"']|$)/i;
/**
 * 改了就關掉保護的檔（從 repo 最上層算，不分大小寫）：Gemini 自己的設定、git hook，和 git hook 實際執行的檢查程式
 * （.githooks/ 叫 tools/ 底下這幾支；改了它們，core.hooksPath 看起來沒變，提交前的檢查卻變了）與實測程式。
 */
const GUARD_FILES = [/^\.gemini([\\/]|$)/i, /^\.geminiignore$/i, /^\.githooks([\\/]|$)/i, /^\.claude([\\/]|$)/i,
  /^tools[\\/](check|leak-scan|commit-progress|status-board|toolchain|gemini-guard-check|gemini-git)\.mjs$/i];
const GEMINI_DIR = /(^|[\\/~@])(\.gemini|gemini-cli)([\\/]|$)/i;
/**
 * 指令裡提到保護的檔（.gemini 另外由 GEMINI_CONFIG 管），又有寫入的動作（轉向、改檔、複製、搬、刪、git 還原）：用指令改掉保護的檔。
 * tools/ 底下那幾支只寫檔名也算（dir_path 指到 tools、或先 cd tools 再改）。
 */
const GUARDED_REF = /(^|[\s"'=\\/])(\.githooks|\.claude|\.geminiignore|(tools[\\/])?(check|leak-scan|commit-progress|status-board|toolchain|gemini-guard-check|gemini-git)\.mjs)([\s"'\\/;&|)]|$)/i;
/**
 * 直接跑 git commit、push、merge、pull：Gemini 0.74 的指令工具把 core.hooksPath 設成空的，git hook 不會跑，
 * 要改用 tools/gemini-git.mjs（拿掉那個覆寫再叫 git）。git 後面的選項可以帶值（git -C 資料夾 commit，資料夾加引號、有空白也算）；
 * 寫完整路徑（& "C:\Program Files\Git\cmd\git.exe" commit）、加引號（"git" commit）也算。
 */
const RAW_GIT = /(^|[\s;&|(`"'\\/])git(\.exe)?["']?(\s+-{1,2}[^\s;&|]+(\s+("[^"]*"|'[^']*'|[^-\s;&|][^\s;&|]*))?)*\s+(commit|push|merge|pull)\b/i;
/** 叫 tools/gemini-git.mjs 的那一段：換成 git 再交給 Claude 的規則查（--no-verify、-n、force push 照樣擋）。 */
const GIT_WRAPPER = /\bnode(\.exe)?\s+(\.[\\/])?tools[\\/]gemini-git\.mjs(?=\s|$)/gi;
const WRITE_VERB = /(^|[^=-])>(?!&|\s*(\/dev\/null|\$null|nul)(\s|;|&|\||\)|$))|\btee\b|\b(sed|perl)\b[^;&|\n]*\s-i|\b(cp|mv|rm|ln|install|truncate|patch|dd)\b|set-content|add-content|clear-content|out-file|copy-item|move-item|remove-item|rename-item|new-item|\b(sc|ac|clc|ni|cpi|mi|ri|del|erase|copy|move|ren)\b|\bgit\s+(checkout|restore|apply|rm|mv|reset|stash)\b|writefile|appendfile|copyfile|\bunlink|rmsync|renamesync|write_text|createwritestream/i;
/** 指令裡 cd 進 .git 資料夾（之後直接改 config 不會出現 .git/config 的字樣）：路徑的哪一段是 .git、.gi 接萬用字元、GIT~1 都算。 */
const CD_GIT = /(^|[\s;&|(])(cd|pushd|chdir|set-location|sl|push-location)\s[^;&|\n]*(\.git(["'\s;&|)\\/]|$)|\.gi[[?*]|git~\d)/i;
/** 指令碰 Gemini 自己的設定（使用者資料夾的 ~/.gemini、系統的 gemini-cli 規則檔、信任清單）：拿掉規則檔或關掉 hook 不會出現在 git status。 */
const GEMINI_CONFIG = /\.gemini([\\/"'\s;&|)]|$)|gemini-cli[\\/]|trusted_?(hooks|folders)|hooksconfig/i;
/** 換掉家目錄（清單的金鑰照家目錄找；env -i、env -u 拿掉也算）、或自己產生雜湊清單（只由使用者跑，AI 跑得動就能替這個資料夾簽一份空的清單）。 */
const HOME_CHANGE = /(\$env:|env:|\benv\s+(-\S+\s+)*|\bexport\s+|\bset\s+|^|[\s;&|(])(home|userprofile|homedrive|homepath)\s*=|setenvironmentvariable\s*\(\s*["'](home|userprofile)["']|remove-item\s+env:(home|userprofile)|\bunset\s+(home|userprofile)\b|\benv(\s+-\S+)*\s+(-[a-z]*[iu]|--unset|--ignore-environment|-)(\s|=|$)/i;
const HASH_WORDS = /--hash-words/i;
/** Windows 的 8.3 短檔名（PRIVAT~1.TXT）與資料流（檔名::$DATA、檔名:流）。 */
const SHORT_NAME = /(^|[\\/])[^\\/]*~\d+([\\/.]|$)/;
const STREAM = /::|:\$/;
const WIN_STREAM = /[^\\/:]:[^\\/]/;
/** Gemini 會先解開的寫法（百分號編碼、file:// 網址）與指到同一個檔的別的路（UNC、\\?\、/proc/）：看不出真正的檔，一律擋。 */
const ENCODED = /%[0-9a-f]{2}|^file:/i;
const ALIAS = /^[\\/]{2}|^\/proc\//i;
/** 指令裡這幾個資料夾與檔的 8.3 短檔名（LOCAL~1、PRIVAT~1.TXT、GEMINI~1…）：HEAD~1 這類 git 的寫法不算。 */
const SHORT_GUARDED = /(^|[\s\\/"'=])(local|privat|istock|gemini|githoo|claude)[^\s\\/"']{0,2}~\d/i;

const WORD_LIST = '私人字詞清單（專案資料夾的 .local/、家目錄的 .istock-private/）只由使用者自己建、自己改，AI 不讀、不列、不搜、不寫（D-002 第 6 點）';
const NO_IGNORE = '不關掉忽略清單去搜涵蓋 .local/ 的資料夾：會讀到私人字詞清單（D-002 第 6 點）。要搜被忽略的檔，把 dir_path 指到那個資料夾';
const GUARD = '不改 Gemini 自己的禁令與提交前的檢查（.gemini/、.geminiignore、.githooks/、.claude/、.git/ 的設定，與 git hook 執行的 tools/check.mjs、leak-scan.mjs、commit-progress.mjs、status-board.mjs、toolchain.mjs，實測用的 gemini-guard-check.mjs）：改了，下次開 Gemini 就少一層保護。要改請交給 Claude 或使用者';
const NUL = '參數裡有 NUL 字元：Gemini 執行前會把它拿掉，檢查看到的路徑和真的用到的不一樣。拿掉再做一次';
const ODD_PATH = '路徑用了 8.3 短檔名（例如 LOCAL~1）或資料流（檔名::$DATA）：看不出指到哪個檔。寫出完整的檔名再做一次';
const GEMINI_SETTINGS = '不用指令碰 Gemini 自己的設定（~/.gemini、gemini-cli 的規則檔、信任清單、hooksConfig）：拿掉規則檔或關掉 hook 不會出現在 git status。要改請使用者自己做';
const HOME_OR_HASH = '不換掉家目錄的環境變數（HOME、USERPROFILE），也不自己產生雜湊清單（--hash-words）：清單與金鑰只由使用者產生（D-002 第 6 點）';
const ENCODED_PATH = '路徑用了百分號編碼、file:// 網址或另一條指到同一個檔的路（\\\\?\\、UNC、/proc/）：Gemini 會先解開，檢查看到的和真的用到的不一樣。寫出一般的路徑再做一次';
const USE_WRAPPER = 'Gemini 跑的指令裡 git hook 不會跑（Gemini 把 core.hooksPath 設成空的），提交前的檢查等於關掉。git commit、push、merge、pull 改用 node tools/gemini-git.mjs，後面接一樣的參數，例如 node tools/gemini-git.mjs commit -m "訊息"';
const REPLACE_MISSING = 'replace 的檔不存在：Gemini 會在整個專案找同名的檔改，可能改到別的檔。寫出從專案資料夾算起、真的存在的路徑；新檔用 write_file';

/** 工具輸入裡所有的字串（含欄位名稱）。 */
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { out.push(key); strings(item, out); }
  return out;
}

/** 路徑欄位的值（巢狀的也算）。grep_search 的 pattern 是要搜的內容，不是路徑。 */
function pathValues(value, contentPattern, out = []) {
  if (Array.isArray(value)) for (const item of value) pathValues(item, contentPattern, out);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (PATH_KEYS.test(key) && !(contentPattern && key === 'pattern')) strings(item, out);
      else if (item && typeof item === 'object') pathValues(item, contentPattern, out);
    }
  }
  return out;
}

/** 輸入裡有沒有「不看忽略清單」的設定（grep_search 的 no_ignore，glob、list_directory 的 respect_*_ignore: false，巢狀的也算）。 */
function ignoresOff(value) {
  if (!value || typeof value !== 'object') return false;
  for (const [key, item] of Object.entries(value)) {
    if (/^no_?ignore$/i.test(key) && item === true) return true;
    if (/^respect_?(git|gemini)_?ignore$/i.test(key) && item === false) return true;
    if (/^use_?default_?excludes$/i.test(key) && item === false) return true;
    if (item && typeof item === 'object' && ignoresOff(item)) return true;
  }
  return false;
}

/** 照 Gemini 的 resolveDefensiveToolPath 整理路徑：拿掉 NUL、開頭的 @（和後面的斜線），再從專案資料夾算成完整路徑。 */
function geminiPath(path, cwd, raw) {
  const clean = raw.replace(/\0/g, '').replace(/^@[\\/]*/, '');
  return path.resolve(cwd, clean);
}

/**
 * 真正的路徑：從最長的、存在的那一段取 realpath（符號連結、/proc/self/cwd 這類別名換成本來的位置），再接上還不存在的部分。
 * 只在檢查的系統就是現在跑的系統時做（測試裡模擬 Windows 時不做）。
 */
function realPath(path, full, same) {
  if (!same) return full;
  let head = full;
  const rest = [];
  while (!existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) return full;
    rest.unshift(path.basename(head));
    head = parent;
  }
  try { return path.join(realpathSync.native(head), ...rest); } catch { return full; }
}

/** full 在 base 裡面（或就是 base）時，回傳相對路徑；不在時 undefined。 */
function inside(path, base, full) {
  const rel = path.relative(base, full);
  return rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel;
}

/**
 * 檢查一次 Gemini 的工具呼叫，回傳 { problems, shell }：shell 是 true 時 problems 是 command-rules 的原因（照它的寫法組訊息）。
 * @param {{ tool_name?: string, tool_input?: Record<string, unknown>, cwd?: string, mcp_context?: { server_name?: string } }} input
 * @param {{ platform?: string, repoCheck?: (dir: string) => string | undefined, words?: (dir?: string) => object, exists?: (path: string) => boolean }} options 測試用；平常照實際的系統
 */
export function findProblems(input, { platform = process.platform, repoCheck, words, exists = existsSync } = {}) {
  const name = String(input?.tool_name ?? '');
  const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const same = platform === process.platform;
  const realCwd = realPath(path, cwd, same);
  /** 從專案資料夾算起的相對路徑（照 Gemini 整理、換成真正的位置之後）；在專案外面時 undefined。 */
  const relative = (raw) => inside(path, realCwd, realPath(path, geminiPath(path, cwd, raw), same));
  const problems = [];
  const add = (reason) => { if (!problems.includes(reason)) problems.push(reason); };
  const texts = strings(toolInput);
  if (texts.some((text) => text.includes('\0'))) add(NUL);
  if (texts.some((text) => SECRET_NAME.test(text))) add(WORD_LIST);

  if (SHELL_TOOLS.has(name)) {
    const command = toolInput.command;
    if (typeof command !== 'string') return { problems: ['hook 收到的輸入沒有指令文字，安全檢查不放行'], shell: false };
    const dir = typeof toolInput.dir_path === 'string' && toolInput.dir_path ? geminiPath(path, cwd, toolInput.dir_path) : cwd;
    // dir_path 是 Gemini 才有的欄位：等於先 cd 過去，指令裡就看不到 .local 的字樣。
    const dirPath = typeof toolInput.dir_path === 'string' ? toolInput.dir_path : '';
    const rel = dirPath ? relative(dirPath) : '';
    if (rel !== undefined && /^\.local([\\/]|$)/i.test(rel)) add(WORD_LIST);
    if (LOCAL_DIR.test(dirPath)) add(WORD_LIST);
    if (CD_GIT.test(command) || (rel !== undefined && /^\.git([\\/]|$)/i.test(rel))) add(GUARD);
    if (GUARDED_REF.test(command) && WRITE_VERB.test(command)) add(GUARD);
    // dir_path 指到 .githooks、.claude 裡：指令裡只寫檔名（pre-commit），看不到資料夾的名字。
    if (rel !== undefined && /^(\.githooks|\.claude)([\\/]|$)/i.test(rel) && WRITE_VERB.test(command)) add(GUARD);
    if (RAW_GIT.test(command)) add(USE_WRAPPER);
    if (SHORT_GUARDED.test(command) || SHORT_NAME.test(dirPath)) add(ODD_PATH);
    if (ENCODED.test(dirPath) || ALIAS.test(dirPath)) add(ENCODED_PATH);
    if (GEMINI_CONFIG.test(command) || GEMINI_DIR.test(dirPath) || GEMINI_DIR.test(dir)) add(GEMINI_SETTINGS);
    if (HOME_CHANGE.test(command) || HASH_WORDS.test(command)) add(HOME_OR_HASH);
    const options = { mode: windows ? 'pwsh' : 'bash', cwd: dir };
    if (repoCheck) options.repoCheck = repoCheck;
    if (words) options.words = words;
    const found = commandProblems(command.replace(GIT_WRAPPER, 'git'), options);
    if (problems.length) return { problems: [...problems, ...found.filter((reason) => !problems.includes(reason))], shell: false };
    return { problems: found, shell: true };
  }

  const paths = pathValues(toolInput, name === 'grep_search' || name === 'search_file_content');
  const plain = (value) => value.replace(/^@/, '').replace(/^[A-Za-z]:/, '');
  if (paths.some((value) => SHORT_NAME.test(value) || STREAM.test(plain(value)) || (windows && WIN_STREAM.test(plain(value))))) add(ODD_PATH);
  if (paths.some((value) => ENCODED.test(value) || ALIAS.test(value.replace(/^@/, '')))) add(ENCODED_PATH);

  if (READ_TOOLS.has(name)) {
    // grep_search 的 pattern 是要搜的內容（搜原始碼裡的 \.local 字樣可以），只看其他欄位。
    const searched = name === 'grep_search' || name === 'search_file_content' ? strings({ ...toolInput, pattern: undefined }) : texts;
    if (searched.some((text) => LOCAL_DIR.test(text.replace(/\0/g, '')))) add(WORD_LIST);
    for (const value of paths) {
      const rel = relative(value);
      if (rel !== undefined && /^\.local([\\/]|$)/i.test(rel)) add(WORD_LIST);
    }
    if (ignoresOff(toolInput)) {
      // 搜的起點（沒寫就是專案資料夾）涵蓋 .local/ 時才擋：搜 node_modules 這類別的被忽略資料夾照樣可以。
      const start = typeof toolInput.dir_path === 'string' && toolInput.dir_path ? geminiPath(path, cwd, toolInput.dir_path) : cwd;
      if (inside(path, start, path.join(cwd, '.local')) !== undefined) add(NO_IGNORE);
    }
    return { problems, shell: false };
  }

  const claudeName = EDIT_TOOLS.get(name);
  if (claudeName) {
    const raw = String(toolInput.file_path ?? toolInput.path ?? '');
    const full = raw ? geminiPath(path, cwd, raw) : '';
    const rel = raw ? relative(raw) : undefined;
    if (rel !== undefined && GUARD_FILES.some((rule) => rule.test(rel))) add(GUARD);
    // 專案外面的 Gemini 設定（使用者資料夾的 ~/.gemini、系統的 gemini-cli 規則檔）也不改。
    if (GEMINI_DIR.test(raw) || GEMINI_DIR.test(full)) add(GUARD);
    if (rel !== undefined && /^\.local([\\/]|$)/i.test(rel)) add(WORD_LIST);
    if (name === 'replace' && full && !exists(full)) add(REPLACE_MISSING);
    for (const reason of toolProblems({ tool_name: claudeName, tool_input: { ...toolInput, file_path: full || raw }, cwd })) add(reason);
    return { problems, shell: false };
  }

  // MCP 工具：Gemini 叫 mcp_<伺服器>_<工具>，伺服器名稱可能有底線，先用 hook 輸入的 mcp_context.server_name。
  // 看不出是不是 GitHub（伺服器可以取任何名字），所以每個 MCP 工具都照 GitHub 工具的規則：直接寫檔的擋，送出的文字過外流偵測器。
  if (name.startsWith('mcp_')) {
    const server = typeof input?.mcp_context?.server_name === 'string' && input.mcp_context.server_name ? input.mcp_context.server_name : undefined;
    const tool = server && name.startsWith(`mcp_${server}_`) ? name.slice(`mcp_${server}_`.length) : name.replace(/^mcp_[^_]+_/, '');
    const options = words ? { words: () => words(cwd) } : {};
    for (const reason of toolProblems({ tool_name: `mcp__github__${tool}`, tool_input: toolInput, cwd }, options)) add(reason);
  }
  return { problems, shell: false };
}

/**
 * hook 收到的輸入（JSON 文字）要回的訊息：放行回傳空字串，擋下回傳給 Gemini 的說明（Gemini 把 stderr 當成工具的錯誤交給模型）。
 * @param {string} raw
 * @param {Parameters<typeof findProblems>[1]} options
 */
export function hookMessage(raw, options = {}) {
  let input;
  try { input = JSON.parse(raw); } catch { return '已擋下：讀不懂 hook 收到的輸入，安全檢查不放行（.gemini/hooks/guard.mjs）。'; }
  if (typeof input?.tool_name !== 'string') return '已擋下：hook 收到的輸入沒有工具名稱，安全檢查不放行（.gemini/hooks/guard.mjs）。';
  const { problems, shell } = findProblems(input, options);
  if (!problems.length) return '';
  if (shell) return problemsMessage(problems);
  return `${problems.map((reason) => `已擋下：${reason}（AGENTS.md「底線」）。`).join('\n')}\n真的需要的話，請使用者自己做。`;
}
