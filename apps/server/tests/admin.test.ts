// 第 4 段 4b 第 2 點：管理通道與 istock-admin。互相確認、名稱被佔住、只有自己讀寫得到的 socket 與通行碼的檔、
// 有真的來源開著時模擬行情的控制被拒。istock-admin 用真的程序跑（金鑰從標準輸入給）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectAdmin, NotServerError } from '../src/admin/client.ts';
import { adminDir, adminKeyFile } from '../src/admin/channel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { tempDir } from './harness.ts';
import { startServer } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';

const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));
const platform = currentPlatform();
const SECRET = 'fake-secret-value-for-squatter-test-7Hq2';

const passcodeOf = (s: TestServer) => Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex');

/** 跑 istock-admin（真的程序）；input 從標準輸入給。 */
function cli(args: string[], input = ''): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** 先佔住管理通道名稱的假伺服器：記下收到的每一個位元組，對 hello 回一個假的 challenge。 */
async function squat(endpoint: string): Promise<{ server: Server; received: () => Buffer }> {
  const chunks: Buffer[] = [];
  const server = createServer((socket: Socket) => {
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunk.toString().includes('"hello"')) socket.write(`${JSON.stringify({ t: 'challenge', nonce: 'a'.repeat(64), proof: 'b'.repeat(64) })}\n`);
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  return { server, received: () => Buffer.concat(chunks) };
}

test('4-6 互相確認：沒通過的連線什麼指令都不能下（直接下指令、錯的回應、亂碼都斷線）', async (t) => {
  const s = await startServer(t);
  const raw = (lines: string[]) => new Promise<string>((resolve) => {
    const socket = connect(s.admin.endpoint);
    let got = '';
    socket.on('data', (d: Buffer) => { got += d.toString(); });
    socket.on('close', () => resolve(got));
    socket.on('error', () => undefined);
    socket.once('connect', () => { for (const line of lines) socket.write(`${line}\n`); });
  });
  const before = s.devices.secrets();
  assert.equal(await raw([JSON.stringify({ id: 1, cmd: 'pair', args: {} })]), '', '沒有 hello 直接下指令');
  const afterHello = await raw([JSON.stringify({ t: 'hello', v: 1, nonce: 'c'.repeat(64) }), JSON.stringify({ t: 'auth', proof: 'd'.repeat(64) }), JSON.stringify({ id: 1, cmd: 'pair' })]);
  assert.match(afterHello, /"t":"challenge"/);
  assert.doesNotMatch(afterHello, /"ready"|"result"|"code"/, '錯的回應之後沒有 ready、沒有結果');
  assert.equal(await raw(['not json']), '');
  assert.deepEqual(s.devices.secrets(), before, '沒有產生配對碼');
  // 錯的通行碼（像舊的檔）：伺服器的 challenge 對不上，用戶端停下。
  await assert.rejects(connectAdmin(s.admin.endpoint, Buffer.alloc(32, 7)), NotServerError);
  // 對的通行碼：可以下指令；不認得的指令被拒。
  const admin = await connectAdmin(s.admin.endpoint, passcodeOf(s));
  t.after(() => admin.close());
  const pair = await admin.call('pair') as { code: string };
  assert.match(pair.code, /^[A-Z2-9]{8}$/);
  await assert.rejects(admin.call('no-such-command'), /不認得/);
  await assert.rejects(admin.call('__proto__'), /不認得/);
});

test('4-6 Linux：管理通道的 socket 是 0600、資料夾 0700、通行碼的檔 0600；Windows：資料夾與通行碼的檔只有自己、SYSTEM、Administrators', async (t) => {
  const s = await startServer(t);
  if (platform.name === 'linux') {
    assert.equal(statSync(s.admin.endpoint).mode & 0o777, 0o600);
    assert.equal(statSync(adminDir(s.dir)).mode & 0o777, 0o700);
    assert.equal(statSync(s.admin.keyFile).mode & 0o777, 0o600);
  }
  for (const [path, kind] of [[adminDir(s.dir), 'dir'], [s.admin.keyFile, 'file'], [s.admin.endpoint, 'socket']] as const) {
    assert.equal(platform.checkPrivate(path, kind).ok, true, `${kind}：${platform.checkPrivate(path, kind).detail}`);
  }
  // 關掉之後通行碼的檔不留下。
  await s.stop('test');
  assert.throws(() => statSync(s.admin.keyFile), /ENOENT/);
});

test('4-6 先佔住管理通道名稱的假伺服器：istock-admin 確認失敗、停下，假伺服器收到的位元組裡沒有通行碼與金鑰；真的伺服器拒絕啟動', async (t) => {
  const dir = join(tempDir(t), 'server');
  mkdirSync(dir, { recursive: true });
  platform.preparePrivateDir(adminDir(dir));
  // 上一次留下的通行碼的檔（假伺服器不知道內容）。
  const passcode = Buffer.alloc(32, 9);
  writeFileSync(adminKeyFile(dir), passcode.toString('hex'), { mode: 0o600 });
  const fake = await squat(platform.adminEndpoint(dir));
  t.after(() => new Promise<void>((resolve) => fake.server.close(() => resolve())));

  const result = await cli(['set-secret', 'source.key', '--data-dir', dir], `${SECRET}\n`);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /不是這個伺服器/);
  for (const command of ['pair', 'status', 'set-host']) {
    const r = await cli([command, '--data-dir', dir], 'example-host.example.ts.net\n'); // leak-ok: 自編的測試主機名稱
    assert.equal(r.code, 1, command);
  }
  const bytes = fake.received();
  assert.ok(bytes.length > 0, '假伺服器收到了 hello');
  for (const needle of [SECRET, passcode.toString('hex'), passcode.toString('base64'), 'example-host']) {
    assert.equal(bytes.indexOf(Buffer.from(needle)), -1, `假伺服器收到了 ${needle.slice(0, 6)}…`);
  }
  assert.equal(bytes.indexOf(passcode), -1);
  for (const line of bytes.toString().trim().split('\n')) assert.equal((JSON.parse(line) as { t: string }).t, 'hello', '只送了 hello');

  // 名稱被佔住：真的伺服器拒絕啟動。
  await assert.rejects(startServer(t, { dir }), /沒有啟動（代碼 1）/);
});

