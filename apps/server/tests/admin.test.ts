// 第 4 段 4b 第 2 點：管理通道與 istock-admin。互相確認、名稱被佔住、只有自己讀寫得到的 socket 與通行碼的檔、
// 有真的來源開著時模擬行情的控制被拒。istock-admin 用真的程序跑（金鑰從標準輸入給）。
import { test } from 'node:test';
import { createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectAdmin, NotServerError, ResponseTooLongError } from '../src/admin/client.ts';
import { HANDSHAKE_MS, MAX_LINE, proof } from '../src/admin/protocol.ts';
import { SCAN_VERSION } from '../src/admin/secret-scan.ts';
import { adminDir, adminKeyFile, createAdminChannel } from '../src/admin/channel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { createCalendar, holidayTables } from '../src/core/calendar.ts';
import { tempDir } from './harness.ts';
import type { Logger } from '../src/core/log.ts';
import { connectTestAdmin, startServer, waitUntil, within } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';

const CLI = fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url));
const platform = currentPlatform();
const SECRET = 'fake-secret-value-for-squatter-test-7Hq2';

const passcodeOf = (s: TestServer) => Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex');

/** 跑 istock-admin（真的程序）；input 從標準輸入給。 */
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
  // 不對的連線馬上斷，不是等到互相確認的時限（HANDSHAKE_MS）才斷：給一半的時間。
  const raw = (lines: string[]) => within(new Promise<string>((resolve) => {
    const socket = connect(s.admin.endpoint);
    let got = '';
    socket.on('data', (d: Buffer) => { got += d.toString(); });
    socket.on('close', () => resolve(got));
    socket.on('error', () => undefined);
    socket.once('connect', () => { for (const line of lines) socket.write(`${line}\n`); });
  }), `送 ${lines.length} 行之後伺服器馬上斷線`, HANDSHAKE_MS / 2);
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
  const admin = await connectTestAdmin(s);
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
  // push.vapid-key 是伺服器第一次啟動時自己產生的推播金鑰（5c 第 4 點）。
  assert.deepEqual(s.vault.names(), ['push.vapid-key', 'source.key']);
  assert.equal(s.vault.get('source.key'), SECRET);
  const names = await cli(['secrets', '--data-dir', s.dir]);
  assert.equal(names.stdout.trim(), 'push.vapid-key\nsource.key');
  for (const r of [status, host, secret, names]) assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  const pair = await cli(['pair', '--data-dir', s.dir]);
  assert.match(pair.stdout, /配對碼：[A-Z2-9]{8}/);
  // --json（控制面板的「裝置」頁）：pair、devices、revoke 印一行原始結果。
  const pairJson = JSON.parse((await cli(['pair', '--json', '--data-dir', s.dir])).stdout) as { code: string; expiresAt: number };
  assert.match(pairJson.code, /^[A-Z2-9]{8}$/);
  assert.ok(Number.isSafeInteger(pairJson.expiresAt) && pairJson.expiresAt > 1e15, '時間是微秒（面板的工具換成毫秒；真的時鐘下的換算見 panel-devices.test.ts）');
  assert.ok(Array.isArray(JSON.parse((await cli(['devices', '--json', '--data-dir', s.dir])).stdout)));
  const revokeMissing = await cli(['revoke', 'a'.repeat(18), '--json', '--data-dir', s.dir]);
  assert.equal(revokeMissing.code, 1);
  assert.match(revokeMissing.stderr, /沒有這台裝置/);
  const doctor = await cli(['doctor', '--data-dir', s.dir]);
  assert.match(doctor.stdout, /通過｜對裝置的連線只聽 127\.0\.0\.1/);
  assert.ok(!doctor.stdout.includes(s.dir), '不印路徑');
  // 7-1、7-2：區網的位址連不上（伺服器只聽 127.0.0.1）；log 是乾淨的。
  assert.match(doctor.stdout, /通過｜從這台電腦的區網與私人網路位址連不上伺服器/);
  assert.match(doctor.stdout, /通過｜log 裡沒有信箱、金鑰的樣式、配對碼、保管處的值/);
  assert.match(doctor.stdout, /通過｜休市日的表有今年（12 月起也要有明年）/);
  // log 裡混進配對碼、保管處的值、信箱：doctor 只印找到幾處，不印內容。
  const code = /配對碼：([A-Z2-9]{8})/.exec(pair.stdout)![1]!;
  const fake = [['someone', 'made-up-mail.net'].join('@'), SECRET, code].map((x) => JSON.stringify({ e: 'test', x })).join('\n'); // 信箱在執行時組（偵測器擋整段的信箱）
  writeFileSync(join(s.dir, 'logs', 'istock-2000-01-01.log'), `${fake}\n`);
  const dirty = await cli(['doctor', '--data-dir', s.dir]);
  assert.equal(dirty.code, 1);
  assert.match(dirty.stdout, /沒通過｜log 裡沒有[^\n]*找到 [3-9] 處/);
  for (const x of ['someone@', SECRET, code]) assert.ok(!dirty.stdout.includes(x));
  await s.stop('test');
  const stopped = await cli(['status', '--data-dir', s.dir]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /伺服器沒在跑/);
});

