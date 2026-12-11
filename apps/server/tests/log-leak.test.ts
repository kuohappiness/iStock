// 第 4 段 4-7：故意走錯誤的路徑，帶著保管處裡的金鑰、Tailscale 的身分標頭、網址裡的 token，再產生配對碼、完成配對；
// 之後伺服器的 log 檔、標準輸出與標準錯誤裡都找不到那些金鑰、信箱、`token=`、配對碼、裝置的鑰匙與管理通道的通行碼。
// 伺服器與 istock-admin 都是真的程序（只開模擬行情、只放在記憶體的保管處）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir, within } from './harness.ts';
import { request, wsConnect } from './server-harness.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));
const SECRET = 'vault-secret-Zq81mNw4Kd02Lx7Pc3'; // leak-ok: 測試用的假值，確認 log 與輸出都找不到
const TOKEN = 'qtok8H2kLmN4pQ7rS1vX'; // leak-ok: 測試用的假值，確認 log 與輸出都找不到
const EMAIL = 'someone@example.com';

function cli(args: string[], input = ''): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    // 最多等 30 秒：伺服器不回指令時 istock-admin 會一直等，寫出跑的是哪個指令，不是等到整個測試逾時。
    const timer = setTimeout(() => { child.kill(); reject(new Error(`istock-admin ${args[0] ?? ''}：30 秒內沒有結束（標準錯誤：${stderr.slice(-200)}）`)); }, 30_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

test('4-7 log、標準輸出與標準錯誤裡找不到金鑰、信箱、token=、配對碼、裝置的鑰匙與通行碼', { timeout: 60_000 }, async (t) => {
  const base = tempDir(t);
  const dir = join(base, 'server');
  const server = spawn(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--vault', 'memory', '--clock', 'fast', '--speed', '60', '--run-for', '8', '--tailscale', join(base, 'no-such-tailscale')], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  server.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  server.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const exited = new Promise<number | null>((resolve) => server.on('close', resolve));
  t.after(() => { if (server.exitCode === null) server.kill(); });
  const start = Date.now();
  while (!stdout.includes('"server.ready"') && Date.now() - start < 20_000) await new Promise((r) => setTimeout(r, 20));
  const ready = stdout.split('\n').find((line) => line.includes('"server.ready"'));
  assert.ok(ready, `伺服器沒有啟動：${stderr}`);
  const port = (JSON.parse(ready) as { port: number }).port;
  const passcode = readFileSync(join(dir, 'admin', 'admin.key'), 'utf8').trim();

  assert.equal((await cli(['set-secret', 'source.key', '--data-dir', dir], `${SECRET}\n`)).code, 0);
  // 錯誤的路徑：帶著身分標頭、網址裡的 token、Cookie 裡的金鑰；錯的配對碼；壞掉的 WebSocket。
  const noisy = { 'Tailscale-User-Login': EMAIL, 'Tailscale-User-Name': 'Some One', 'Tailscale-User-Profile-Pic': 'https://example.com/p.png' };
  for (const path of [`/api/bars?token=${TOKEN}`, `/no-such?token=${TOKEN}&x=${SECRET}`, `/api/snapshot/${SECRET}`, `/${EMAIL}`]) {
    await request(port, { path, headers: { ...noisy, Cookie: `__Host-istock=${SECRET}` } });
    await request(port, { path, headers: { ...noisy, Host: `evil.example?token=${TOKEN}` } });
  }
  await request(port, { method: 'POST', path: `/api/pair?token=${TOKEN}`, headers: noisy, body: JSON.stringify({ code: SECRET, email: EMAIL }) });
  await request(port, { method: 'POST', path: '/api/pair', headers: noisy, body: `{"broken": "${SECRET}` });
  (await wsConnect(port, { path: `/ws?token=${TOKEN}`, headers: { ...noisy, Origin: `https://${EMAIL}` } })).socket.destroy();
  // 產生配對碼、完成配對、用鑰匙走錯的路與壞掉的 WebSocket 訊息。
  const pair = await cli(['pair', '--data-dir', dir]);
  const code = /配對碼：([A-Z2-9]{8})/.exec(pair.stdout)?.[1];
  assert.ok(code, pair.stderr);
  const paired = await request(port, { method: 'POST', path: '/api/pair', headers: { ...noisy, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(paired.status, 200);
  const cookie = String(paired.headers['set-cookie']?.[0]).split(';')[0]!;
  const key = cookie.split('=')[1]!;
  await request(port, { path: `/api/bars?instrument=bad&token=${TOKEN}`, headers: { ...noisy, Cookie: cookie } });
  await request(port, { method: 'POST', path: '/api/push/subscribe', headers: { ...noisy, Cookie: cookie }, body: JSON.stringify({ endpoint: `https://evil.example/${TOKEN}`, keys: { p256dh: SECRET, auth: SECRET } }) });
  const ws = await wsConnect(port, { headers: { ...noisy, Cookie: cookie } });
  ws.send({ type: 'subscribe', purpose: SECRET, instruments: [EMAIL] });
  ws.send({ type: 'watchlist.command', opId: SECRET, command: { op: 'createGroup', groupId: 'g', name: SECRET } });
  ws.sendFrame(1, Buffer.from(`not json ${SECRET}`));
  await ws.waitClosed('看不懂的 JSON 讓連線斷掉');
  assert.equal((await cli(['status', '--data-dir', dir])).code, 0);

  assert.equal(await within(exited, '伺服器跑完 --run-for 的 8 秒自己結束', 30_000), 0, stderr);
  const logs = readdirSync(join(dir, 'logs')).map((f) => readFileSync(join(dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(logs.includes('"server.stopped"'), '正常關機、log 寫完');
  assert.ok(logs.includes('"devices.paired"') && logs.includes('"admin.command"'), 'log 有記事件');
  assert.ok(!existsSync(join(dir, 'admin', 'admin.key')), '關機時刪掉通行碼的檔');
  const outputs = { log: logs, stdout, stderr };
  for (const [where, text] of Object.entries(outputs)) {
    for (const [what, needle] of Object.entries({ 金鑰: SECRET, 信箱: EMAIL, 'token=': 'token=', token: TOKEN, 配對碼: code, 鑰匙: key, 通行碼: passcode, 名字: 'Some One' })) {
      assert.ok(!text.includes(needle), `${where} 有${what}`);
    }
  }
});

test('骨架回顧 S5：--serve-status-dir 從命令列一路接到伺服器（doctor 寫「另外的資料夾」）', { timeout: 60_000 }, async (t) => {
  const base = tempDir(t);
  const dir = join(base, 'server');
  const status = join(base, 'status');
  mkdirSync(status);
  const server = spawn(process.execPath, [MAIN, '--data-dir', dir, '--port', '0', '--vault', 'memory', '--clock', 'fast', '--run-for', '40', '--tailscale', join(base, 'no-such-tailscale'), '--serve-status-dir', status], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  server.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  server.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  const exited = new Promise<number | null>((resolve) => server.on('close', resolve));
  t.after(() => { if (server.exitCode === null) server.kill(); });
  const start = Date.now();
  while (!stdout.includes('"server.ready"') && Date.now() - start < 20_000) await new Promise((r) => setTimeout(r, 20));
  try {
    assert.ok(stdout.includes('"server.ready"'), `伺服器沒有啟動：${stderr}`);
    const doctor = await cli(['doctor', '--data-dir', dir]);
    assert.match(doctor.stdout, /Tailscale 排程的結果不寫在伺服器的資料夾｜寫在另外的資料夾/);
    assert.ok(!doctor.stdout.includes(status), '不印路徑');
  } finally {
    // 失敗時也先關掉伺服器再刪暫存資料夾（tempDir 的收尾先登記、先跑；Windows 上開著的檔刪不掉）。
    server.kill();
    await within(exited, '伺服器結束', 30_000);
  }
});
