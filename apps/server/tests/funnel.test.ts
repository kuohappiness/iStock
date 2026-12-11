// 第 4 段 4a 第 2 點：Funnel 的第二道檢查。判斷照第 2 段記下的 `tailscale serve status --json` 欄位結構；
// 整個伺服器接一支假的 tailscale 指令（node 跑的小程式，輸出由測試寫進控制檔），看擋下時所有請求 503、開著的 WebSocket 被關掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFunnelGuard, judgeServeStatus } from '../src/net/funnel.ts';
import type { ServeQuery } from '../src/net/funnel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import type { Platform } from '../src/platform/index.ts';
import { maskServeError, readServeStatusFiles, SERVE_ERROR_FILE, SERVE_STATUS_FILE } from '../src/platform/shared.ts';
import { tempDir } from './harness.ts';
import { connectTestAdmin, request, serveJson, startServer, until, wsConnect } from './server-harness.ts';

const PORT = 8700;
const HOST = 'example-host.example.ts.net:443'; // leak-ok: 自編的測試主機名稱
const web = (handlers: Record<string, unknown>, host = HOST) => ({ Web: { [host]: { Handlers: handlers } } });

test('判斷：只有轉到伺服器的 HTTPS 轉送是照常；空的是「沒有轉送」', () => {
  assert.deepEqual(judgeServeStatus(serveJson(PORT), PORT), { ok: true, mode: 'serve' });
  assert.deepEqual(judgeServeStatus(JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Proxy: `http://localhost:${PORT}/` } }) }), PORT), { ok: true, mode: 'serve' });
  assert.deepEqual(judgeServeStatus('{}', PORT), { ok: true, mode: 'none' });
  assert.deepEqual(judgeServeStatus(serveJson(PORT, { AllowFunnel: { [HOST]: false } }), PORT), { ok: true, mode: 'serve' });
  // Services 是另一個主機名稱（cookie 不共用），不看。
  assert.deepEqual(judgeServeStatus(serveJson(PORT, { Services: { 'svc:other': { TCP: { '443': { HTTPS: true } } } } }), PORT), { ok: true, mode: 'serve' });
});

