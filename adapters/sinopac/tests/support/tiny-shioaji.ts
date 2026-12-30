// 測試用的「shioaji」：聽 SJ_HTTP_ADDR，/api/v1/info 回模式（照 SJ_PRODUCTION）與下單鎖的狀態，其他路徑回空的 JSON；
// 參數 --simulation、--unlocked：不管環境變數，說自己是模擬模式、下單鎖沒開（帳務那支要認得出來就停）。
// 自己結束的，為什麼（和活了幾毫秒）另外寫進「最後一個參數.died」，測試失敗時印得出來。
// 每個請求有沒有帶認證的標頭，一行一筆附加到最後一個參數指的檔（只記路徑與有沒有，不記值）。
import { appendFileSync, fstatSync } from 'node:fs';
import { createServer } from 'node:http';

const file = process.argv.at(-1)!;
function die(why: string): never {
  appendFileSync(`${file}.died`, `${why}（啟動後 ${Math.round(performance.now())} 毫秒）\n`);
  process.stderr.write(`error: ${why}\n`);
  process.exit(1);
}
process.on('uncaughtException', (error) => die(String((error as { code?: unknown }).code ?? error.message)));
// 和真的一樣：SJ_AGENT_HARNESS 只認 off、production、all，其他值一啟動就結束（8-1 實測過 'false'）。
const harness = process.env['SJ_AGENT_HARNESS'];
if (harness !== undefined && !['off', 'production', 'all'].includes(harness)) {
  die('invalid value for SJ_AGENT_HARNESS');
}
const bootstrap = process.env['SJ_AGENT_HARNESS_BOOTSTRAP'];

/** 照官方 AGENT_HARNESS.md 的 one_shot_ipc：標準輸入 5 秒內給「SJAHIPC1＋64 個十六進位字」接著 EOF，不然結束。 */
function readBootstrap(): Promise<void> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { die('agent harness IPC bootstrap timed out'); }, 5_000);
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      if (!/^SJAHIPC1[0-9a-f]{64}$/.test(Buffer.concat(chunks).toString('utf8'))) { die('invalid agent harness IPC bootstrap'); }
      resolve();
    });
  });
}

// 真的 Linux 版要標準輸入是 FIFO，socket（Node 的管道在 Linux 就是）會被拒。
if (bootstrap === 'one_shot_ipc' && process.platform === 'linux' && !fstatSync(0).isFIFO()) { die('Agent Harness IPC bootstrap requires an inherited anonymous stdin pipe'); }
if (bootstrap === 'one_shot_ipc') await readBootstrap();
const enforced = harness === 'all';
const [host, port] = (process.env['SJ_HTTP_ADDR'] ?? '').split(':');
createServer((req, res) => {
  appendFileSync(file, `${JSON.stringify({ path: req.url, auth: req.headers.authorization !== undefined })}\n`);
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/v1/info') {
    res.end(JSON.stringify({ simulation: process.env['SJ_PRODUCTION'] !== 'true' || process.argv.includes('--simulation'), agent_harness: { enabled: enforced && !process.argv.includes('--unlocked'), mode: harness ?? 'off', ...(bootstrap ? { bootstrap } : {}) } }));
    return;
  }
  if (req.url === '/api/v1/auth/usage') { res.end(JSON.stringify({ connections: 1, bytes: 10, limit_bytes: 100, remaining_bytes: 90 })); return; }
  if (req.url === '/api/v1/stream/data') { res.setHeader('Content-Type', 'text/event-stream'); res.write(': hi\n\n'); return; }
  res.end('{}');
}).listen(Number(port), host);
