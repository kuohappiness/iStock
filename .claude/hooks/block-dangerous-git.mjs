// Claude Code PreToolUse hook 的進入點（Bash 與 PowerShell，.claude/settings.json 的 matcher）：規則在 command-rules.mjs，
// 怎麼執行、出錯怎麼辦在 hook-entry.mjs。這個檔一定會跑；連 hook-entry.mjs 都載入不了也 exit 2 擋下。
import('./hook-entry.mjs').then(
  ({ runHook }) => runHook('block-dangerous-git.mjs', () => import('./command-rules.mjs')),
  (error) => { process.stderr.write(`已擋下：安全檢查載入失敗，不放行（.claude/hooks/block-dangerous-git.mjs）：${error?.message ?? error}\n`); process.exitCode = 2; },
);
