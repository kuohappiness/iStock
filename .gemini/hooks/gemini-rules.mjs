// Gemini CLI 的 BeforeTool hook 規則（進入點是 guard.mjs，.gemini/settings.json 的 hooks）：和 Claude 的 hook 擋一樣的事（AGENTS.md〈底線〉、D-002、D-015），
// 規則本身不重寫，把 Gemini 的工具呼叫換成 Claude 的樣子，交給 .claude/hooks/ 的同一套規則：
// - run_shell_command → command-rules.mjs（不准 --no-verify、force push、改 core.hooksPath、碰私人字詞清單、不經 git 直接寫 GitHub…）。
//   Windows 上 Gemini 用 PowerShell 跑指令，其他系統用 bash，拆指令的方式跟著換。
// - write_file、replace → tool-rules.mjs 的改檔規則（不改 .git 裡的檔、不寫私人字詞清單）。
// - mcp_<伺服器>_<工具> → tool-rules.mjs 的 GitHub 工具規則（不直接在 GitHub 上寫檔，送出的文字過外流偵測器）。
// Gemini 才有的三條：
// - 讀檔、搜尋的工具不碰 .local/（私人字詞清單放的地方；Claude 用 permissions.deny 擋 Read），也不關掉忽略清單去搜涵蓋 .local/ 的資料夾。
// - 不改自己的禁令與提交前的檢查（.gemini/、.geminiignore、.githooks/、.claude/）：改了下次開 Gemini 就沒有這層保護；要改交給 Claude 或使用者。
// - 其他工具的參數提到私人字詞清單的檔名一律擋。
// 讀不懂輸入或檢查本身出錯時擋下（guard.mjs 以 exit code 2 結束；Gemini 遇到 exit 1 只警告、照樣執行，所以出錯一定要是 2）。只用 Node 內建的模組。
import { posix, win32 } from 'node:path';
import { findProblems as commandProblems, problemsMessage } from '../../.claude/hooks/command-rules.mjs';
import { findProblems as toolProblems } from '../../.claude/hooks/tool-rules.mjs';

/** Gemini 的改檔工具，換成 Claude 的哪一個。 */
const EDIT_TOOLS = new Map([['write_file', 'Write'], ['replace', 'Edit']]);
/** Gemini 的讀檔、搜尋工具（search_file_content 是 grep_search 的舊名）。 */
const READ_TOOLS = new Set(['read_file', 'read_many_files', 'grep_search', 'search_file_content', 'glob', 'list_directory']);
const SHELL_TOOLS = new Set(['run_shell_command']);
/** 私人字詞清單的檔名，或 .local 這一層資料夾（路徑、萬用字元與清單裡都算）。 */
const WORD_LIST_NAME = /private-words/i;
const LOCAL_DIR = /(^|[\\/*{,\s"'])\.local([\\/*},\s"']|$)/i;
/** 改了就關掉保護的檔（從 repo 最上層算，不分大小寫）。 */
const GUARD_FILES = [/^\.gemini([\\/]|$)/i, /^\.geminiignore$/i, /^\.githooks([\\/]|$)/i, /^\.claude([\\/]|$)/i];

const WORD_LIST = '私人字詞清單（.local/ 資料夾）只由使用者自己建、自己改，AI 不讀、不搜、不寫（D-002 第 6 點）';
const NO_IGNORE = '不關掉忽略清單去搜涵蓋 .local/ 的資料夾：會讀到私人字詞清單（D-002 第 6 點）。要搜被忽略的檔，把 dir_path 指到那個資料夾';
const GUARD = '不改 Gemini 自己的禁令與提交前的檢查（.gemini/、.geminiignore、.githooks/、.claude/）：改了，下次開 Gemini 就少一層保護。要改請交給 Claude 或使用者';

/** 工具輸入裡所有的字串（含欄位名稱）。 */
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { out.push(key); strings(item, out); }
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

/**
 * 檢查一次 Gemini 的工具呼叫，回傳 { problems, shell }：shell 是 true 時 problems 是 command-rules 的原因（照它的寫法組訊息）。
 * @param {{ tool_name?: string, tool_input?: Record<string, unknown>, cwd?: string }} input
 * @param {{ platform?: string, repoCheck?: (dir: string) => string | undefined, words?: (dir?: string) => object }} options 測試用；平常照實際的系統
 */
export function findProblems(input, { platform = process.platform, repoCheck, words } = {}) {
  const name = String(input?.tool_name ?? '');
  const toolInput = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();

  if (SHELL_TOOLS.has(name)) {
    const command = toolInput.command;
    if (typeof command !== 'string') return { problems: ['hook 收到的輸入沒有指令文字，安全檢查不放行'], shell: false };
    const dir = typeof toolInput.dir_path === 'string' && toolInput.dir_path ? path.resolve(cwd, toolInput.dir_path) : cwd;
    const options = { mode: windows ? 'pwsh' : 'bash', cwd: dir };
    if (repoCheck) options.repoCheck = repoCheck;
    if (words) options.words = words;
    return { problems: commandProblems(command, options), shell: true };
  }

  const problems = [];
  const texts = strings(toolInput);
  if (texts.some((text) => WORD_LIST_NAME.test(text))) problems.push(WORD_LIST);

  if (READ_TOOLS.has(name)) {
    if (!problems.length && texts.some((text) => LOCAL_DIR.test(text))) problems.push(WORD_LIST);
    if (ignoresOff(toolInput)) {
      // 搜的起點（沒寫就是專案資料夾）涵蓋 .local/ 時才擋：搜 node_modules 這類別的被忽略資料夾照樣可以。
      const start = typeof toolInput.dir_path === 'string' && toolInput.dir_path ? path.resolve(cwd, toolInput.dir_path) : cwd;
      const rel = path.relative(start, path.join(cwd, '.local'));
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) problems.push(NO_IGNORE);
    }
    return { problems, shell: false };
  }

  const claudeName = EDIT_TOOLS.get(name);
  if (claudeName) {
    const file = String(toolInput.file_path ?? toolInput.path ?? '');
    const full = file ? path.resolve(cwd, file) : '';
    const rel = full ? path.relative(cwd, full) : '';
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && GUARD_FILES.some((rule) => rule.test(rel))) problems.push(GUARD);
    for (const reason of toolProblems({ tool_name: claudeName, tool_input: { ...toolInput, file_path: full || file }, cwd })) {
      if (!problems.includes(reason)) problems.push(reason);
    }
    return { problems, shell: false };
  }

  // MCP 工具：Gemini 叫 mcp_<伺服器>_<工具>（伺服器名稱到第一個底線為止，和 Gemini 自己的拆法一樣），換成 Claude 的 mcp__<伺服器>__<工具>。
  const mcp = /^mcp_([^_]+)_(.+)$/.exec(name);
  if (mcp) {
    const options = words ? { words: () => words(cwd) } : {};
    for (const reason of toolProblems({ tool_name: `mcp__${mcp[1]}__${mcp[2]}`, tool_input: toolInput, cwd }, options)) {
      if (!problems.includes(reason)) problems.push(reason);
    }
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

