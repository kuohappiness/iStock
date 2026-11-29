// GitHub 的 MCP 工具與改檔工具的規則（進入點是 guard-tools.mjs，.claude/settings.json 的 matcher）（docs/decisions/D-002.md）：
// - GitHub 的 MCP 工具直接在 GitHub 上建 commit（create_or_update_file、push_files、delete_file 等），不經過 git 的提交前檢查，
//   repo 是公開的，寫上去就公開：一律擋下，檔案只經過 git 提交。
// - 其他會寫的 GitHub MCP 工具送出的文字（PR、issue、留言的標題與內文、分支名稱）不經過 git hook、一送出就公開：
//   一樣過 tools/leak-scan.mjs 的偵測器。缺私人字詞清單時照 leak-scan.mjs 的 MISSING_WORDS_BLOCK 決定擋不擋。
// - Edit、Write、NotebookEdit 改 .git 資料夾裡的檔（例如 .git/config 的 core.hooksPath）會關掉提交前的檢查：擋下。
// - 私人字詞清單（.local/private-words.txt）只由使用者建、使用者改：AI 用改檔工具寫它一律擋下，免得拿空清單代替。
// matcher 是不錨定的正規式，可能多比對到別的工具；這裡再判斷一次，不相干的直接放行。
// 讀不懂輸入或檢查本身出錯時擋下，不放行（hook-entry.mjs 以 exit code 2 結束，stderr 的訊息會回給 Claude）。只用 Node 內建的模組。
import { MISSING_WORDS_BLOCK, describe, loadWords, scanText, wordsProblem } from '../../tools/leak-scan.mjs';

const HOOKS = '：提交前的檢查沒通過就修到通過，跳過或關掉它，等於讓金鑰、個人資訊直接進公開的 repo';
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** 只讀的 GitHub 工具：名稱開頭（get_me、list_commits）或結尾（issue_read、actions_list）是讀取的動詞。 */
const READ_ONLY = /^(get|list|search|read|download)_|_(get|list|search|read)$/;
/** 會在 GitHub 上直接寫檔或建 commit 的工具：名稱裡有這些字就擋（新出的工具也涵蓋）。 */
const WRITES_FILES = /(^|_)(files?|gists?|commits?|blobs?|trees?|uploads?|contents?)(_|$)/;
const WORD_LIST = /(^|[\\/])\.local[\\/]+private-words\.(?:txt|env)$/i;

/** 工具輸入裡所有的字串，連同欄位名稱（body、comments[0].body）。欄位名稱本身也會送上 GitHub，一起掃。 */
function strings(value, field = '', out = []) {
  if (typeof value === 'string') out.push([field || '輸入', value]);
  else if (Array.isArray(value)) value.forEach((item, index) => strings(item, `${field}[${index}]`, out));
  else if (value && typeof value === 'object') {
    Object.keys(value).forEach((key, index) => out.push([`${field || '輸入'} 的第 ${index + 1} 個欄位名稱`, key]));
    for (const [key, item] of Object.entries(value)) strings(item, field ? `${field}.${key}` : key, out);
  }
  return out;
}

/**
 * 檢查一次工具呼叫，回傳擋下的原因（沒有就是空陣列）。
 * @param {{ tool_name?: string, tool_input?: Record<string, unknown>, cwd?: string }} input
 * @param {{ words?: () => object }} options words 回傳 leak-scan.mjs 的 loadWords 結果；要用到時才找清單
 */
export function findProblems(input, { words = () => loadWords({ root: process.env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd() }) } = {}) {
  const name = String(input?.tool_name ?? '');
  const toolInput = input?.tool_input ?? {};
  const problems = [];
  if (EDIT_TOOLS.has(name)) {
    const path = String(toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path ?? '');
    // Windows 與 macOS 的檔案系統不分大小寫：.GIT/config 就是 .git/config。
    if (/(^|[\\/])\.git([\\/]|$)/i.test(path)) problems.push(`不直接改 .git 資料夾裡的檔：core.hooksPath 等設定只用 git config 改${HOOKS}`);
    if (WORD_LIST.test(path)) problems.push('私人字詞清單只由使用者自己建、自己改，AI 不寫，也不拿空清單代替（D-002 第 6 點）');
    return problems;
  }
  const match = /^mcp__(.+)__([^_].*)$/.exec(name);
  if (!match || !/github/i.test(match[1])) return problems;
  const tool = match[2].toLowerCase();
  if (READ_ONLY.test(tool)) return problems;
  if (WRITES_FILES.test(tool)) {
    problems.push(`不用 GitHub 工具 ${match[2]} 直接在 GitHub 上寫檔或建 commit：檔案只經過 git 提交，提交前的檢查才擋得到（repo 是公開的，寫上 GitHub 就公開）`);
    return problems;
  }
  const loaded = words();
  if (!loaded.matcher && (loaded.error || MISSING_WORDS_BLOCK)) return [wordsProblem(loaded)];
  for (const [field, text] of strings(toolInput)) {
    for (const finding of scanText(text, { kind: 'message', words: loaded.matcher })) {
      problems.push(`寫上 GitHub 的文字會公開，${describe(`${match[2]} 的 ${field}`, { ...finding, softOk: false })}`);
    }
  }
  return problems;
}

/**
 * hook 收到的輸入（JSON 文字）要回的訊息：放行回傳空字串，擋下回傳給 Claude 的說明。進入點是 guard-tools.mjs。
 * @param {string} raw
 */
export function hookMessage(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return '已擋下：讀不懂 hook 收到的輸入，安全檢查不放行（.claude/hooks/guard-tools.mjs）。'; }
  if (typeof input?.tool_name !== 'string') return '已擋下：hook 收到的輸入沒有工具名稱，安全檢查不放行（.claude/hooks/guard-tools.mjs）。';
  const problems = findProblems(input);
  if (!problems.length) return '';
  return `${problems.map((reason) => `已擋下：${reason}（AGENTS.md「底線」）。`).join('\n')}\n真的需要的話，請使用者自己做。`;
}
