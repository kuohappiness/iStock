// Gemini CLI BeforeTool hook 的進入點（.gemini/settings.json）：規則在 gemini-rules.mjs。
// Gemini 0.74 的規矩：exit 2 而且 stderr 有字才擋下（stderr 當原因交給模型）；exit 0 放行；exit 1、逾時、程式開不起來都只警告、照樣執行。
// 所以：一開始就把 exitCode 設成 2，每一條擋下的路都寫出原因；只有檢查跑完而且沒問題才改回 0。
// - 規則在另一個執行緒跑，超過 DEADLINE 還沒跑完就擋下：規則裡會叫 git（同步的），模型可以用一段走過很多資料夾的指令拖過 Gemini 的逾時（30 秒），
//   逾時的話 Gemini 照樣執行。DEADLINE 要比 settings.json 的 timeout 短。
// - 沒被接住的例外或 rejection 時 Node 一律 exit 1（不管先前設的 exitCode），所以另外接住、改成 exit 2。
// - stdout 不寫任何字（Gemini 會把它當 JSON 解析）。用 process.exit 之前先同步寫 stderr。
import { writeSync } from 'node:fs';

// 環境變數只能把時限調短（測試用），不能調長。
const DEADLINE = Math.min(20_000, Number(process.env.ISTOCK_GUARD_DEADLINE_MS) || 20_000);
const block = (message) => {
  try { writeSync(2, `${message}\n`); } catch { /* stderr 寫不出去也照樣擋 */ }
  process.exit(2);
};
process.exitCode = 2;
process.on('uncaughtException', (error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
process.on('unhandledRejection', (error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('error', (error) => block(`已擋下：讀不到 hook 的輸入，安全檢查不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
process.stdin.on('end', async () => {
  const { Worker } = await import('node:worker_threads');
  const worker = new Worker(new URL('./guard-worker.mjs', import.meta.url), { workerData: raw });
  const timer = setTimeout(() => block(`已擋下：安全檢查超過 ${DEADLINE / 1000} 秒沒跑完，不放行（.gemini/hooks/guard.mjs）。指令走過的資料夾太多時，拆成幾個短的指令`), DEADLINE);
  worker.on('message', (message) => {
    clearTimeout(timer);
    if (typeof message !== 'string') block('已擋下：安全檢查回傳的結果看不懂，不放行（.gemini/hooks/guard.mjs）。');
    else if (message) block(message);
    else process.exit(0);
  });
  worker.on('error', (error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
  worker.on('exit', () => block('已擋下：安全檢查沒有回傳結果就結束，不放行（.gemini/hooks/guard.mjs）。'));
});
