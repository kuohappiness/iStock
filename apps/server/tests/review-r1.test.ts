// 第 4 段第一輪審查 R1-S10：改壞之後沒有測試失敗的地方，各補一個（配對碼、cookie、Host、Funnel、WebSocket、斷線時退掉需求）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { connectAdmin } from '../src/admin/client.ts';
import { createFunnelGuard } from '../src/net/funnel.ts';
import type { ServeQuery } from '../src/net/funnel.ts';
import { at, request, serveJson, startServer, until, wsConnect } from './server-harness.ts';

const PORT = 8700;

test('配對碼：產生新的碼時錯誤次數歸零（舊的碼錯了 4 次，新的碼錯 4 次照樣能用）', async (t) => {
  const s = await startServer(t);
  const pair = (code: string) => request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  s.devices.createPairingCode();
  for (let i = 0; i < 4; i++) await pair('ZZZZZZZZ');
  const fresh = s.devices.createPairingCode();
  const wrong = fresh.code.startsWith('Z') ? 'YYYYYYYY' : 'ZZZZZZZZ';
  for (let i = 0; i < 4; i++) assert.equal((await pair(wrong)).status, 400);
  assert.equal((await pair(fresh.code)).status, 200);
});

test('cookie：同名的有兩個時一律不收（其中一個是對的鑰匙也一樣）', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const other = `__Host-istock=${'A'.repeat(43)}`;
  for (const header of [`${cookie}; ${other}`, `${other}; ${cookie}`]) {
    assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: header } })).status, 401, header.slice(0, 20));
  }
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
});

test('Host：私人網路的網址大小寫不同也認得', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const admin = await connectAdmin(s.admin.endpoint, Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex'));
  t.after(() => admin.close());
  const host = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
  await admin.call('set-host', { host });
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Host: host.toUpperCase(), Cookie: cookie } })).status, 200);
});

test('Funnel 的檢查：查成功一次，失敗的次數就歸零', async () => {
  let next: ServeQuery = { kind: 'ok', stdout: serveJson(PORT) };
  const guard = createFunnelGuard({ query: async () => next, port: () => PORT, realSource: () => true, systemNow: () => 1 });
  await guard.check();
  for (const round of [1, 2, 3]) {
    next = { kind: 'failed' };
    assert.equal((await guard.check()).serving, true, `第 ${round} 輪的第 1 次失敗`);
    assert.equal((await guard.check()).serving, true, `第 ${round} 輪的第 2 次失敗`);
    next = { kind: 'ok', stdout: serveJson(PORT) };
    assert.equal((await guard.check()).serving, true);
  }
});

test('WebSocket：握手的版本不是 13、key 格式不對都不升級；框帶 RSV 位元用 1002 關掉', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  for (const headers of [{ 'Sec-WebSocket-Version': '12' }, { 'Sec-WebSocket-Key': 'short' }, { 'Sec-WebSocket-Key': undefined }]) {
    const ws = await wsConnect(s.port, { headers: { Cookie: cookie, ...headers } });
    assert.notEqual(ws.status, 101, JSON.stringify(headers));
    ws.close();
  }
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  await ws.waitFor((m) => m.type === 'hello');
  // 自己組一個有遮罩、FIN、文字、RSV1 的框。
  const payload = Buffer.from('{}');
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
  ws.socket.write(Buffer.concat([Buffer.from([0x80 | 0x40 | 0x1, 0x80 | payload.length]), mask, body]));
  assert.equal(await ws.waitClosed('帶 RSV 位元的框'), 1002);
});

test('斷線時退掉那條連線向核心要的資料（不佔住來源的訂閱額度）', async (t) => {
  const s = await startServer(t, { start: at('09:30:00') });
  const { cookie } = await s.pair();
  const demanded: string[] = [];
  const removed: string[] = [];
  const setDemand = s.core.setDemand.bind(s.core);
  const removeDevice = s.core.removeDevice.bind(s.core);
  s.core.setDemand = (device, purpose, instruments) => { if (instruments.length > 0) demanded.push(device); setDemand(device, purpose, instruments); };
  s.core.removeDevice = (device) => { removed.push(device); removeDevice(device); };
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  await ws.waitFor((m) => m.type === 'hello');
  ws.send({ type: 'subscribe', purpose: 'viewing', instruments: [s.sim.market.instruments[4]!.id] });
  assert.ok(await until(() => demanded.length > 0));
  ws.close();
  await ws.waitClosed('裝置關掉連線');
  assert.ok(await until(() => removed.includes(demanded[0]!)), '斷線後那條連線的需求退掉');
});