test('4-6 有一個假的真來源開著時，模擬行情的控制指令被拒；只開模擬行情時可以用', async (t) => {
  const real = await startServer(t, { realSource: true });
  assert.equal(real.realSource, true);
  const admin = await connectTestAdmin(real);
  t.after(() => admin.close());
  for (const cmd of ['sim.hold', 'sim.drop', 'sim.sessions']) await assert.rejects(admin.call(cmd, { on: true }), /真的來源/, cmd);
  const sim = await startServer(t);
  const simAdmin = await connectTestAdmin(sim);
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
  const admin = await connectTestAdmin(s);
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
  // 兩天都標記、取消其中一天：另一天的標記留著（記憶體與資料庫都是：R2-N2）。
  const next = '2026-12-03';
  await admin.call('mark-closed', { day });
  await admin.call('mark-closed', { day: next });
  assert.deepEqual(await admin.call('unmark-closed', { day }), { unmarked: true });
  assert.equal(calendar.isTradingDay('SIM', day), true);
  assert.equal(calendar.isTradingDay('SIM', next), false, '另一天還是休市');
  assert.deepEqual((await s.storage.closedDays()).map((d) => d.tradingDay), [next]);
  assert.deepEqual(await admin.call('unmark-closed', { day: next }), { unmarked: true });
  await assert.rejects(admin.call('mark-closed', { day, venue: '../../x' }), /市場只能是這台伺服器的市場/);
  await assert.rejects(admin.call('mark-closed', { day: '2026/12/02' }), /YYYY-MM-DD/);
  assert.deepEqual(await s.storage.closedDays(), []);
});

/** 原始的管理通道連線：送出去的每一行由測試決定，收到的每一行記下來。 */
function rawAdmin(endpoint: string) {
  const socket = connect(endpoint);
  const lines: Record<string, unknown>[] = [];
  let buffer = '';
  let closed = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(at + 1)) lines.push(JSON.parse(buffer.slice(0, at)) as Record<string, unknown>);
  });
  const done = new Promise<void>((resolve) => socket.on('close', () => { closed = true; resolve(); }));
  socket.on('error', () => undefined);
  const send = (...messages: unknown[]) => socket.write(messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
  /** 等伺服器斷線，最多 ms 毫秒：沒斷就丟出寫著 what 與收到哪些訊息的錯誤，不是等到整個測試逾時（R1-S10）。 */
  const waitDone = (what: string, ms = HANDSHAKE_MS / 2) => within(done, () => `${what}（收到的：${JSON.stringify(lines.map((l) => l.t ?? l.id))}）`, ms);
  return { socket, lines, waitDone, send, isClosed: () => closed };
}
const hexNonce = () => randomBytes(32).toString('hex');

test('管理通道：確認通過之後送來的 JSON 不是物件（null、[]、1、"x"、true）馬上斷線、沒有回應', async (t) => {
  const s = await startServer(t);
  const key = passcodeOf(s);
  // 要在確認通過之後送：當成第一行送的話，就算不檢查，也會因為不是 hello 被斷線，看不出差別（第二輪審查）。
  for (const line of ['null', '[]', '1', '"x"', 'true']) {
    const raw = rawAdmin(s.admin.endpoint);
    const cn = hexNonce();
    raw.send({ t: 'hello', v: 1, nonce: cn });
    await waitUntil(() => raw.lines.length >= 1, `${line}：收到 challenge`);
    const sn = String(raw.lines[0]!.nonce);
    raw.send({ t: 'auth', proof: createHmac('sha256', key).update(`istock-admin/client|${cn}|${sn}`).digest('hex') });
    await waitUntil(() => raw.lines.length >= 2, `${line}：收到 ready`);
    raw.socket.write(`${line}\n`);
    await raw.waitDone(`確認通過之後送 ${line}：伺服器斷線`);
    assert.equal(raw.lines.length, 2, `${line}：沒有回應`);
  }
  // 伺服器沒有因此出錯：之後的指令照常。
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  assert.ok(await admin.call('status'));
});

