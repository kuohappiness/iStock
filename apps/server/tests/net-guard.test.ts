// 第 4 段 4a 第 1、3 點：每個請求先過同一道檢查（Funnel 的標頭、Host、Origin 與 Sec-Fetch-Site、裝置的鑰匙），
// 回應都帶安全標頭，大小有上限。對真的伺服器（runServer）用真的 127.0.0.1 連線測。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request, startServer, wsConnect } from './server-harness.ts';
import { connectAdmin } from '../src/admin/client.ts';
import { SECURITY_HEADERS } from '../src/net/http.ts';

const KEYED = [
  ['GET', '/api/bars?instrument=SIM:0001&interval=1m'],
  ['GET', '/api/snapshot'],
  ['GET', '/api/snapshot/SIM:0001'],
  ['GET', '/api/watchlist'],
  ['GET', '/api/actions?instrument=SIM:0001'],
  ['GET', '/api/push/key'],
  ['GET', '/api/instruments'],
  ['POST', '/api/push/test'],
  ['POST', '/api/push/subscribe'],
  ['POST', '/api/push/unsubscribe'],
  ['GET', '/api/perf'],
  ['POST', '/api/perf'],
  ['GET', '/no-such-path'],
  ['GET', '/assets/../api/snapshot'],
] as const;

const securityHeaders = (headers: Record<string, string | string[] | undefined>) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(headers[name.toLowerCase()], value, name);
};

test('4-1 沒有鑰匙：要鑰匙的每一列與不存在的路徑都是 401，WebSocket 握手被拒；外殼與配對照常、沒有資料', async (t) => {
  const s = await startServer(t);
  for (const [method, path] of KEYED) {
    const res = await request(s.port, { method, path });
    assert.equal(res.status, 401, `${method} ${path}`);
    assert.equal(res.body.toString(), '401\n', '不透露路徑存不存在');
  }
  // 錯的鑰匙、格式不對的 cookie、兩個 cookie 也一樣。
  for (const cookie of ['__Host-istock=' + 'A'.repeat(43), '__Host-istock=short', 'istock=' + 'A'.repeat(43), `__Host-istock=${'A'.repeat(43)}; __Host-istock=${'B'.repeat(43)}`]) {
    assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 401, cookie);
  }
  const ws = await wsConnect(s.port);
  assert.equal(ws.status, 401);
  for (const path of ['/', '/pair', '/manifest.webmanifest', '/sw.js']) {
    const res = await request(s.port, { path });
    assert.ok(res.status === 200 || res.status === 404, path);
    assert.ok(!/SIM:\d{4}/.test(res.body.toString()), `${path} 沒有資料`);
  }
  const shell = await request(s.port, { path: '/' });
  assert.equal(shell.status, 200);
  assert.match(String(shell.headers['content-type']), /text\/html/);
  // 配對：錯的碼是 400，不是 401。
  const pair = await request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'ZZZZZZZZ' }) });
  assert.equal(pair.status, 400);
  assert.equal(pair.headers['set-cookie'], undefined);
});

test('4-1 有鑰匙：要鑰匙的路徑進得去，不存在的是 404', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request(s.port, { path: '/api/watchlist', headers: { Cookie: cookie } })).status, 200);
  assert.equal((await request(s.port, { path: '/no-such-path', headers: { Cookie: cookie } })).status, 404);
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  assert.equal(ws.status, 101);
  const hello = await ws.waitFor((m) => m.type === 'hello');
  assert.equal(hello.protocol, 0);
  assert.equal(hello.tradingDay, '2026-12-01');
  assert.equal(hello.now, s.clock.now());
  ws.close();
});

test('4-2 帶著 Tailscale-Funnel-Request（任何值）：鑰匙有效也一樣，HTTP 與 WebSocket 都是 403', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  for (const value of ['?1', '', '0', 'false']) {
    for (const path of ['/', '/api/snapshot', '/no-such-path']) {
      assert.equal((await request(s.port, { path, headers: { Cookie: cookie, 'Tailscale-Funnel-Request': value } })).status, 403, `${path} ${value}`);
    }
    assert.equal((await request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Tailscale-Funnel-Request': value }, body: '{}' })).status, 403);
    const ws = await wsConnect(s.port, { headers: { Cookie: cookie, 'Tailscale-Funnel-Request': value } });
    assert.equal(ws.status, 403);
  }
});

test('4-3 Host 不在清單是 421；WebSocket 的 Origin 沒帶、null、別的網站都拒絕', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  for (const host of ['evil.example', `127.0.0.1:${s.port + 1}`, '127.0.0.1', 'example-host.example.ts.net']) { // leak-ok: 自編的測試主機名稱
    assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Host: host, Cookie: cookie } })).status, 421, host);
    assert.equal((await request(s.port, { path: '/', headers: { Host: host } })).status, 421, host);
  }
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Host: `localhost:${s.port}`, Cookie: cookie } })).status, 200);
  for (const origin of [undefined, 'null', 'https://evil.example', `http://127.0.0.1:${s.port + 1}`, `https://127.0.0.1:${s.port}`]) {
    const ws = await wsConnect(s.port, { headers: { Cookie: cookie, Origin: origin } });
    assert.equal(ws.status, 403, String(origin));
  }
  const ok = await wsConnect(s.port, { headers: { Cookie: cookie, Origin: `http://localhost:${s.port}` } });
  assert.equal(ok.status, 101);
  ok.close();
});

