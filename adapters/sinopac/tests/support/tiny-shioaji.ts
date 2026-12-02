// 測試用的「shioaji」：聽 SJ_HTTP_ADDR，/api/v1/info 回模擬模式，其他路徑回空的 JSON；
// 每個請求有沒有帶認證的標頭，一行一筆附加到最後一個參數指的檔（只記路徑與有沒有，不記值）。
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const file = process.argv.at(-1)!;
// 和真的一樣：SJ_AGENT_HARNESS 只認 off、production、all，其他值一啟動就結束（8-1 實測過 'false'）。
const harness = process.env['SJ_AGENT_HARNESS'];
if (harness !== undefined && !['off', 'production', 'all'].includes(harness)) {
  process.stderr.write('error: invalid value for SJ_AGENT_HARNESS\n');
  process.exit(1);
}
const [host, port] = (process.env['SJ_HTTP_ADDR'] ?? '').split(':');
createServer((req, res) => {
  appendFileSync(file, `${JSON.stringify({ path: req.url, auth: req.headers.authorization !== undefined })}\n`);
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/v1/info') { res.end(JSON.stringify({ simulation: true })); return; }
  if (req.url === '/api/v1/auth/usage') { res.end(JSON.stringify({ connections: 1, bytes: 10, limit_bytes: 100, remaining_bytes: 90 })); return; }
  if (req.url === '/api/v1/stream/data') { res.setHeader('Content-Type', 'text/event-stream'); res.write(': hi\n\n'); return; }
  res.end('{}');
}).listen(Number(port), host);
