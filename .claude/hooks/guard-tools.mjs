// Claude Code PreToolUse hook 的進入點（GitHub 的 MCP 工具與改檔工具，.claude/settings.json 的 matcher）：規則在 tool-rules.mjs，
// 怎麼執行、出錯怎麼辦在 hook-entry.mjs。這個檔一定會跑；連 hook-entry.mjs 都載入不了也 exit 2 擋下。
import('./hook-entry.mjs').then(
  ({ runHook }) => runHook('guard-tools.mjs', () => import('./tool-rules.mjs')),
  (error) => { process.stderr.write(`已擋下：安全檢查載入失敗，不放行（.claude/hooks/guard-tools.mjs）：${error?.message ?? error}\n`); process.exitCode = 2; },
);