test('判斷：Funnel、TCP 轉送、別的服務、看不懂都擋下（根層與前景的 serve 都看）', () => {
  const cases: [string, string][] = [
    [serveJson(PORT, { AllowFunnel: { [HOST]: true } }), 'funnel'],
    [serveJson(PORT, { AllowFunnel: { [HOST]: 'yes' } }), 'funnel'],
    [serveJson(PORT, { AllowFunnel: true }), 'funnel'],
    [JSON.stringify({ Foreground: { abc: { AllowFunnel: { [HOST]: true }, ...web({ '/': { Proxy: `http://127.0.0.1:${PORT}` } }) } } }), 'funnel'],
    [JSON.stringify({ TCP: { '443': { TCPForward: `127.0.0.1:${PORT}` } } }), 'tcp'],
    [JSON.stringify({ TCP: { '443': { TCPForward: `127.0.0.1:${PORT}`, TerminateTLS: 'example-host' } } }), 'tcp'],
    [JSON.stringify({ Foreground: { abc: { TCP: { '10000': { TCPForward: '127.0.0.1:22' } } } } }), 'tcp'],
    [JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Proxy: 'http://127.0.0.1:9999' } }) }), 'other-service'],
    [JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Proxy: `http://127.0.0.1:${PORT}` }, '/other': { Proxy: 'http://127.0.0.1:3000' } }) }), 'other-service'],
    [JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Text: 'hello' } }) }), 'other-service'],
    [JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Path: '/srv' } }) }), 'other-service'],
    [JSON.stringify({ TCP: { '80': { HTTP: true } }, ...web({ '/': { Proxy: `http://127.0.0.1:${PORT}` } }) }), 'other-service'],
    [JSON.stringify({ ...JSON.parse(serveJson(PORT)), ...web({ '/': { Proxy: 'http://127.0.0.1:8443' } }, 'example-host.example.ts.net:8443') }), 'other-service'], // leak-ok: 自編的測試主機名稱
    ['not json', 'unreadable'],
    ['[]', 'unreadable'],
    ['null', 'unreadable'],
    [JSON.stringify({ Unknown: {} }), 'unreadable'],
    [JSON.stringify({ TCP: { '443': { HTTPS: true, NewField: 1 } } }), 'unreadable'],
    [JSON.stringify({ TCP: [] }), 'unreadable'],
    [JSON.stringify({ Web: { [HOST]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${PORT}`, Extra: 1 } } } } }), 'unreadable'],
    [JSON.stringify({ Foreground: [] }), 'unreadable'],
  ];
  for (const [stdout, reason] of cases) assert.deepEqual(judgeServeStatus(stdout, PORT), { ok: false, reason }, stdout);
});

test('檢查的狀態：還沒查完是擋；逾時與看不懂馬上擋；指令失敗連續超過 2 次才擋；找不到指令看有沒有真的來源', async () => {
  let next: ServeQuery = { kind: 'ok', stdout: serveJson(PORT) };
  let real = false;
  const changes: boolean[] = [];
  const guard = createFunnelGuard({ query: async () => next, port: () => PORT, realSource: () => real, systemNow: () => 1, onChange: (s) => changes.push(s.serving) });
  assert.deepEqual(guard.state, { serving: false, reason: 'checking' });
  assert.equal((await guard.check()).serving, true);
  next = { kind: 'failed' };
  assert.equal((await guard.check()).serving, true, '第 1 次失敗');
  assert.equal((await guard.check()).serving, true, '第 2 次失敗');
  assert.deepEqual({ ...(await guard.check()), checkedAt: 0 }, { serving: false, reason: 'failed', checkedAt: 0 });
  next = { kind: 'ok', stdout: serveJson(PORT) };
  assert.equal((await guard.check()).serving, true);
  next = { kind: 'timeout' };
  assert.equal((await guard.check()).reason, 'timeout');
  next = { kind: 'missing' };
  assert.deepEqual({ ...(await guard.check()), checkedAt: 0 }, { serving: true, mode: 'no-tailscale', checkedAt: 0 });
  real = true;
  assert.equal((await guard.check()).reason, 'no-tailscale');
  assert.deepEqual(changes, [true, false, true, false, true, false]);
  // 第一次就失敗：仍是「還沒查完」，照樣擋。
  const fresh = createFunnelGuard({ query: async () => ({ kind: 'failed' }), port: () => PORT, realSource: () => false, systemNow: () => 1 });
  assert.equal((await fresh.check()).serving, false);
  assert.equal(fresh.state.reason, 'checking');
});

test('查詢失敗的原因（tailscale 錯誤輸出的最後一行）遮過後帶到狀態：status 看得出為什麼失敗', async () => {
  const guard = createFunnelGuard({ query: async () => ({ kind: 'failed', detail: 'access denied' }), port: () => PORT, realSource: () => true, systemNow: () => 1 });
  for (let i = 0; i < 3; i++) await guard.check();
  assert.equal(guard.state.reason, 'failed');
  assert.equal(guard.state.detail, 'access denied');
  assert.equal(maskServeError('warning\nAccess denied: watch IPN bus access denied, must be owner.'), 'Access denied: watch IPN bus access denied, must be owner.');
  assert.equal(maskServeError('failed to connect to local tailscaled at 192.0.2.1 (host.example.com) via C:\\ProgramData\\x'), 'failed to connect to local tailscaled at … … via …');
  assert.equal(maskServeError(''), undefined);
});

test('系統排程寫的結果（Windows 服務帳號被 tailscaled 拒絕時）：比較新的那個檔算數，太舊或沒有排程各自處理', (t) => {
  const dir = tempDir(t);
  const at = (name: string, seconds: number) => utimesSync(join(dir, name), seconds, seconds);
  // 兩個檔都沒有：沒裝排程，呼叫的人自己跑指令。
  assert.equal(readServeStatusFiles(dir, 1_000_000), undefined);
  writeFileSync(join(dir, SERVE_STATUS_FILE), serveJson(PORT));
  at(SERVE_STATUS_FILE, 1_000);
  assert.deepEqual(readServeStatusFiles(dir, 1_060_000), { kind: 'ok', stdout: serveJson(PORT) });
  // 之後失敗：錯誤輸出比較新，遮過後當原因。
  writeFileSync(join(dir, SERVE_ERROR_FILE), 'getting serve config: Unauthorized: Tailscale already in use by host\\someone, pid 1234\n');
  at(SERVE_ERROR_FILE, 1_050);
  assert.deepEqual(readServeStatusFiles(dir, 1_060_000), { kind: 'failed', detail: 'getting serve config: Unauthorized: Tailscale already in use by … pid …' });
  // 又成功：成功的比較新。
  at(SERVE_STATUS_FILE, 1_055);
  assert.equal(readServeStatusFiles(dir, 1_060_000)?.kind, 'ok');
  // 排程停了：超過 150 秒沒更新就是失敗。
  assert.deepEqual(readServeStatusFiles(dir, 1_206_000), { kind: 'failed', detail: '系統排程 151 秒沒有更新' });
});

/** 假的 tailscale 指令：照控制檔回（stdout、結束代碼、睡多久）。 */
function fakeTailscale(dir: string) {
  const script = join(dir, 'fake-tailscale.mjs');
  const control = join(dir, 'fake-tailscale.json');
  writeFileSync(script, [
    "import { readFileSync } from 'node:fs';",
    'const c = JSON.parse(readFileSync(process.argv[2], "utf8"));',
    'if (process.argv.slice(3).join(" ") !== "serve status --json") process.exit(9);',
    'setTimeout(() => { process.stdout.write(c.stdout ?? ""); process.exitCode = c.code ?? 0; }, c.sleepMs ?? 0);',
  ].join('\n'));
  const set = (value: { stdout?: string; code?: number; sleepMs?: number }) => writeFileSync(control, JSON.stringify(value));
  return { command: [process.execPath, script, control], set };
}

test('4-2 整個伺服器接假的 tailscale：只有 HTTPS 轉送時照常；Funnel、TCP 轉送、逾時、看不懂、從沒有變成有，所有請求 503、開著的 WebSocket 1 秒內關掉', async (t) => {
  const dir = tempDir(t);
  const fake = fakeTailscale(dir);
  let port = 0;
  fake.set({ stdout: '{}' });
  const s = await startServer(t, {
    platform: { queryServe: currentPlatform().queryServe },
    server: { tailscaleCommand: fake.command, funnelTimeoutMs: 1500 },
  });
  port = s.port;
  const { cookie } = await s.pair();
  const admin = await connectTestAdmin(s);
  t.after(() => admin.close());
  const allBlocked = async (what: string) => {
    for (const path of ['/', '/api/snapshot', '/api/watchlist']) assert.equal((await request(port, { path, headers: { Cookie: cookie } })).status, 503, `${what} ${path}`);
    assert.equal((await request(port, { method: 'POST', path: '/api/pair', body: '{"code":"ZZZZZZZZ"}' })).status, 503, `${what} 配對`);
    assert.equal((await wsConnect(port, { headers: { Cookie: cookie } })).status, 503, `${what} WebSocket`);
  };
  const scenarios: [string, { stdout?: string; code?: number; sleepMs?: number }, RegExp][] = [
    ['Funnel', { stdout: serveJson(port, { AllowFunnel: { [HOST]: true } }) }, /Funnel/],
    ['TCP 轉送', { stdout: JSON.stringify({ TCP: { '443': { TCPForward: `127.0.0.1:${port}` } } }) }, /TCP 轉送/],
    ['逾時', { stdout: serveJson(port), sleepMs: 5000 }, /逾時/],
    ['看不懂', { stdout: 'garbage' }, /看不懂/],
    ['別的服務', { stdout: JSON.stringify({ TCP: { '443': { HTTPS: true } }, ...web({ '/': { Proxy: 'http://127.0.0.1:3000' } }) }) }, /別的服務/],
  ];
  assert.equal((await s.funnel.check()).mode, 'none', '一開始沒有轉送');
  for (const [what, response, reason] of scenarios) {
    fake.set({ stdout: serveJson(port) });
    assert.equal((await s.funnel.check()).serving, true, `${what} 之前照常`);
    assert.equal((await request(port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
    const ws = await wsConnect(port, { headers: { Cookie: cookie } });
    assert.equal(ws.status, 101);
    await ws.waitFor((m) => m.type === 'hello');
    fake.set(response);
    await s.funnel.check();
    const closedAt = Date.now();
    const code = await ws.waitClosed(`${what}：開著的 WebSocket 被關掉`);
    assert.ok(Date.now() - closedAt < 1000, `${what}：1 秒內關掉`);
    assert.equal(code, 1013, what);
    await allBlocked(what);
    assert.match(String((await admin.call('status') as Record<string, unknown>).funnel), reason, what);
  }
  // 指令失敗（結束代碼不是 0）：連續兩次照常，第三次擋。
  fake.set({ stdout: serveJson(port) });
  await s.funnel.check();
  fake.set({ code: 1 });
  await s.funnel.check();
  await s.funnel.check();
  assert.equal((await request(port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
  await s.funnel.check();
  await allBlocked('連續失敗');
  // 每 30 秒自己查一次（手動的計時器）：恢復照常。
  fake.set({ stdout: serveJson(port) });
  await s.advance(30_000);
  assert.ok(await until(() => s.funnel.state.serving), '下一次定時的檢查恢復照常');
});

test('4-2 找不到 tailscale 指令：只開模擬行情時照常、狀態寫出來；有真的來源開著時 503', async (t) => {
  const missing = [join(tempDir(t), 'no-such-tailscale')];
  const sim = await startServer(t, { platform: { queryServe: currentPlatform().queryServe }, server: { tailscaleCommand: missing } });
  assert.deepEqual({ serving: sim.funnel.state.serving, mode: sim.funnel.state.mode }, { serving: true, mode: 'no-tailscale' });
  const { cookie } = await sim.pair();
  assert.equal((await request(sim.port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
  const simAdmin = await connectTestAdmin(sim);
  t.after(() => simAdmin.close());
  assert.equal((await simAdmin.call('status') as Record<string, unknown>).funnel, '沒有 Tailscale');

  const real = await startServer(t, { realSource: true, platform: { queryServe: currentPlatform().queryServe }, server: { tailscaleCommand: missing } });
  assert.equal(real.funnel.state.serving, false);
  assert.equal((await request(real.port, { path: '/' })).status, 503);
  assert.equal((await request(real.port, { method: 'POST', path: '/api/pair', body: '{}' })).status, 503);
  const realAdmin = await connectTestAdmin(real);
  t.after(() => realAdmin.close());
  assert.match(String((await realAdmin.call('status') as Record<string, unknown>).funnel), /找不到 Tailscale/);
});

test('骨架回顧 S5：給了 --serve-status-dir 時從那裡讀系統排程的結果；沒給、伺服器的資料夾裡又有排程寫的檔，doctor 說要跑 -Update', async (t) => {
  const statusDir = tempDir(t);
  const asked: (string | undefined)[] = [];
  const queryServe: Platform['queryServe'] = async (options) => { asked.push(options.dataDir); return { kind: 'missing' }; };
  const moved = await startServer(t, { platform: { queryServe }, server: { serveStatusDir: statusDir } });
  assert.ok(asked.length > 0 && asked.every((dir) => dir === statusDir), '讀 --serve-status-dir，不讀伺服器的資料夾');
  writeFileSync(join(moved.dir, SERVE_STATUS_FILE), '{}');
  const movedAdmin = await connectTestAdmin(moved);
  t.after(() => movedAdmin.close());
  const place = (checks: unknown) => (checks as { name: string; ok: boolean; detail: string }[]).find((c) => c.name.startsWith('Tailscale 排程的結果'));
  assert.equal(place(await movedAdmin.call('doctor'))?.ok, true, '舊的檔留著也沒關係：伺服器不讀');

  asked.length = 0;
  const old = await startServer(t, { platform: { queryServe } });
  assert.ok(asked.length > 0 && asked.every((dir) => dir === old.dir), '沒給：照舊讀伺服器的資料夾');
  const oldAdmin = await connectTestAdmin(old);
  t.after(() => oldAdmin.close());
  assert.equal(place(await oldAdmin.call('doctor'))?.ok, true, '沒有系統排程的檔：通過');
  writeFileSync(join(old.dir, SERVE_STATUS_FILE), '{}');
  assert.equal(place(await oldAdmin.call('doctor'))?.ok, false, '只有成功時的檔也算');
  rmSync(join(old.dir, SERVE_STATUS_FILE));
  writeFileSync(join(old.dir, SERVE_ERROR_FILE), 'x');
  const flagged = place(await oldAdmin.call('doctor'));
  assert.equal(flagged?.ok, false);
  assert.match(flagged?.detail ?? '', /-Update/);
  assert.ok(!(flagged?.detail ?? '').includes(old.dir), '不印路徑');
});