test('管理通道的互相確認（R1-S10）：伺服器的回應綁雙方的隨機數、照規定的算法；原樣送回去（反射）與重播都斷線、什麼都沒做', async (t) => {
  const s = await startServer(t);
  const key = passcodeOf(s);

  // 伺服器的回應是照「server」這一邊算的，綁著這次的兩個隨機數。
  const good = rawAdmin(s.admin.endpoint);
  const cn = hexNonce();
  good.send({ t: 'hello', v: 1, nonce: cn });
  await waitUntil(() => good.lines.length >= 1, '收到 challenge');
  const challenge = good.lines[0]!;
  const sn = String(challenge.nonce);
  // 預期值照規格的算法在這裡自己算，不呼叫產品的 proof()：算法改了兩邊一起變就看不出來（R2-S6）。
  const expected = (role: string) => createHmac('sha256', key).update(`istock-admin/${role}|${cn}|${sn}`).digest('hex');
  assert.equal(challenge.proof, expected('server'));
  assert.notEqual(expected('server'), expected('client'), '兩個方向的回應不一樣');
  const auth = { t: 'auth', proof: expected('client') };
  good.send(auth, { id: 1, cmd: 'secrets' });
  await waitUntil(() => good.lines.length >= 3, '收到 ready 與指令的結果');
  assert.ok(good.lines.some((l) => l.id === 1), '真的那一次指令有回應');

  // 反射：把伺服器的回應原樣當成自己的送回去。
  const before = s.devices.secrets().length;
  const reflect = rawAdmin(s.admin.endpoint);
  reflect.send({ t: 'hello', v: 1, nonce: hexNonce() });
  await waitUntil(() => reflect.lines.length >= 1, '反射：收到 challenge');
  reflect.send({ t: 'auth', proof: reflect.lines[0]!.proof }, { id: 1, cmd: 'pair' });
  await reflect.waitDone('反射：伺服器斷線');
  assert.equal(reflect.lines.length, 1, '反射：除了第一則什麼都沒回');
  assert.equal(s.devices.secrets().length, before, '反射：沒有產生配對碼');

  // 重播：錄到的 hello 與 auth 換一條連線原樣送。伺服器這次的隨機數不一樣，錄到的 auth 不算數。
  const replay = rawAdmin(s.admin.endpoint);
  replay.send({ t: 'hello', v: 1, nonce: cn });
  await waitUntil(() => replay.lines.length >= 1, '重播：收到 challenge');
  assert.notEqual(replay.lines[0]!.nonce, sn, '伺服器的隨機數每次不同');
  replay.send(auth, { id: 1, cmd: 'pair' });
  await replay.waitDone('重播：伺服器斷線');
  assert.equal(replay.lines.length, 1, '重播：除了第一則什麼都沒回');
  assert.equal(s.devices.secrets().length, before, '重播：沒有產生配對碼');
  good.socket.destroy();
});

test('管理通道：hello 之後不送 auth、直接下指令（一個或兩個）：斷線、沒有 ready、什麼都沒做（R2-S6）', async (t) => {
  const s = await startServer(t);
  const before = s.devices.secrets().length;
  for (const commands of [[{ id: 1, cmd: 'pair' }], [{ id: 1, cmd: 'pair' }, { id: 2, cmd: 'pair' }]]) {
    const raw = rawAdmin(s.admin.endpoint);
    raw.send({ t: 'hello', v: 1, nonce: hexNonce() }, ...commands);
    await raw.waitDone(`hello 之後直接下 ${commands.length} 個指令：伺服器斷線`);
    assert.equal(raw.lines.length, 1, `${commands.length} 個指令：除了 challenge 什麼都沒回`);
    assert.equal(raw.lines[0]!.t, 'challenge');
    assert.equal(s.devices.secrets().length, before, `${commands.length} 個指令：沒有產生配對碼`);
  }
  // 確認階段只收 auth，連 ready 都還沒有，別的訊息一律斷線。
  const other = rawAdmin(s.admin.endpoint);
  other.send({ t: 'hello', v: 1, nonce: hexNonce() }, { t: 'ready' }, { id: 1, cmd: 'pair' });
  await other.waitDone('確認階段送 ready：伺服器斷線');
  assert.equal(other.lines.length, 1);
  assert.equal(s.devices.secrets().length, before);
});

