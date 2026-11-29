// GitHub 的 MCP 工具與改檔工具的規則（進入點是 guard-tools.mjs，.claude/settings.json 的 matcher）（docs/decisions/D-002.md）：
// - GitHub 的 MCP 工具直接在 GitHub 上建 commit（create_or_update_file、push_files、delete_file 等），不經過 git 的提交前檢查，
//   repo 是公開的，寫上去就公開：一律擋下，檔案只經過 git 提交。
// - Edit、Write、NotebookEdit 改 .git 資料夾裡的檔（例如 .git/config 的 core.hooksPath）會關掉提交前的檢查：擋下。
// matcher 是不錨定的正規式，可能多比對到別的工具；這裡再判斷一次，不相干的直接放行。
// 讀不懂輸入或檢查本身出錯時擋下，不放行（hook-entry.mjs 以 exit code 2 結束，stderr 的訊息會回給 Claude）。只用 Node 內建的模組。
const HOOKS = '：提交前的檢查沒通過就修到通過，跳過或關掉它，等於讓金鑰、個人資訊直接進公開的 repo';
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** 只讀的 GitHub 工具名稱開頭。 */
const READ_ONLY = /^(get|list|search|read|download)_/;
/** 會在 GitHub 上直接寫檔或建 commit 的工具：名稱裡有這些字就擋（新出的工具也涵蓋）。 */
const WRITES_FILES = /(^|_)(files?|gists?|commits?|blobs?|trees?|uploads?|contents?)(_|$)/;

/**
 * 檢查一次工具呼叫，回傳擋下的原因（沒有就是空陣列）。
 * @param {{ tool_name?: string, tool_input?: Record<string, unknown> }} input
 */
export function findProblems(input) {
  const name = String(input?.tool_name ?? '');
  const toolInput = input?.tool_input ?? {};
  const problems = [];
  if (EDIT_TOOLS.has(name)) {
    const path = String(toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path ?? '');
    // Windows 與 macOS 的檔案系統不分大小寫：.GIT/config 就是 .git/config。
    if (/(^|[\\/])\.git([\\/]|$)/i.test(path)) problems.push(`不直接改 .git 資料夾裡的檔：core.hooksPath 等設定只用 git config 改${HOOKS}`);
    return problems;
  }
  const match = /^mcp__(.+)__([^_].*)$/.exec(name);
  if (!match || !/github/i.test(match[1])) return problems;
  const tool = match[2].toLowerCase();
  if (!READ_ONLY.test(tool) && WRITES_FILES.test(tool)) {
    problems.push(`不用 GitHub 工具 ${match[2]} 直接在 GitHub 上寫檔或建 commit：檔案只經過 git 提交，提交前的檢查才擋得到（repo 是公開的，寫上 GitHub 就公開）`);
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
