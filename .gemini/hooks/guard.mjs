// Gemini CLI BeforeTool hook 的進入點（.gemini/settings.json）：規則在 gemini-rules.mjs，由 guard-worker.mjs 在另一個程序跑。
// Gemini 0.74 的規矩：exit 2 而且 stderr 有字才擋下（stderr 當原因交給模型）；exit 0 放行；exit 1、逾時、程式開不起來都只警告、照樣執行。
// 所以：一開始就把 exitCode 設成 2，每一條擋下的路都寫出原因；只有檢查跑完而且沒問題才改回 0。
// - 規則在另一個程序跑，從這個程序一開始算，超過 DEADLINE 就殺掉它、擋下：規則裡會叫 git（同步的，自己的逾時是 10 秒），
//   模型可以用一段走過很多資料夾、或卡住的路徑的指令拖過 Gemini 的逾時（settings.json 的 30 秒），逾時的話 Gemini 照樣執行。
//   用另一個程序而不是執行緒：執行緒卡在同步呼叫時，這個程序要等它回來才結束得了。
// - 沒被接住的例外或 rejection 時 Node 一律 exit 1（不管先前設的 exitCode），所以另外接住、改成 exit 2。
// - stdout 不寫任何字（Gemini 會把它當 JSON 解析）。用 process.exit 之前先同步寫 stderr。
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 環境變數只能把時限調短（測試用），不能調長。
const DEADLINE = Math.min(15_000, Number(process.env.ISTOCK_GUARD_DEADLINE_MS) || 15_000);
let child;
const block = (message) => {
  try { writeSync(2, `${message}\n`); } catch { /* stderr 寫不出去也照樣擋 */ }
  try { child?.kill('SIGKILL'); } catch { /* 已經結束 */ }
  process.exit(2);
};
process.exitCode = 2;
process.on('uncaughtException', (error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
process.on('unhandledRejection', (error) => block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
const timer = setTimeout(() => block(`已擋下：安全檢查超過 ${DEADLINE / 1000} 秒沒跑完，不放行（.gemini/hooks/guard.mjs）。指令走過的資料夾太多時，拆成幾個短的指令`), DEADLINE);

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('error', (error) => block(`已擋下：讀不到 hook 的輸入，安全檢查不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
process.stdin.on('end', () => {
  const worker = fileURLToPath(new URL('./guard-worker.mjs', import.meta.url));
  child = spawn(process.execPath, [worker], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  child.on('error', (error) => block(`已擋下：安全檢查開不起來，不放行（.gemini/hooks/guard.mjs）：${error?.message ?? error}`));
  child.on('close', (code) => {
    clearTimeout(timer);
    let message;
    try { message = JSON.parse(out); } catch { message = undefined; }
    if (code !== 0 || typeof message !== 'string') {
      block(`已擋下：安全檢查本身出錯，不放行（.gemini/hooks/guard.mjs）：${(err.trim().split('\n').at(-1) || `結束碼 ${code}`).slice(0, 300)}`);
    } else if (message) block(message);
    else process.exit(0);
  });
  child.stdin.on('error', () => { /* 子程序先結束時寫不進去：close 事件會處理 */ });
  child.stdin.end(raw);
});