test(`管理通道：互相確認有時限（${HANDSHAKE_MS / 1000} 秒不說話就斷）；通行碼每次啟動都換（R1-S10）`, async (t) => {
  const dir = tempDir(t);
  const s = await startServer(t, { dir });
  const first = readFileSync(s.admin.keyFile, 'utf8');
  const idle = rawAdmin(s.admin.endpoint);
  const started = Date.now();
  await idle.waitDone(`${HANDSHAKE_MS / 1000} 秒不說話：伺服器斷線`, HANDSHAKE_MS + 5000);
  assert.ok(Date.now() - started >= HANDSHAKE_MS - 200, '時限到了才斷');
  await s.stop('test');
  const again = await startServer(t, { dir });
  assert.notEqual(readFileSync(again.admin.keyFile, 'utf8'), first);
});

test('W1 管理通道的具名管道權限（SDDL）：自己、SYSTEM、Administrators 完全控制，給了的帳號讀寫，其他沒有；不是 SID 就拒絕', async () => {
  const { pipeSddl } = await import('../src/platform/windows/pipe-acl.ts');
  const self = 'S-1-5-80-1-2-3-4-5';
  const user = 'S-1-5-21-1-2-3-1001';
  assert.equal(pipeSddl(self, [user]), `D:P(A;;0x1f01ff;;;S-1-5-18)(A;;0x1f01ff;;;S-1-5-32-544)(A;;0x1f01ff;;;${self})(A;;0x12019f;;;${user})`);
  assert.equal(pipeSddl(self, []), `D:P(A;;0x1f01ff;;;S-1-5-18)(A;;0x1f01ff;;;S-1-5-32-544)(A;;0x1f01ff;;;${self})`);
  assert.throws(() => pipeSddl(self, ['WD']), /SID/);
  assert.throws(() => pipeSddl(self, [`${user})(A;;GA;;;WD`]), /SID/);
});

test('W1 Windows：給了使用者帳號時，伺服器設好管道的權限、照常啟動，istock-admin 連得上', { skip: platform.name !== 'windows' }, async (t) => {
  // 一般使用者的群組（S-1-5-32-545）代替使用者的帳號：只看權限設得上、自己的連線照常；別的帳號連不上由 tools/probes/pipe/ 驗。
  const s = await startServer(t, { server: { operators: ['S-1-5-32-545'] } });
  const status = await cli(['status', '--data-dir', s.dir]);
  assert.equal(status.code, 0, status.stderr);
  const doctor = await cli(['doctor', '--data-dir', s.dir]);
  assert.match(doctor.stdout, /通過｜管理通道｜只給自己、SYSTEM、Administrators 與 1 個使用者帳號/);
});