for (const step of ['restrictFile', 'secureEndpoint'] as const) {
  test(`管理通道開到一半失敗（${step} 丟錯）：伺服器不啟動、通行碼的檔刪掉、名稱沒有人在聽`, async (t) => {
    const dir = tempDir(t);
    await assert.rejects(startServer(t, { dir, platform: { [step]: () => { throw new Error(`${step} broke`); } } }), /沒有啟動（代碼 1）/);
    assert.equal(existsSync(adminKeyFile(dir)), false, '通行碼的檔留著');
    // 名稱沒被佔住：同一個資料夾的伺服器照常啟動。
    const s = await startServer(t, { dir });
    assert.ok(existsSync(s.admin.keyFile));
  });
}

test('4-6 istock-admin：金鑰從標準輸入給（不接受命令列）；印出來的沒有金鑰與網址；伺服器沒在跑時說清楚', async (t) => {
  const s = await startServer(t);
  const status = await cli(['status', '--data-dir', s.dir]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /私人網路的網址：還沒設定/);
  const host = await cli(['set-host', '--data-dir', s.dir], 'example-host.example.ts.net\n'); // leak-ok: 自編的測試主機名稱
  assert.equal(host.code, 0, host.stderr);
  assert.ok(!(host.stdout + host.stderr).includes('example-host'));
  assert.equal((await cli(['set-host', 'example-host.example.ts.net', '--data-dir', s.dir])).code, 2, '值不准放在命令列'); // leak-ok: 自編的測試主機名稱
  assert.equal((await cli(['set-secret', 'source.key', SECRET, '--data-dir', s.dir])).code, 2, '值不准放在命令列');
  const secret = await cli(['set-secret', 'source.key', '--data-dir', s.dir], `${SECRET}\n`);
  assert.equal(secret.code, 0, secret.stderr);
  assert.deepEqual(s.vault.names(), ['source.key']);
  assert.equal(s.vault.get('source.key'), SECRET);
  const names = await cli(['secrets', '--data-dir', s.dir]);
  assert.equal(names.stdout.trim(), 'source.key');
  for (const r of [status, host, secret, names]) assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  const pair = await cli(['pair', '--data-dir', s.dir]);
  assert.match(pair.stdout, /配對碼：[A-Z2-9]{8}/);
  const doctor = await cli(['doctor', '--data-dir', s.dir]);
  assert.match(doctor.stdout, /通過｜對裝置的連線只聽 127\.0\.0\.1/);
  assert.ok(!doctor.stdout.includes(s.dir), '不印路徑');
  await s.stop('test');
  const stopped = await cli(['status', '--data-dir', s.dir]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /伺服器沒在跑/);
});

