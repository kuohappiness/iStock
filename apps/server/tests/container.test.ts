// Linux 部署（docs/tasks/linux-host.md 第 1 段的 1b）：對裝置只開 Unix socket、網址檢查看 X-Forwarded-Host、Tailscale 的狀態讀別的容器寫的檔、
// 打不開保管處時伺服器照樣啟動、只不啟動來源。只在 Linux 跑；「第三個帳號連不到」要換帳號，只有系統管理員跑得了，一般帳號看權限的位元。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminKeyFile } from '../src/admin/channel.ts';
import { FUNNEL_INTERVAL_MS, createFunnelGuard, judgeServeStatus } from '../src/net/funnel.ts';
import { createContainerDeployment, currentPlatform } from '../src/platform/index.ts';
import type { DeviceSocket } from '../src/platform/index.ts';
import { listeningTcpPorts, noTcpPorts, readContainerServeStatus } from '../src/platform/linux/container.ts';
import { saveSupportEnds } from '../src/platform/linux/host-facts.ts';
import { createFileVault } from '../src/platform/linux/vault.ts';
import { SERVE_ERROR_FILE, SERVE_STATUS_FILE } from '../src/platform/shared.ts';
import { PRIVATE_HOST_SETTING } from '../src/server.ts';
import { openStorage } from '../src/storage/storage.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';
import { connectTestAdmin, PRIVATE_HOST, request, startServer, until, wsConnect } from './server-harness.ts';
import type { TestServerOptions } from './server-harness.ts';

const only = { skip: currentPlatform().name === 'linux' ? false : '只在 Linux 跑' };
const root = currentPlatform().name === 'linux' && process.geteuid!() === 0;
const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const SECRET = 'fake-credential-1b-Rk7Vq2Lm9Xw3';
const quiet = { info() {}, warn() {} };

interface Places { data: string; keys: string; sockets: string; status: string; socket: string; manager: string }

/** 四個資料夾，權限照部署時的樣子。 */
function places(t: TestContext): Places {
  const make = (mode: number) => { const dir = tempDir(t); fs.chmodSync(dir, mode); return dir; };
  const sockets = make(0o750);
  return { data: make(0o700), keys: make(0o700), sockets, status: make(0o755), socket: join(sockets, 'server.sock'), manager: join(sockets, 'manager.sock') }; // leak-ok: 建資料夾的權限，不是金鑰
}

const web = (proxies: Record<string, string>) => Object.fromEntries(Object.entries(proxies).map(([port, proxy]) => [`${PRIVATE_HOST}:${port}`, { Handlers: { '/': { Proxy: proxy } } }]));
/** 443 轉給伺服器、8443 轉給管家（Tailscale 1.106.8 的寫法：unix:<路徑>）。 */
const serving = (p: Pick<Places, 'socket' | 'manager'>, extra: Record<string, unknown> = {}) => JSON.stringify({
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: web({ 443: `unix:${p.socket}`, 8443: `unix:${p.manager}` }), ...extra,
});
const writeStatus = (p: Places, text: string) => fs.writeFileSync(join(p.status, SERVE_STATUS_FILE), text);

const deploy = (p: Places) => createContainerDeployment({ dataDir: p.data, keyDir: p.keys, socketDir: p.sockets, serveStatusDir: p.status });

async function start(t: TestContext, p: Places, options: TestServerOptions = {}) {
  const { platform, deviceSocket, supportEnds } = deploy(p);
  if (!fs.existsSync(join(p.data, 'market.sqlite'))) {
    const storage = await openStorage({ dir: p.data });
    await storage.setSetting(PRIVATE_HOST_SETTING, PRIVATE_HOST);
    await storage.close();
  }
  return startServer(t, { dir: p.data, platform: { createVault: platform.createVault, vaultFile: platform.vaultFile, queryServe: platform.queryServe }, realSource: true, ...options, server: { deviceSocket, hostSupportEnds: supportEnds, vault: 'platform', serveStatusDir: p.status, ...options.server } });
}

const logs = (p: Places) => fs.readdirSync(join(p.data, 'logs')).map((f) => fs.readFileSync(join(p.data, 'logs', f), 'utf8')).join('\n');