test('4-3 不是 GET、帶著別的網站的 Origin 是 403；Sec-Fetch-Site 是 cross-site、same-site 時要鑰匙的路徑是 403，其餘進到鑰匙的檢查', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const post = (headers: Record<string, string>) => request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"code":"ZZZZZZZZ"}' });
  assert.equal((await post({ Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post({ Origin: 'null' })).status, 403);
  assert.equal((await post({ Origin: s.origin })).status, 400, '同源的進到配對');
  assert.equal((await post({})).status, 400, '沒帶 Origin 的進到配對');
  assert.equal((await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: cookie, Origin: 'https://evil.example' }, body: '{}' })).status, 403);
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie, 'Sec-Fetch-Site': site } })).status, 403, site);
    assert.equal((await request(s.port, { path: '/no-such-path', headers: { 'Sec-Fetch-Site': site } })).status, 403, site);
    assert.equal((await post({ 'Sec-Fetch-Site': site })).status, 403, site);
    assert.equal((await request(s.port, { path: '/', headers: { 'Sec-Fetch-Site': site } })).status, 200, `${site} 的外殼`);
    const ws = await wsConnect(s.port, { headers: { Cookie: cookie, 'Sec-Fetch-Site': site } });
    assert.equal(ws.status, 403, `${site} 的 WebSocket`);
  }
  for (const site of ['same-origin', 'none', undefined]) {
    const headers: Record<string, string> = site ? { 'Sec-Fetch-Site': site } : {};
    assert.equal((await request(s.port, { path: '/api/snapshot', headers })).status, 401, `${site} 沒鑰匙`);
    assert.equal((await request(s.port, { path: '/api/snapshot', headers: { ...headers, Cookie: cookie } })).status, 200, `${site} 有鑰匙`);
  }
});

test('4-3 檢查的順序固定：Funnel 的標頭 → Host → Origin → 鑰匙', async (t) => {
  const s = await startServer(t);
  const all = { 'Tailscale-Funnel-Request': '?1', Host: 'evil.example', 'Sec-Fetch-Site': 'cross-site' };
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: all })).status, 403);
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { Host: 'evil.example', 'Sec-Fetch-Site': 'cross-site' } })).status, 421);
  assert.equal((await request(s.port, { path: '/api/snapshot', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await request(s.port, { path: '/api/snapshot' })).status, 401);
});

test('4-11 上限：超過 1 KB 的 POST /api/pair 回 413（宣告的長度、或實際送的）', async (t) => {
  const s = await startServer(t);
  const big = JSON.stringify({ code: 'A'.repeat(2000) });
  assert.equal((await request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json' }, body: big })).status, 413);
  // 分段送、沒有宣告長度。
  const chunked = await new Promise<number>((resolve, reject) => {
    const r = httpRequest({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/pair', headers: { Host: s.host, 'Transfer-Encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    r.on('error', reject);
    for (let i = 0; i < 4; i++) r.write('x'.repeat(400));
    r.end();
  });
  assert.equal(chunked, 413);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'A'.repeat(900) }) })).status, 400, '1 KB 以內照常');
});

test('4-12 外殼與資料的回應都帶三個安全標頭；資料與錯誤的回應帶 no-store', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const shell = await request(s.port, { path: '/' });
  securityHeaders(shell.headers);
  assert.match(String(shell.headers['content-security-policy']), /default-src 'self'/);
  assert.match(String(shell.headers['content-security-policy']), /connect-src 'self'/);
  assert.doesNotMatch(String(shell.headers['content-security-policy']), /unsafe-inline/);
  for (const path of ['/api/snapshot', '/api/watchlist', '/api/bars?instrument=SIM:0001&interval=1m', '/no-such-path']) {
    const res = await request(s.port, { path, headers: { Cookie: cookie } });
    securityHeaders(res.headers);
    assert.equal(res.headers['cache-control'], 'no-store', path);
  }
  for (const res of [await request(s.port, { path: '/api/snapshot' }), await request(s.port, { path: '/', headers: { Host: 'evil.example' } })]) {
    securityHeaders(res.headers);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(ws.headers[name.toLowerCase()], value);
  ws.close();
});

test('4-14 私人網路的網址：沒設定時用那個網址連進來是 421、狀態有提示；設定之後照常，清掉又是 421', async (t) => {
  const s = await startServer(t);
  const { cookie } = await s.pair();
  const privateHost = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
  const via = (host: string) => request(s.port, { path: '/api/snapshot', headers: { Host: host, Cookie: cookie } });
  assert.equal((await via(privateHost)).status, 421);
  const admin = await connectAdmin(s.admin.endpoint, Buffer.from(readFileSync(s.admin.keyFile, 'utf8'), 'hex'));
  t.after(() => admin.close());
  assert.match(String((await admin.call('status') as Record<string, unknown>).privateHost), /還沒設定.*set-host/);
  await assert.rejects(admin.call('set-host', { host: 'https://example-host.example.ts.net/' }), /格式不對/); // leak-ok: 自編的測試主機名稱
  await admin.call('set-host', { host: privateHost });
  assert.equal((await via(privateHost)).status, 200);
  assert.equal((await via(`${privateHost}:443`)).status, 200);
  assert.equal((await request(s.port, { method: 'POST', path: '/api/pair', headers: { Host: privateHost, Origin: `https://${privateHost}` }, body: '{}' })).status, 400, '私人網址的 Origin 進到配對');
  const ws = await wsConnect(s.port, { headers: { Host: privateHost, Origin: `https://${privateHost}`, Cookie: cookie } });
  assert.equal(ws.status, 101);
  ws.close();
  assert.equal((await admin.call('status') as Record<string, unknown>).privateHost, '已設定');
  await admin.call('clear-host');
  assert.equal((await via(privateHost)).status, 421);
});