test('R1-1 保護端點要等一下才失敗：那段時間通行碼的檔還沒寫、連進來的連線被斷掉，伺服器馬上不啟動、不留檔', async (t) => {
  const dir = tempDir(t);
  const endpoint = platform.adminEndpoint(dir);
  let keyDuringSecure: boolean | undefined;
  let raw: Socket | undefined;
  let rawClosed = false;
  let connecting = 0;
  await assert.rejects(startServer(t, {
    dir,
    platform: {
      async secureEndpoint() {
        keyDuringSecure = existsSync(adminKeyFile(dir));
        // 從這條連線開始算：之前在 Windows 要另開程式設資料夾的權限，機器慢時就要好幾秒。沒斷掉它的話，要等它自己逾時（連上後 HANDSHAKE_MS）才失敗。
        connecting = Date.now();
        // 等的時候有一條連線進來、送了 hello（拿不到通行碼，過不了確認）。
        raw = connect(endpoint);
        raw.on('error', () => undefined);
        raw.on('close', () => { rawClosed = true; });
        raw.resume();
        await new Promise<void>((resolve) => raw!.once('connect', () => resolve()));
        raw.write(`${JSON.stringify({ t: 'hello', v: 1, nonce: randomBytes(32).toString('hex') })}\n`);
        await new Promise((resolve) => setTimeout(resolve, 400));
        throw new Error('secureEndpoint broke later');
      },
    },
  }), /沒有啟動（代碼 1）/);
  assert.equal(keyDuringSecure, false, '保護端點之前就寫了通行碼的檔');
  const took = Date.now() - connecting;
  assert.ok(took < HANDSHAKE_MS, `等到連線自己逾時才失敗（${took} 毫秒）`);
  assert.equal(existsSync(adminKeyFile(dir)), false, '通行碼的檔留著');
  await waitUntil(() => rawClosed, '那條連線沒被斷掉');
  // 名稱沒被佔住：同一個資料夾的伺服器照常啟動。
  const s = await startServer(t, { dir });
  assert.ok(existsSync(s.admin.keyFile));
});

test('R1-5 設不了管道權限時的分類：只回逾時、起不來、編譯、Win32 號碼、其他，不帶 PowerShell 的原文', async () => {
  const { failureKind } = await import('../src/platform/windows/pipe-acl.ts');
  assert.equal(failureKind({ killed: true }, ''), 'timeout');
  assert.equal(failureKind({ code: 'ENOENT' }, ''), 'spawn');
  assert.equal(failureKind({ code: 3 }, 'compile'), 'compile');
  assert.equal(failureKind({ code: 4 }, 'win32:5\r\n'), 'win32:5');
  assert.equal(failureKind({ code: 4 }, 'other'), 'other');
  assert.equal(failureKind({ code: 1 }, 'C:\\Users\\someone\\AppData\\Local\\Temp\\x.cs(1): error'), 'unknown');
  assert.equal(failureKind({ code: 1 }, '#< CLIXML\r\n<Objs>'), 'unknown');
});

test('R2-3 Windows：設權限的 PowerShell 失敗時回 Win32 的號碼（不存在的管道是 2），不帶原文', { skip: platform.name !== 'windows' }, async () => {
  const { restrictPipe } = await import('../src/platform/windows/pipe-acl.ts');
  await assert.rejects(restrictPipe(`\\\\.\\pipe\\istock-no-such-pipe-${randomBytes(4).toString('hex')}`, ['S-1-5-32-545']), (error: Error) => {
    assert.equal(error.message, '設不了管理通道的權限（win32:2）');
    return true;
  });
});

/**
 * 照協定做完互相確認的假伺服器（通行碼由測試給）。challenge、ready 這兩行可以換成測試給的原始字串；
 * 確認之後收到的每個指令，送 reply(id, cmd) 回的原始字串（自己決定有沒有換行）。
 */