test('對裝置只開 Unix socket：配對、資料、WebSocket 都通，伺服器沒有聽任何 TCP 埠；關機後 socket 收掉', only, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  const s = await start(t, p);
  assert.equal(s.http.server.address(), p.socket);
  assert.deepEqual(deploy(p).deviceSocket.forwards, [`unix:${p.socket}`, `unix:${p.manager}`], '只准轉到這兩個');
  assert.equal(s.port, 0);
  assert.equal(listeningTcpPorts(), 0);
  // 量的方法本身看得到埠：開一個就變成 1。
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  assert.equal(listeningTcpPorts(), 1);
  // 連著的不算在聽。
  const client = connect((probe.address() as AddressInfo).port, '127.0.0.1');
  await new Promise((resolve) => client.once('connect', resolve));
  assert.equal(listeningTcpPorts(), 1);
  client.destroy();
  await new Promise((resolve) => probe.close(resolve));
  const six = createServer();
  const listened = await new Promise<boolean>((resolve) => six.once('error', () => resolve(false)).listen(0, '::1', () => resolve(true)));
  if (listened) { assert.equal(listeningTcpPorts(), 1, 'IPv6'); await new Promise((resolve) => six.close(resolve)); }
  assert.equal(listeningTcpPorts('/nowhere'), undefined);
  assert.deepEqual(noTcpPorts('/nowhere'), { ok: false, detail: '讀不到這個程序開了哪些埠' });
  assert.deepEqual({ ...s.funnel.state, checkedAt: 0 }, { serving: true, mode: 'serve', checkedAt: 0 });

  await s.advance(1_000);
  const { cookie } = await s.pair();
  assert.equal((await request(p.socket, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request(p.socket, { path: '/api/snapshot' })).status, 401);
  const ws = await wsConnect(p.socket, { headers: { Cookie: cookie } });
  assert.equal(ws.status, 101);
  const hello = await ws.waitFor((m) => m.type === 'hello');
  assert.equal(hello.source, 'connected');
  assert.ok(!('sourceBlocked' in hello) && !('hostSupportEnds' in hello), '照常啟動時不帶原因，也沒有要提醒的');
  // 主機的作業系統快停止安全更新：之後連上的裝置就收得到，不用重開伺服器。
  saveSupportEnds(p.data, '2020-01-31');
  const reminded = await wsConnect(p.socket, { headers: { Cookie: cookie } });
  assert.equal((await reminded.waitFor((m) => m.type === 'hello')).hostSupportEnds, '2020-01-31');
  saveSupportEnds(p.data, '2099-12-31');
  const early = await wsConnect(p.socket, { headers: { Cookie: cookie } });
  assert.ok(!('hostSupportEnds' in await early.waitFor((m) => m.type === 'hello')), '還早就不說');
  // 撤銷照樣切得斷（Unix socket 送不出 RST，走一般的關閉）。
  await s.devices.revokeAll();
  await ws.waitClosed('撤銷之後');
  await s.stop('test');
  assert.equal(fs.existsSync(p.socket), false);
});

test('網址檢查：Host 要剛好是 localhost、X-Forwarded-Host 要是設定的網址，不對或沒有都是 421；帶 Funnel 標頭的當下就 403', only, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  const s = await start(t, p);
  const { cookie } = await s.pair();
  const cases: [string, Record<string, string | undefined>, number][] = [
    ['照 tailscale serve 的樣子', {}, 200],
    ['網址大小寫不分', { 'X-Forwarded-Host': PRIVATE_HOST.toUpperCase() }, 200],
    ['網址寫了 :443', { 'X-Forwarded-Host': `${PRIVATE_HOST}:443` }, 200],
    ['沒有 X-Forwarded-Host', { 'X-Forwarded-Host': undefined }, 421],
    ['X-Forwarded-Host 是空的', { 'X-Forwarded-Host': '' }, 421],
    ['別的網址', { 'X-Forwarded-Host': 'evil.example' }, 421],
    ['管家的埠', { 'X-Forwarded-Host': `${PRIVATE_HOST}:8443` }, 421],
    ['兩個網址', { 'X-Forwarded-Host': `${PRIVATE_HOST}, evil.example` }, 421],
    ['X-Forwarded-Host 寫本機', { 'X-Forwarded-Host': 'localhost' }, 421],
    ['X-Forwarded-Host 寫本機的埠', { 'X-Forwarded-Host': '127.0.0.1:0' }, 421],
    ['Host 是私人網址', { Host: PRIVATE_HOST }, 421],
    ['Host 是私人網址、沒有 X-Forwarded-Host', { Host: PRIVATE_HOST, 'X-Forwarded-Host': undefined }, 421],
    ['Host 帶埠', { Host: 'localhost:80' }, 421],
    ['Host 是 127.0.0.1', { Host: '127.0.0.1' }, 421],
    ['Funnel 標頭', { 'Tailscale-Funnel-Request': '?1' }, 403],
    ['Funnel 標頭是空的', { 'Tailscale-Funnel-Request': '' }, 403],
  ];
  for (const [what, headers, status] of cases) {
    assert.equal((await request(p.socket, { path: '/api/snapshot', headers: { Cookie: cookie, ...headers } })).status, status, what);
    const ws = await wsConnect(p.socket, { headers: { Cookie: cookie, ...headers } });
    assert.equal(ws.status, status === 200 ? 101 : status, `WebSocket：${what}`);
    ws.close();
  }
  // Origin 只收私人網址的 https；本機的寫法（一般部署才有）不收。
  for (const origin of ['http://localhost', 'http://localhost:0', 'http://127.0.0.1:0', `http://${PRIVATE_HOST}`, 'null']) {
    assert.equal((await wsConnect(p.socket, { headers: { Cookie: cookie, Origin: origin } })).status, 403, origin);
  }
  // 沒設私人網址時：沒有一個網址收。
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  await admin.call('clear-host', {});
  for (const host of [PRIVATE_HOST, 'localhost', '', undefined, 'undefined']) assert.equal((await request(p.socket, { path: '/', headers: { 'X-Forwarded-Host': host } })).status, 421, String(host));
});

test('一般部署（開在 127.0.0.1）只看 Host，不看 X-Forwarded-Host：別的網站帶著對的 X-Forwarded-Host 也進不來', async (t) => {
  const s = await startServer(t);
  await s.storage.setSetting(PRIVATE_HOST_SETTING, PRIVATE_HOST);
  const status = async (headers: Record<string, string>) => (await request(s.port, { path: '/', headers })).status;
  assert.equal(await status({ 'X-Forwarded-Host': 'evil.example' }), 200);
  assert.equal(await status({ Host: `evil.example:${s.port}`, 'X-Forwarded-Host': s.host }), 421);
  assert.equal(await status({ Host: 'localhost', 'X-Forwarded-Host': s.host }), 421);
});