test('4-6 有一個假的真來源開著時，模擬行情的控制指令被拒；只開模擬行情時可以用', async (t) => {
  const real = await startServer(t, { realSource: true });
  assert.equal(real.realSource, true);
  const admin = await connectAdmin(real.admin.endpoint, passcodeOf(real));
  t.after(() => admin.close());
  for (const cmd of ['sim.hold', 'sim.drop', 'sim.sessions']) await assert.rejects(admin.call(cmd, { on: true }), /真的來源/, cmd);
  const sim = await startServer(t);
  const simAdmin = await connectAdmin(sim.admin.endpoint, passcodeOf(sim));
  t.after(() => simAdmin.close());
  assert.deepEqual(await simAdmin.call('sim.hold', { on: true }), { sessions: 0 });
  // 只放在記憶體的保管處：有真的來源時不准。
  await assert.rejects(startServer(t, { realSource: true, platform: { createVault: platform.createVault }, server: { vault: 'memory' } }), /沒有啟動/);
});

test('4-6 Linux 的舊 socket：有人在聽就是被佔住；被強制結束留下的（沒有人在聽）清掉', async (t) => {
  if (platform.name !== 'linux') { t.skip('只有 Linux 的 socket 是檔'); return; }
  const s = await startServer(t);
  // 同一個資料夾開第二個：鎖檔先擋下（3a）；這裡直接看管理通道：舊的 socket 有人在聽就是 busy。
  assert.equal(await platform.clearStaleEndpoint(s.admin.endpoint), 'busy');
  await s.stop('test');
  // 伺服器被強制結束留下的 socket 檔：沒有人在聽，清掉。
  const stale = join(tempDir(t), 'stale.sock');
  spawnSync(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", stale]);
  assert.ok(statSync(stale).isSocket(), '強制結束留下了 socket 檔');
  assert.equal(await platform.clearStaleEndpoint(stale), 'clear');
});

test('休市日：mark-closed 標記、unmark-closed 取消（資料庫裡的也刪掉）；別的市場、格式不對的日期拒絕（R1-S8）', async (t) => {
  const calendar = createCalendar(holidayTables({ simHolidays: [] }));
  const s = await startServer(t, { server: { calendar } });
  const admin = await connectAdmin(s.admin.endpoint, passcodeOf(s));
  t.after(() => admin.close());
  const day = '2026-12-02';
  assert.equal(calendar.isTradingDay('SIM', day), true);
  await admin.call('mark-closed', { day });
  assert.equal(calendar.isTradingDay('SIM', day), false);
  assert.deepEqual((await s.storage.closedDays()).map((d) => d.tradingDay), [day]);
  assert.deepEqual(await admin.call('unmark-closed', { day }), { unmarked: true });
  assert.equal(calendar.isTradingDay('SIM', day), true);
  assert.deepEqual(await s.storage.closedDays(), []);
  assert.deepEqual(await admin.call('unmark-closed', { day }), { unmarked: false });
  await assert.rejects(admin.call('mark-closed', { day, venue: '../../x' }), /市場只能是這台伺服器的市場/);
  await assert.rejects(admin.call('mark-closed', { day: '2026/12/02' }), /YYYY-MM-DD/);
  assert.deepEqual(await s.storage.closedDays(), []);
});