async function verifiedFake(t: { after(fn: () => Promise<void>): void }, passcode: Buffer, raw: { challenge?: string; ready?: string; reply?: (id: number, cmd: unknown) => string }): Promise<string> {
  const dir = join(tempDir(t), 'fake');
  mkdirSync(dir, { recursive: true });
  platform.preparePrivateDir(adminDir(dir));
  const endpoint = platform.adminEndpoint(dir);
  const sockets = new Set<Socket>();
  const server = createServer((socket: Socket) => {
    sockets.add(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(at + 1)) {
        const message = JSON.parse(buffer.slice(0, at)) as Record<string, unknown>;
        if (message.t === 'hello') {
          const sn = hexNonce();
          socket.write(raw.challenge ?? `${JSON.stringify({ t: 'challenge', nonce: sn, proof: proof(passcode, 'server', String(message.nonce), sn) })}\n`);
        } else if (message.t === 'auth') socket.write(raw.ready ?? `${JSON.stringify({ t: 'ready' })}\n`);
        else if (typeof message.id === 'number') socket.write(raw.reply?.(message.id, message.cmd) ?? `${JSON.stringify({ id: message.id, ok: true, result: 'ok' })}\n`);
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  // 斷掉還開著的連線再關：改壞了、用戶端沒斷線時，測試失敗而不是卡住。
  t.after(() => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  return endpoint;
}

/** 剛好 length 個字的一行回應（不含換行）：{"id":id,"ok":true,"result":"xxx…"}。 */
const resultLine = (id: number, length: number) => {
  const empty = JSON.stringify({ id, ok: true, result: '' });
  return JSON.stringify({ id, ok: true, result: 'x'.repeat(length - empty.length) });
};

test('改善 16 互相確認之後，伺服器回的一行超過上限：istock-admin 報「回應太長」，不是「不是這個伺服器」；剛好上限照常', async (t) => {
  const passcode = randomBytes(32);
  const endpoint = await verifiedFake(t, passcode, {
    // fit 剛好上限、over 多 1 個字；endless 超過上限而且一直不送換行（另一頭還在送）；garbled 不是 JSON（不算太長）。
    reply: (id, cmd) => cmd === 'fit' ? `${resultLine(id, MAX_LINE)}\n` : cmd === 'over' ? `${resultLine(id, MAX_LINE + 1)}\n` : cmd === 'garbled' ? 'not json\n' : resultLine(id, MAX_LINE * 2),
  });
  const first = await within(connectAdmin(endpoint, passcode), '互相確認');
  t.after(() => first.close());
  assert.equal(((await within(first.call('fit'), '剛好上限的回應')) as string).length, MAX_LINE - JSON.stringify({ id: 1, ok: true, result: '' }).length);
  await assert.rejects(within(first.call('over'), '多 1 個字的回應'), (error: Error) => {
    assert.ok(error instanceof ResponseTooLongError, `${error.name}：${error.message}`);
    assert.match(error.message, /回應太長/);
    assert.doesNotMatch(error.message, /不是這個伺服器/);
    return true;
  });
  // 連線壞掉之後再下指令：馬上以同一個原因結束，不是一直等。
  await assert.rejects(within(first.call('fit'), '壞掉之後再下的指令', 2000), ResponseTooLongError);
  const second = await within(connectAdmin(endpoint, passcode), '第二次互相確認');
  t.after(() => second.close());
  await assert.rejects(within(second.call('endless'), '一直沒有換行的回應'), ResponseTooLongError);
  const third = await within(connectAdmin(endpoint, passcode), '第三次互相確認');
  t.after(() => third.close());
  await assert.rejects(within(third.call('garbled'), '不是 JSON 的回應'), (error: Error) => !(error instanceof ResponseTooLongError) && !/回應太長/.test(error.message));
});

test('改善 16 互相確認之前一行太長照舊：challenge 或 ready 超過上限、一直不送換行都報「不是這個伺服器」', async (t) => {
  const passcode = randomBytes(32);
  const long = `${JSON.stringify({ t: 'challenge', nonce: 'a'.repeat(64), proof: 'b'.repeat(64), pad: 'x'.repeat(MAX_LINE) })}\n`;
  await assert.rejects(within(connectAdmin(await verifiedFake(t, passcode, { challenge: long }), passcode), 'challenge 太長'), NotServerError);
  await assert.rejects(within(connectAdmin(await verifiedFake(t, passcode, { challenge: 'x'.repeat(MAX_LINE * 2) }), passcode), 'challenge 一直沒有換行'), NotServerError);
  const ready = `${JSON.stringify({ t: 'ready', pad: 'x'.repeat(MAX_LINE) })}\n`;
  await assert.rejects(within(connectAdmin(await verifiedFake(t, passcode, { ready }), passcode), 'ready 太長'), NotServerError);
  await assert.rejects(within(connectAdmin(await verifiedFake(t, passcode, { ready: 'x'.repeat(MAX_LINE * 2) }), passcode), 'ready 一直沒有換行'), NotServerError);
});

/** 記下每一筆 log 的假 logger：看記了哪些欄位、有沒有帶出結果。 */
function recordingLog() {
  const calls: { level: string; event: string; fields?: unknown; error?: unknown }[] = [];
  const log: Logger = {
    info: (event, fields) => { calls.push({ level: 'info', event, fields }); },
    warn: (event, fields) => { calls.push({ level: 'warn', event, fields }); },
    error: (event, error, fields) => { calls.push({ level: 'error', event, fields, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }); },
    flush: async () => undefined,
    close: async () => undefined,
  };
  return { log, calls };
}
const MARK = 'RESULT-MARK-7Qx';

test('改善 16 伺服器：指令的結果超過一行的上限就不送，回「回應太長」；連線照常、下一個指令照常；剛好上限照送（以字計，中文也一樣）；log 不記結果', async (t) => {
  const dir = tempDir(t);
  // 剛好上限的結果（第 id 個指令）：ch 重複到整行剛好 MAX_LINE 個字（ch 是一個字，JSON 不跳脫）。
  const fill = (id: number, ch = 'x') => MARK + ch.repeat(MAX_LINE - JSON.stringify({ id, ok: true, result: MARK }).length);
  const { log, calls } = recordingLog();
  const channel = createAdminChannel({ dataDir: dir, platform, log, commands: {
    fit: () => fill(1), big: () => `${fill(2)}x`, small: () => 1, fitZh: () => fill(4, '中'), bigZh: () => `${fill(5, '中')}中`,
  } });
  await channel.listen();
  t.after(() => channel.close());
  const admin = await within(connectAdmin(channel.endpoint, Buffer.from(readFileSync(channel.keyFile, 'utf8'), 'hex')), '互相確認');
  t.after(() => admin.close());
  const tooLong = (error: Error) => {
    assert.ok(!(error instanceof ResponseTooLongError), '伺服器把太長的那一行送出來了');
    assert.match(error.message, /回應太長/);
    return true;
  };
  assert.equal(await within(admin.call('fit'), '剛好上限'), fill(1));
  await assert.rejects(within(admin.call('big'), '超過上限'), tooLong);
  assert.equal(await within(admin.call('small'), '下一個指令'), 1);
  // 中文一個字在 UTF-8 是 3 個位元組：上限比的是字數，剛好上限照送（照位元組算會被拒），多 1 個字才不送。
  assert.equal(await within(admin.call('fitZh'), '中文剛好上限'), fill(4, '中'));
  await assert.rejects(within(admin.call('bigZh'), '中文超過上限'), tooLong);
  assert.deepEqual(calls.filter((c) => c.level !== 'info'), [
    { level: 'warn', event: 'admin.response-too-long', fields: { cmd: 'big', length: MAX_LINE + 1 } },
    { level: 'warn', event: 'admin.response-too-long', fields: { cmd: 'bigZh', length: MAX_LINE + 1 } },
  ]);
  assert.equal(JSON.stringify(calls).includes(MARK), false, 'log 帶出了結果');
});

test('KC-3 istock-admin 跑 check-secrets 時，服務那邊還在掃的時候就印「掃描中」與上次花多久；沒有紀錄、舊版的伺服器照常掃', async (t) => {
  // 服務那邊的掃描停住，看到「掃描中」才放行；結果的版本故意不對，istock-admin 印完就停，不掃這台電腦。
  const run = async (last?: () => unknown) => {
    const dir = tempDir(t);
    let release = () => {};
    const scanning = new Promise<void>((resolve) => { release = resolve; });
    const channel = createAdminChannel({ dataDir: dir, platform, commands: {
      ...(last ? { 'check-secrets-last': last } : {}),
      'check-secrets': async () => { await scanning; return { version: -1 }; },
    } });
    await channel.listen();
    t.after(() => channel.close());
    const child = spawn(process.execPath, [CLI, 'check-secrets', '--data-dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill(); });
    let out = '';
    const closed = new Promise<number | null>((resolve) => { child.on('close', resolve); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    const line = await within(new Promise<string>((resolve) => {
      let text = '';
      child.stdout.on('data', (d: Buffer) => { text += d.toString(); if (text.includes('\n')) resolve(text); });
    }), '掃描中');
    release();
    assert.equal(await within(closed, '結束'), 1);
    assert.match(out, /版本不一樣/, '印完「掃描中」之後照常等結果');
    return line;
  };
  assert.match(await run(() => ({ files: 349_826, seconds: 3213.5 })), /^掃描中：上次掃了 349,826 個檔、花了約 54 分鐘。/);
  assert.match(await run(() => ({ files: 3, seconds: 0.2 })), /花了約 1 分鐘/);
  assert.match(await run(() => null), /^掃描中：檔案多時要幾十分鐘。/);
  assert.match(await run(), /^掃描中：檔案多時要幾十分鐘。/, '舊版的伺服器沒有 check-secrets-last');
});

test('istock-admin 的 check-secrets：伺服器說有掃不到的 log 時，把那一句印出來', async (t) => {
  const dir = tempDir(t);
  const home = tempDir(t);
  const channel = createAdminChannel({ dataDir: dir, platform, commands: {
    'check-secrets': async () => ({ version: SCAN_VERSION, files: 1, found: 0, unread: 0, serviceLog: false, outsideLog: '沒掃完：在外面', budget: { left: 1_000, refillMs: 1 }, cost: { seconds: 0, memoryAddMB: 0 } }),
    'check-secrets-tokens': async () => ({ matches: [] }),
  } });
  await channel.listen();
  t.after(() => channel.close());
  const child = spawn(process.execPath, [CLI, 'check-secrets', '--data-dir', dir], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, HOME: home } });
  t.after(() => { child.kill(); });
  // 只看伺服器那幾行：這台電腦那邊要掃整個 repo，不等它。
  const text = await within(new Promise<string>((resolve) => { let out = ''; child.stdout.on('data', (d: Buffer) => { out += d.toString(); if (out.includes('MB')) resolve(out); }); child.on('close', () => resolve(out)); }), '結果');
  assert.match(text, /找到 0 處\n {2}沒掃完：在外面\n/);
});

test('改善 16 伺服器：指令的結果轉不成 JSON（BigInt、循環參照）回「指令失敗」、伺服器不當掉，下一個指令照常；log 不記結果', async (t) => {
  const dir = tempDir(t);
  const loop: Record<string, unknown> = { mark: MARK };
  loop.self = loop;
  const { log, calls } = recordingLog();
  const channel = createAdminChannel({ dataDir: dir, platform, log, commands: { bigint: () => ({ mark: MARK, n: 1n }), loop: () => loop, small: () => 1 } });
  await channel.listen();
  t.after(() => channel.close());
  const admin = await within(connectAdmin(channel.endpoint, Buffer.from(readFileSync(channel.keyFile, 'utf8'), 'hex')), '互相確認');
  t.after(() => admin.close());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  for (const cmd of ['bigint', 'loop']) await assert.rejects(within(admin.call(cmd), cmd), /指令失敗/);
  assert.equal(await within(admin.call('small'), '下一個指令'), 1);
  assert.deepEqual(unhandled, []);
  assert.deepEqual(calls.filter((c) => c.level !== 'info').map((c) => [c.level, c.event, c.fields]), [
    ['error', 'admin.command-failed', { cmd: 'bigint' }],
    ['error', 'admin.command-failed', { cmd: 'loop' }],
  ]);
  assert.equal(JSON.stringify(calls).includes(MARK), false, 'log 帶出了結果');
});

test('改善 16 伺服器：只把整數的 id 放回去；很長的字串 id 不放回，回應那一行不超過上限', async (t) => {
  const dir = tempDir(t);
  const channel = createAdminChannel({ dataDir: dir, platform, commands: { small: () => 1 } });
  await channel.listen();
  t.after(() => channel.close());
  const key = Buffer.from(readFileSync(channel.keyFile, 'utf8'), 'hex');
  const raw = rawAdmin(channel.endpoint);
  t.after(() => { raw.socket.destroy(); });
  const cn = hexNonce();
  raw.send({ t: 'hello', v: 1, nonce: cn });
  await waitUntil(() => raw.lines.length >= 1, '收到 challenge');
  const sn = String(raw.lines[0]!.nonce);
  raw.send({ t: 'auth', proof: createHmac('sha256', key).update(`istock-admin/client|${cn}|${sn}`).digest('hex') });
  await waitUntil(() => raw.lines.length >= 2, '收到 ready');
  const longId = 'i'.repeat(MAX_LINE - 100);
  raw.send({ id: longId, cmd: 'small' }, { id: longId, cmd: 'nope' }, { id: 7, cmd: 'small' }, { id: 1.5, cmd: 'small' });
  await waitUntil(() => raw.lines.length >= 6, '收到 4 個回應');
  // 不認得的指令馬上回、其他的等指令做完才回，先後不一定：排序再比。
  assert.deepEqual(raw.lines.slice(2).map((l) => JSON.stringify(l)).sort(), [
    { id: null, ok: true, result: 1 },
    { id: null, ok: false, error: '不認得的指令' },
    { id: 7, ok: true, result: 1 },
    { id: null, ok: true, result: 1 },
  ].map((l) => JSON.stringify(l)).sort());
});