test('socket 的權限：資料夾 0750、socket 0660、群組跟著資料夾；共用群組的帳號連得到，第三個帳號連不到', only, async (t) => {
  const p = places(t);
  const GROUP = 54_321;
  if (root) fs.chownSync(p.sockets, 0, GROUP);
  writeStatus(p, serving(p));
  const s = await start(t, p);
  const folder = fs.statSync(p.sockets);
  const socket = fs.statSync(p.socket);
  assert.deepEqual([folder.mode & 0o777, socket.mode & 0o777, socket.uid, socket.gid], [0o750, 0o660, process.geteuid!(), folder.gid]);
  assert.equal(fs.statSync(s.admin.endpoint).mode & 0o777, 0o600, '管理通道照舊只有自己');
  if (!root) { t.diagnostic('不是系統管理員：沒有真的換帳號連'); return; }
  fs.chownSync(p.socket, 0, 0);
  assert.equal(deploy(p).deviceSocket.check().ok, false, 'socket 的群組不是共用的那一個');
  fs.chownSync(p.socket, 0, GROUP);
  assert.equal(deploy(p).deviceSocket.check().ok, true);
  const connectAs = (uid: number, gid: number) => {
    const code = "require('node:net').connect(process.argv[1]).once('connect', () => process.exit(0)).once('error', (e) => { console.log(e.code); process.exit(3); })";
    const r = spawnSync('setpriv', [`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', process.execPath, '-e', code, p.socket], { encoding: 'utf8', timeout: 20_000 });
    return { status: r.status, out: r.stdout.trim() };
  };
  // node 裝在系統管理員的家目錄時別的帳號跑不起來：先確定跑得起來，才不會把「跑不起來」當成「連不到」。
  const runs = spawnSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, '-e', '0'], { timeout: 20_000 });
  if (runs.status !== 0) { t.diagnostic('別的帳號跑不了這一份 node：沒有真的換帳號連'); return; }
  assert.deepEqual(connectAs(65_534, GROUP), { status: 0, out: '' }, '轉接的帳號（共用群組）');
  assert.deepEqual(connectAs(65_534, 65_534), { status: 3, out: 'EACCES' }, '第三個帳號');
});

test('放 socket 的資料夾不對、路徑太長、那裡已經有人在聽：不開，說得出代碼；前一次留下的檔清掉', only, async (t) => {
  const p = places(t);
  const code = async (dir: string) => {
    const socket = createContainerDeployment({ dataDir: p.data, keyDir: p.keys, socketDir: dir, serveStatusDir: p.status }).deviceSocket;
    return socket.prepare().then(() => 'ok', (error: { code?: string; message: string }) => { assert.ok(!error.message.includes(dir), '訊息不帶路徑'); return error.code; });
  };
  assert.equal(await code(p.sockets), 'ok');
  for (const mode of [0o755, 0o770, 0o751, 0o700]) { fs.chmodSync(p.sockets, mode); assert.equal(await code(p.sockets), 'SOCKET_FOLDER', mode.toString(8)); }
  fs.chmodSync(p.sockets, 0o750);
  const link = join(p.data, 'link');
  fs.symlinkSync(p.sockets, link);
  assert.equal(await code(link), 'SOCKET_FOLDER', '捷徑');
  fs.writeFileSync(join(p.data, 'file'), '');
  fs.chmodSync(join(p.data, 'file'), 0o750);
  assert.equal(await code(join(p.data, 'file')), 'SOCKET_FOLDER', '不是資料夾');
  assert.equal(await code(join(p.data, 'none')), 'SOCKET_FOLDER', '不在');
  assert.equal(await code(join(p.data, 'x'.repeat(100))), 'SOCKET_PATH_TOO_LONG');
  if (root) { fs.chownSync(p.sockets, 65_534, 0); assert.equal(await code(p.sockets), 'SOCKET_FOLDER', '別人的'); fs.chownSync(p.sockets, 0, 0); }
  fs.writeFileSync(p.socket, 'x');
  assert.equal(await code(p.sockets), 'SOCKET_BUSY', '放著別的檔');
  assert.equal(fs.readFileSync(p.socket, 'utf8'), 'x', '別的檔不刪');
  fs.rmSync(p.socket);
  spawnSync(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", p.socket]);
  assert.ok(fs.statSync(p.socket).isSocket());
  assert.equal(await code(p.sockets), 'ok', '強制結束留下的');
  assert.equal(fs.existsSync(p.socket), false);
  const other = createServer();
  await new Promise<void>((resolve) => other.listen(p.socket, resolve));
  assert.equal(await code(p.sockets), 'SOCKET_BUSY', '有人在聽');
  await new Promise((resolve) => other.close(resolve));
});

test('開 socket 時出錯或收到結束的訊號：不會留著一個還在聽的 socket；資料夾不對時在啟動來源之前就停', only, async (t) => {
  const failing = async (what: string, change: (p: Places, signals: EventEmitter) => Partial<DeviceSocket>, before: (p: Places) => void = () => {}) => {
    const p = places(t);
    writeStatus(p, serving(p));
    before(p);
    let started = 0;
    const signals = new EventEmitter();
    const { deviceSocket } = deploy(p);
    const message = await start(t, p, { onSourceStart: () => { started++; }, server: { deviceSocket: { ...deviceSocket, ...change(p, signals) }, signals } }).then(() => '啟動了', (error: Error) => error.message);
    const connected = await new Promise<boolean>((resolve) => connect(p.socket).once('connect', function (this: Socket) { this.destroy(); resolve(true); }).once('error', () => resolve(false)));
    assert.deepEqual([connected, fs.existsSync(p.socket)], [false, false], what);
    return { started, message, log: logs(p) };
  };
  const secure = await failing('改不了權限', () => ({ secure() { throw new Error('test'); } }));
  assert.deepEqual([secure.message, secure.started], ['伺服器沒有啟動（代碼 1）', 1]);
  assert.match(secure.log, /server\.listen-failed/);
  const stopped = await failing('開的途中收到訊號', (p, signals) => ({ secure() { deploy(p).deviceSocket.secure(); signals.emit('SIGTERM'); } }));
  assert.equal(stopped.message, '伺服器沒有啟動（代碼 0）');
  const folder = await failing('資料夾不對', () => ({}), (p) => fs.chmodSync(p.sockets, 0o755));
  assert.deepEqual([folder.message, folder.started], ['伺服器沒有啟動（代碼 1）', 0]);
  assert.match(folder.log, /server\.start-failed.*SOCKET_FOLDER/);
});

test('伺服器的帳號不在放 socket 的資料夾的群組裡：不開（開好之後才換不了群組就太晚了）', only, async (t) => {
  const p = places(t);
  const { gid } = fs.statSync(p.sockets);
  const uid = root ? 65_534 : process.geteuid!();
  if (root) fs.chownSync(p.sockets, uid, gid);
  const account = process as { geteuid(): number; getegid(): number; getgroups(): number[] };
  t.mock.method(account, 'geteuid', () => uid);
  const groups = t.mock.method(account, 'getgroups', () => [gid + 2]);
  const main = t.mock.method(account, 'getegid', () => gid + 1);
  await assert.rejects(deploy(p).deviceSocket.prepare(), { code: 'SOCKET_FOLDER', message: /群組/ });
  groups.mock.mockImplementation(() => [gid + 2, gid]);
  await deploy(p).deviceSocket.prepare();
  groups.mock.mockImplementation(() => []);
  main.mock.mockImplementation(() => gid);
  await deploy(p).deviceSocket.prepare();
});

test('判斷轉送：只准轉到這兩個 Unix socket；第三個、別的寫法、TCP 轉送、Funnel、Services 都擋', only, () => {
  const p = { socket: '/run/shared/server.sock', manager: '/run/shared/manager.sock' };
  const allowed = [`unix:${p.socket}`, `unix:${p.manager}`];
  const only443 = (proxy: string) => JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: web({ 443: proxy }) });
  assert.deepEqual(judgeServeStatus(serving(p), allowed), { ok: true, mode: 'serve' });
  assert.deepEqual(judgeServeStatus(only443(`unix:${p.socket}`), allowed), { ok: true, mode: 'serve' });
  assert.deepEqual(judgeServeStatus(serving(p, { Services: {} }), allowed), { ok: true, mode: 'serve' });
  assert.deepEqual(judgeServeStatus('{}', allowed), { ok: true, mode: 'none' });
  const cases: [string, string][] = [
    [JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: web({ 443: `unix:${p.socket}`, 8443: `unix:${p.manager}`, 9443: 'unix:/run/shared/other.sock' }) }), 'other-service'],
    [only443('unix:/run/shared/../shared/server.sock'), 'other-service'],
    [only443(`unix:${p.socket}/`), 'other-service'],
    [only443(p.socket), 'other-service'],
    [only443('http://127.0.0.1:8700'), 'other-service'],
    [only443('http://127.0.0.1:0'), 'other-service'],
    [serving(p, { TCP: { 443: { TCPForward: `unix:${p.socket}` } } }), 'tcp'],
    [serving(p, { AllowFunnel: { [`${PRIVATE_HOST}:443`]: true } }), 'funnel'],
    [serving(p, { Services: { 'svc:other': { TCP: { 443: { HTTPS: true } } } } }), 'other-service'],
    [serving(p, { Services: [] }), 'other-service'],
    [JSON.stringify({ Foreground: { a: JSON.parse(only443('unix:/run/x.sock')) as unknown } }), 'other-service'],
  ];
  for (const [stdout, reason] of cases) assert.deepEqual(judgeServeStatus(stdout, allowed), { ok: false, reason }, stdout);
});

test('狀態檔：Funnel、多一個轉送，下一次檢查就擋、開著的 WebSocket 關掉；改回來就恢復', only, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  const s = await start(t, p);
  const { cookie } = await s.pair();
  for (const [what, text, reason] of [
    ['Funnel', serving(p, { AllowFunnel: { [`${PRIVATE_HOST}:443`]: true } }), 'funnel'],
    ['第三個轉送', JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: web({ 443: `unix:${p.socket}`, 8443: `unix:${p.manager}`, 9443: 'http://127.0.0.1:3000' }) }), 'other-service'],
    ['寫到一半', serving(p).slice(0, 40), 'unreadable'],
  ] as const) {
    const ws = await wsConnect(p.socket, { headers: { Cookie: cookie } });
    writeStatus(p, text);
    // 伺服器自己排的下一次檢查（30 秒），不是測試叫的。
    await s.advance(FUNNEL_INTERVAL_MS);
    await ws.waitClosed(what);
    assert.equal(s.funnel.state.reason, reason, what);
    assert.equal((await request(p.socket, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 503, what);
    writeStatus(p, serving(p));
    assert.equal((await s.funnel.check()).serving, true);
  }
});

test('狀態檔不見或停止更新：5 分鐘內擋；一開始就沒有：從來不開放（只開模擬行情也一樣）', only, async (t) => {
  const p = places(t);
  const file = join(p.status, SERVE_STATUS_FILE);
  const T0 = 1_900_000_000_000;
  /** 從最後一次寫檔起，每 30 秒查一次（第一次晚 phase 毫秒），幾毫秒後擋下。 */
  const blockedAfter = async (phase: number, gone: boolean) => {
    writeStatus(p, serving(p));
    fs.utimesSync(file, T0 / 1000, T0 / 1000);
    let now = T0;
    const guard = createFunnelGuard({ query: async () => readContainerServeStatus(p.status, now), port: () => deploy(p).deviceSocket.forwards, realSource: () => true, systemNow: () => now * 1000 });
    assert.equal((await guard.check()).serving, true);
    if (gone) fs.rmSync(file);
    for (now = T0 + phase; now < T0 + 3600_000; now += FUNNEL_INTERVAL_MS) if (!(await guard.check()).serving) return now - T0;
    return Infinity;
  };
  for (const phase of [1, 10_000, 29_999]) {
    const stopped = await blockedAfter(phase, false);
    assert.ok(stopped > 60_000 && stopped <= 300_000, `停止更新：${stopped} 毫秒`);
    const gone = await blockedAfter(phase, true);
    assert.ok(gone <= 300_000, `不見：${gone} 毫秒`);
  }
  fs.rmSync(file, { force: true });
  for (const realSource of [true, false]) {
    const q = places(t);
    const s = await start(t, q, { realSource });
    for (let i = 0; i < 12; i++) await s.funnel.check();
    assert.equal(s.funnel.state.serving, false);
    assert.equal(s.funnel.state.detail, '狀態檔不見了');
    assert.equal((await request(q.socket, { path: '/' })).status, 503);
  }
});

test('狀態檔不是一般的檔（捷徑、具名管道）、太大、時間在未來：都算查詢失敗，不會讀到別的檔、不會卡住', only, async (t) => {
  const p = places(t);
  const file = join(p.status, SERVE_STATUS_FILE);
  const failed = (detail: string) => assert.deepEqual(readContainerServeStatus(p.status, Date.now()), { kind: 'failed', detail });
  failed('狀態檔不見了');
  const secret = join(p.data, 'secret');
  fs.writeFileSync(secret, serving(p));
  for (const name of [SERVE_STATUS_FILE, SERVE_ERROR_FILE]) {
    fs.symlinkSync(secret, join(p.status, name));
    failed('狀態檔不是一般的檔，或太大');
    fs.rmSync(join(p.status, name));
  }
  spawnSync('mkfifo', [file]);
  failed('狀態檔不是一般的檔，或太大');
  fs.rmSync(file);
  fs.writeFileSync(file, serving(p).padEnd(256 * 1024 + 1));
  failed('狀態檔不是一般的檔，或太大');
  writeStatus(p, serving(p));
  assert.equal(readContainerServeStatus(p.status, Date.now()).kind, 'ok');
  // 時鐘往回調之後，舊的檔看起來在未來：只容許差幾秒，不然停止更新會晚很多才看出來。
  const now = Math.floor(Date.now() / 1000);
  const ahead = (name: string, seconds: number) => {
    fs.utimesSync(join(p.status, name), now + seconds, now + seconds);
    return readContainerServeStatus(p.status, now * 1000);
  };
  assert.equal(ahead(SERVE_STATUS_FILE, 5).kind, 'ok');
  for (const seconds of [6, 3600]) assert.deepEqual(ahead(SERVE_STATUS_FILE, seconds), { kind: 'failed', detail: '狀態檔的時間在未來' });
  assert.equal(ahead(SERVE_STATUS_FILE, 0).kind, 'ok');
  fs.writeFileSync(join(p.status, SERVE_ERROR_FILE), 'not running\n');
  assert.deepEqual(ahead(SERVE_ERROR_FILE, 3600), { kind: 'failed', detail: '狀態檔的時間在未來' }, '錯誤的檔也一樣');
  assert.equal(ahead(SERVE_ERROR_FILE, -1).kind, 'ok', '之後又查到了');
  assert.equal(ahead(SERVE_ERROR_FILE, 0).kind, 'ok', '同時寫的聽查到的');
  // 每 30 秒讀一次、一直開著：讀完要把檔關掉。
  const opened = fs.readdirSync('/proc/self/fd').length;
  for (let i = 0; i < 50; i++) { readContainerServeStatus(p.status, now * 1000); readContainerServeStatus(p.status, (now - 60) * 1000); }
  assert.ok(fs.readdirSync('/proc/self/fd').length < opened + 50, '開過的檔沒有關（讀得好的、時間不對的）');
  assert.deepEqual(readContainerServeStatus(p.status, (now + 200) * 1000), { kind: 'failed', detail: '狀態檔 200 秒沒有更新' });
  // 錯誤的檔也照樣檢查：太大、管道、在但開不了，都不能當成沒有錯誤。
  const err = join(p.status, SERVE_ERROR_FILE);
  fs.writeFileSync(err, ''.padEnd(256 * 1024 + 1));
  failed('狀態檔不是一般的檔，或太大');
  fs.rmSync(err);
  spawnSync('mkfifo', [err]);
  failed('狀態檔不是一般的檔，或太大');
  fs.rmSync(err);
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(err, resolve));
  failed('讀不到狀態檔');
  await new Promise((resolve) => blocker.close(resolve));
  // 轉接的那邊查不到時寫的錯誤：比較新就算失敗。
  fs.utimesSync(file, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  fs.writeFileSync(join(p.status, SERVE_ERROR_FILE), 'not running\n');
  failed('not running');
});

/** 存了永豐金鑰與推播私鑰的保管處，再照 damage 弄壞。 */
async function brokenVault(p: Places, damage: (vault: string, key: string) => void) {
  const folder = join(p.data, 'vault');
  fs.mkdirSync(folder, { mode: 0o700 });
  const file = join(folder, 'vault.json');
  const key = join(p.keys, 'vault.key');
  const vault = createFileVault({ file, keyFile: key, log: quiet });
  await vault.load();
  await vault.set('sinopac.api-key', SECRET);
  await vault.set('sinopac.secret-key', `${SECRET}-2`);
  damage(file, key);
  return { file, key };
}
type VaultFile = { format: number; entries: Record<string, string> };
const editVault = (file: string, change: (v: VaultFile) => void) => {
  const v = JSON.parse(fs.readFileSync(file, 'utf8')) as VaultFile;
  change(v);
  fs.writeFileSync(file, JSON.stringify(v));
};

const DAMAGES: [string, string, (vault: string, key: string) => void][] = [
  ['改一個位元', 'VAULT_TAMPERED', (file) => editVault(file, (v) => { const raw = Buffer.from(v.entries['sinopac.api-key']!, 'base64'); raw[20]! ^= 1; v.entries['sinopac.api-key'] = raw.toString('base64'); })],
  ['兩個值對調', 'VAULT_TAMPERED', (file) => editVault(file, (v) => { const e = v.entries; [e['sinopac.api-key'], e['sinopac.secret-key']] = [e['sinopac.secret-key']!, e['sinopac.api-key']!]; })],
  ['鑰匙檔不見', 'VAULT_KEY_MISSING', (_file, key) => fs.rmSync(key)],
  ['鑰匙檔權限太寬', 'VAULT_PERMISSION', (_file, key) => fs.chmodSync(key, 0o640)],
  ['保管處的資料夾權限太寬', 'VAULT_PERMISSION', (file) => fs.chmodSync(join(file, '..'), 0o755)],
];
for (const [what, code, damage] of DAMAGES) {
  test(`打不開保管處（${what}）：伺服器照樣啟動、只不啟動來源；status、doctor、App、log 都有代碼，沒有值與路徑；不能存、檔不動`, only, async (t) => {
    const p = places(t);
    const { file, key } = await brokenVault(p, damage);
    const look = () => [file, key].map((f) => (fs.existsSync(f) ? `${(fs.statSync(f).mode & 0o777).toString(8)} ${fs.readFileSync(f).toString('hex')}` : '不在'));
    const before = look();
    writeStatus(p, serving(p));
    let started = 0;
    const s = await start(t, p, { onSourceStart: () => { started++; } });
    assert.deepEqual([started, s.core.status().source], [0, 'down'], '來源沒有啟動');
    assert.equal(s.core.status().sourceBlocked, code);
    const { cookie } = await s.pair();
    const ws = await wsConnect(p.socket, { headers: { Cookie: cookie } });
    const hello = await ws.waitFor((m) => m.type === 'hello');
    assert.deepEqual([hello.source, hello.sourceBlocked], ['down', code]);
    assert.deepEqual(JSON.parse((await request(p.socket, { path: '/api/push/key', headers: { Cookie: cookie } })).body.toString()), { enabled: false }, '推播一起停');

    const admin = await connectTestAdmin(s);
    t.after(() => admin.close());
    const status = await admin.call('status', {}) as Record<string, unknown>;
    assert.equal(status.vaultFailure, code);
    assert.match(String(status.vault), new RegExp(`打不開（${code}）`));
    const doctor = await admin.call('doctor', {}) as { name: string; ok: boolean; detail: string }[];
    assert.deepEqual(doctor.find((c) => c.name === '保管處'), { name: '保管處', ok: false, detail: `打不開（${code}）` });
    await assert.rejects(admin.call('set-secret', { name: 'sinopac.api-key', value: 'new-value' }), new RegExp(`保管處打不開（${code}），不能存`));
    await assert.rejects(admin.call('secrets', {}), new RegExp(`保管處打不開（${code}），看不到存了什麼`));
    assert.deepEqual(look(), before, '兩個檔都沒有動');

    await s.log.flush();
    const text = logs(p);
    assert.match(text, new RegExp(`"server.vault-failed".*${code}`));
    assert.match(text, new RegExp(`"core.source-blocked".*${code}`));
    assert.ok(!text.includes('server.vapid-failed'), '沒有想另外產生一把推播的私鑰');
    for (const secret of [SECRET, p.data, p.keys, p.sockets, p.status]) {
      assert.ok(!text.includes(secret), 'log 裡有值或路徑');
      assert.ok(!JSON.stringify([status, doctor, hello]).includes(secret), '畫面上有值或路徑');
    }
  });
}

test('打不開保管處、錯誤沒有代碼：照樣不啟動來源；要用保管處的指令一開始就說原因，其他的照做', only, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  const { platform } = deploy(p);
  let started = 0;
  const ran: string[] = [];
  const names = ['source-restart', 'check-secrets', 'check-secrets-tokens', 'accounting-probe', 'accounting-confirm', 'accounting-backfill', 'accounting-import', 'accounting-delete', 'finlab-login-start', 'kbars-publish', 'kbars-restore', 'check-secrets-last', 'check-source', 'accounting-status'];
  const blocked = names.slice(0, 11);
  const commands = () => Object.fromEntries(names.map((name) => [name, (args: Record<string, unknown>) => { ran.push(name); return args; }]));
  const s = await start(t, p, {
    onSourceStart: () => { started++; },
    platform: { queryServe: platform.queryServe, createVault: () => ({ ...createMemoryVault(), load: () => Promise.reject(new Error('test')) }) },
    server: { commands },
  });
  assert.deepEqual([started, s.core.status().sourceBlocked], [0, 'VAULT_IO']);
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  for (const name of blocked) await assert.rejects(admin.call(name, {}), /保管處打不開（VAULT_IO）/, name);
  for (const name of names.slice(11)) await admin.call(name, {});
  assert.deepEqual(ran, names.slice(11), '查原因的指令照做');
  await s.stop('test');
  // 打得開時照做。
  const q = places(t);
  writeStatus(q, serving(q));
  const ok = await start(t, q, { server: { commands } });
  const again = await connectTestAdmin(ok);
  t.after(() => again.close());
  assert.deepEqual(await again.call('kbars-publish', { repo: 'a/b' }), { repo: 'a/b' }, '參數照樣傳下去');
  assert.equal(ran.at(-1), 'kbars-publish');
});

test('保管處打得開：來源照常啟動，存的值拿得到、重開還在；推播私鑰存在加密的檔裡；啟動之後鑰匙檔不見，存金鑰說得出代碼', only, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  let started = 0;
  const s = await start(t, p, { onSourceStart: () => { started++; } });
  assert.equal(started, 1);
  assert.ok(!('sourceBlocked' in s.core.status()));
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  assert.deepEqual(await admin.call('set-secret', { name: 'sinopac.api-key', value: SECRET }), { saved: true });
  assert.equal((await admin.call('status', {}) as Record<string, unknown>).vault, 'protected');
  const doctor = await admin.call('doctor', {}) as { name: string; ok: boolean; detail: string }[];
  const result = (name: string) => doctor.find((c) => c.name.startsWith(name));
  assert.deepEqual(result('對裝置的連線只開 Unix socket')?.detail, '資料夾 0750、socket 0660（要 0660）');
  assert.equal(result('對裝置的連線只開 Unix socket')?.ok, true);
  assert.deepEqual([result('伺服器沒有聽任何 TCP 埠')?.ok, result('伺服器沒有聽任何 TCP 埠')?.detail], [true, '一個都沒有']);
  assert.ok(!doctor.some((c) => c.name.includes('127.0.0.1') || c.name.includes('區網')), 'Windows 的那兩項不查');
  assert.equal(result('Funnel 的檢查')?.ok, true);
  // 有人把權限放寬、或同一個程序開了埠：doctor 看得出來。
  fs.chmodSync(p.socket, 0o666);
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const failing = async () => (await admin.call('doctor', {}) as { name: string; ok: boolean }[]).filter((c) => !c.ok && /socket|TCP/.test(c.name)).map((c) => c.name.slice(0, 11));
  assert.deepEqual(await failing(), ['對裝置的連線只開 Un', '伺服器沒有聽任何 TC']);
  await new Promise((resolve) => probe.close(resolve));
  fs.chmodSync(p.socket, 0o660);
  fs.chmodSync(p.sockets, 0o755);
  assert.deepEqual(await failing(), ['對裝置的連線只開 Un'], '資料夾放寬');
  fs.chmodSync(p.sockets, 0o750);

  const key = join(p.keys, 'vault.key');
  fs.renameSync(key, `${key}.gone`);
  await assert.rejects(admin.call('set-secret', { name: 'sinopac.secret-key', value: 'x' }), /存不進保管處（VAULT_KEY_MISSING）/);
  fs.renameSync(`${key}.gone`, key);
  const push = s.vault.values().find((v) => v !== SECRET);
  assert.ok(push, '推播的私鑰存進去了');
  await s.stop('test');
  const stored = fs.readFileSync(join(p.data, 'vault', 'vault.json'), 'utf8');
  assert.ok(!stored.includes(SECRET) && !stored.includes(push));
  assert.equal(fs.statSync(join(p.data, 'vault')).mode & 0o777, 0o700);
  const again = await start(t, p);
  assert.equal(again.vault.get('sinopac.api-key'), SECRET);
  assert.ok(again.vault.values().includes(push), '推播的私鑰沒有換掉');
});

test('--deployment container 的參數：資料夾都要寫明，不能和埠、tailscale 指令、記憶體的保管處一起給；沒給時那些參數不收', { timeout: 120_000 }, (t) => {
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [MAIN, '--run-for', '1', ...args], { encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, err: r.stderr.split('\n').slice(-2)[0] };
  };
  if (only.skip) {
    assert.deepEqual(run(['--deployment', 'container']), { status: 2, err: '--deployment container 只在 Linux 用' });
    return;
  }
  const p = places(t);
  const dirs = { '--data-dir': p.data, '--vault-key-dir': p.keys, '--socket-dir': p.sockets, '--serve-status-dir': p.status };
  const args = (change: Record<string, string | undefined> = {}) => ['--deployment', 'container', ...Object.entries({ ...dirs, ...change }).flatMap(([k, v]) => (v === undefined ? [] : [k, v]))];
  for (const name of Object.keys(dirs)) for (const value of [undefined, 'relative']) {
    const r = run(args({ [name]: value }));
    assert.equal(r.status, 2, name);
    assert.ok(name === '--serve-status-dir' && value ? r.err!.includes(name) : r.err === `--deployment container 要寫明這幾個資料夾的完整路徑：${name}`, `${name}：${r.err}`);
  }
  for (const extra of [['--port', '8700'], ['--tailscale', '/bin/true'], ['--vault', 'memory']]) {
    const r = run([...args(), ...extra]);
    assert.deepEqual([r.status, r.err], [2, `--deployment container 不能同時給：${extra[0] === '--vault' ? extra.join(' ') : extra[0]}`]);
  }
  for (const extra of [['--day', '2026-12-01'], ['--start-at', '09:00'], ['--speed', '2']]) {
    const r = run([...args(), '--clock', 'live', ...extra]);
    assert.deepEqual([r.status, r.err!.split('：')[0]], [2, '--clock live 跟系統時間'], extra.join(' '));
  }
  assert.equal(run(args({ '--vault-key-dir': join(p.data, 'keys') })).err, '放鑰匙檔的資料夾要在 --data-dir 外面');
  assert.equal(run(args({ '--data-dir': join(p.keys, 'data') })).err, '放鑰匙檔的資料夾要在 --data-dir 外面');
  const link = join(p.keys, 'link');
  fs.mkdirSync(join(p.data, 'inner'));
  fs.symlinkSync(join(p.data, 'inner'), link);
  assert.equal(run(args({ '--vault-key-dir': link })).err, '放鑰匙檔的資料夾要在 --data-dir 外面', '指進去的捷徑');
  assert.equal(run(['--deployment', 'other', ...args().slice(2)]).status, 2);
  assert.match(run(args({ '--vault-key-dir': fileURLToPath(new URL('.', import.meta.url)) })).err!, /^放鑰匙檔的資料夾不能用：.*git/);
  assert.equal(run(['--data-dir', p.data, '--socket-dir', p.sockets]).err, '這幾個參數只有 --deployment container 時才能給：--socket-dir');
  assert.equal(fs.existsSync(join(p.data, 'logs')), false, '都沒有啟動');
});

test('真的用參數啟動：沒有開 TCP 埠、開了 socket；強制結束之後再起得來', { ...only, timeout: 120_000 }, async (t) => {
  const p = places(t);
  writeStatus(p, serving(p));
  const args = [MAIN, '--deployment', 'container', '--data-dir', p.data, '--vault-key-dir', p.keys, '--socket-dir', p.sockets, '--serve-status-dir', p.status, '--instruments', '20', '--clock', 'live'];
  const launch = async () => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => { child.kill('SIGKILL'); });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    assert.ok(await until(() => out.includes('"server.ready"'), 40_000), out);
    return { child, out: () => out, exited: new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code))) };
  };
  const tcp = (pid: number) => {
    const own = new Set(fs.readdirSync(`/proc/${pid}/fd`).map((fd) => { try { return fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return ''; } }));
    return ['tcp', 'tcp6'].flatMap((f) => (fs.existsSync(`/proc/${pid}/net/${f}`) ? fs.readFileSync(`/proc/${pid}/net/${f}`, 'utf8').split('\n').slice(1) : []))
      .map((line) => line.trim().split(/\s+/)).filter((x) => x[3] === '0A' && own.has(`socket:[${x[9]}]`)).length;
  };
  const first = await launch();
  assert.equal(tcp(first.child.pid!), 0);
  assert.ok(fs.existsSync(join(p.keys, 'vault.key')) && fs.existsSync(join(p.data, 'vault', 'vault.json')), '用的是加密的保管處');
  assert.ok(!first.out().includes('"port":8700'), 'log 不寫沒有在聽的埠');
  // 還沒設私人網址：連得到 socket，但沒有一個網址收。
  assert.equal((await request(p.socket, { path: '/' })).status, 421);
  first.child.kill('SIGKILL');
  await first.exited;
  assert.ok(fs.existsSync(p.socket), '強制結束留下 socket');
  const second = await launch();
  assert.equal((await request(p.socket, { path: '/' })).status, 421);
  const admin = await connectTestAdmin({ admin: { endpoint: currentPlatform().adminEndpoint(p.data), keyFile: adminKeyFile(p.data) } });
  await assert.rejects(admin.call('sim.clock', { action: 'status' }), /不能控制/, '行情時鐘跟著系統時間');
  // 主機快停止安全更新：真的這樣啟動時，連上的裝置收得到。
  saveSupportEnds(p.data, '2020-01-31');
  await admin.call('set-host', { host: PRIVATE_HOST });
  const { code } = await admin.call('pair') as { code: string };
  const paired = await request(p.socket, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json', Origin: `https://${PRIVATE_HOST}` }, body: JSON.stringify({ code }) });
  const ws = await wsConnect(p.socket, { headers: { Cookie: String(paired.headers['set-cookie']).split(';')[0] } });
  assert.equal((await ws.waitFor((m) => m.type === 'hello')).hostSupportEnds, '2020-01-31');
  ws.socket.destroy();
  admin.close();
  second.child.kill('SIGTERM');
  assert.equal(await second.exited, 0);
  assert.equal(fs.existsSync(p.socket), false);
  for (const secret of [p.data, p.keys, p.sockets, p.status]) assert.ok(!(first.out() + second.out()).includes(secret), '畫面上有路徑');
});
