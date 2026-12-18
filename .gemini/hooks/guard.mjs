// Gemini CLI BeforeTool hook 的進入點（.gemini/settings.json）：規則在 gemini-rules.mjs。
// Gemini 的規矩：exit 2 擋下、stderr 當原因交給模型；exit 0 放行；其他的 exit code 只警告、照樣執行。
// 所以一開始就把 exitCode 設成 2，規則載入失敗、讀不懂輸入、檢查出錯都擋下，只有檢查跑完而且沒問題才改回 0。
// 訊息寫進 stderr 後用 process.exitCode 結束，不用 process.exit()：管線的輸出可能是非同步的，直接結束可能把訊息截掉。stdout 不寫任何字（Gemini 會把它當 JSON 解析）。
process.exitCode = 2;
const block = (message) => { process.stderr.write(`${message}\n`); process.exitCode = 2; };
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('error', (error) => block(`已擋下：讀不到 hook 的輸入，安全檢查不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
process.stdin.on('end', () => {
  import('./gemini-rules.mjs').then(({ hookMessage }) => {
    const message = hookMessage(raw);
    if (message) block(message);
    else process.exitCode = 0;
  }).catch((error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
});
