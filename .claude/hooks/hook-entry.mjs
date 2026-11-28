// Claude Code hook 的共用進入點：讀 stdin、載入規則模組、決定 exit code（D-002）。
// 規則模組本身不判斷「自己是不是被直接執行」：那種判斷遇到符號連結、大小寫不同或特殊字元的路徑會失敗，
// 失敗時 hook 什麼都不做就結束在 0，指令照樣放行。進入點一定會跑：規則載入失敗、讀不懂輸入、檢查出錯都 exit 2 擋下。
// 訊息寫進 stderr 後用 process.exitCode 結束，不用 process.exit()：管線的輸出在某些系統是非同步的，直接結束可能把訊息截掉。

/**
 * @param {string} name 進入點的檔名，寫進出錯的訊息
 * @param {() => Promise<{ hookMessage: (raw: string) => string }>} load 載入規則模組
 */
export function runHook(name, load) {
  const block = (message) => { process.stderr.write(`${message}\n`); process.exitCode = 2; };
  const failed = (error) => block(`已擋下：安全檢查本身出錯，不放行（.claude/hooks/${name}）：${error?.message ?? error}`);
  let raw = '';
  process.exitCode = 2;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('error', failed);
  process.stdin.on('end', async () => {
    try {
      const { hookMessage } = await load();
      const message = hookMessage(raw);
      if (message) block(message);
      else process.exitCode = 0;
    } catch (error) {
      failed(error);
    }
  });
}
