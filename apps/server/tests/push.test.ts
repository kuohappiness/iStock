// 第 4 段 4b 第 1 點：推播的端點只收已知推播服務的 HTTPS 網址、送的時候不跟著轉址走；撤銷的裝置排著的通知不送。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createECDH, randomBytes, verify } from 'node:crypto';
import { createPushService, isPushEndpoint, PUSH_TTL_SECONDS } from '../src/net/push.ts';
import { newVapidPrivate, vapidKeysFromPrivate, webPushTransport } from '../src/net/webpush.ts';
import type { PushTransport } from '../src/net/push.ts';
import type { PushSubscriptionRecord } from '../src/storage/userdata-db.ts';
import { request, startServer } from './server-harness.ts';

const KEYS = { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) };

test('4-15 端點：只收 Apple、Google、Mozilla、Microsoft 的推播網域的 HTTPS 網址', () => {
  for (const ok of [
    'https://web.push.apple.com/QAbc', 'https://api.push.apple.com/x', 'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc',
  ]) assert.ok(isPushEndpoint(ok), ok);
  // 帶帳密的網址用 URL 組，原始碼裡不出現像信箱的字串。
  const withLogin = (href: string) => { const u = new URL(href); u.username = 'user'; u.password = 'pass'; return u.href; };
  for (const bad of [
    'http://web.push.apple.com/QAbc', 'https://evil.example/push', 'https://push.apple.com.evil.example/x', 'https://evilpush.apple.com/x',
    withLogin('https://web.push.apple.com/x'), 'https://web.push.apple.com:8443/x', 'https://127.0.0.1/x', 'https://[::1]/x',
    'https://192.168.1.10/x', 'ftp://web.push.apple.com/x', 'not a url', '', `https://web.push.apple.com/${'a'.repeat(2100)}`, // leak-ok: 測試要拒絕的私人 IP
  ]) assert.ok(!isPushEndpoint(bad), bad);
  assert.ok(!isPushEndpoint(42));
});

test('4-15 不在已知推播網域的、http:// 的訂閱被拒絕，伺服器沒有對它送出任何請求，也沒存', async (t) => {
  let hits = 0;
  const target = createServer((_req, res) => { hits++; res.end(); });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => target.close(() => resolve())));
  const port = (target.address() as AddressInfo).port;
  const s = await startServer(t);
  const { cookie, deviceId } = await s.pair();
  for (const endpoint of [`http://127.0.0.1:${port}/push`, `https://127.0.0.1:${port}/push`, 'https://evil.example/push', 'http://web.push.apple.com/x']) {
    const res = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint, keys: KEYS }) });
    assert.equal(res.status, 400, endpoint);
    assert.deepEqual(JSON.parse(res.body.toString()), { ok: false, code: 'badEndpoint' });
  }
  for (const keys of [{}, { p256dh: 'B'.repeat(10), auth: KEYS.auth }, { p256dh: KEYS.p256dh, auth: 'C' }, { p256dh: '!'.repeat(87), auth: KEYS.auth }]) {
    const res = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/x', keys }) });
    assert.equal(res.status, 400);
  }
  const big = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/x', keys: KEYS, pad: 'x'.repeat(5000) }) });
  assert.equal(big.status, 413);
  assert.deepEqual(await s.storage.pushSubscriptions(deviceId), []);
  assert.equal(hits, 0);
  // 合法的存起來；只能取消自己的。
  const ok = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/mine', keys: KEYS }) });
  assert.equal(ok.status, 200);
  const other = await s.pair();
  const steal = await request(s.port, { method: 'POST', path: '/api/push/unsubscribe', headers: { Cookie: other.cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/mine' }) });
  assert.deepEqual(JSON.parse(steal.body.toString()), { ok: false });
  assert.equal((await s.storage.pushSubscriptions(deviceId)).length, 1);
  const mine = await request(s.port, { method: 'POST', path: '/api/push/unsubscribe', headers: { Cookie: cookie }, body: JSON.stringify({ endpoint: 'https://web.push.apple.com/mine' }) });
  assert.deepEqual(JSON.parse(mine.body.toString()), { ok: true });
  assert.equal(hits, 0);
});

test('4-15 送的時候不跟著轉址走：回 3xx 就當失敗（轉去的地方沒有收到請求）；404、410 是訂閱沒了；帶 60 秒的 TTL', async (t) => {
  let redirected = 0;
  const seen: { path: string; ttl: string | undefined; auth: string | undefined; encoding: string | undefined }[] = [];
  const target = createServer((req, res) => {
    seen.push({ path: req.url ?? '', ttl: req.headers.ttl as string | undefined, auth: req.headers.authorization, encoding: req.headers['content-encoding'] as string | undefined });
    if (req.url === '/redirect') { res.writeHead(307, { Location: '/landed' }); res.end(); return; }
    if (req.url === '/landed') { redirected++; res.end(); return; }
    if (req.url === '/gone') { res.writeHead(410); res.end(); return; }
    res.writeHead(201); res.end();
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => target.close(() => resolve())));
  const port = (target.address() as AddressInfo).port;
  // 端點是推播網域，但 fetch 換成連本機的假推播服務（只換掉連線的目的地）。
  const local: typeof fetch = (input, init) => fetch(String(input).replace('https://web.push.apple.com', `http://127.0.0.1:${port}`), init);
  const keys = vapidKeysFromPrivate(Buffer.from(newVapidPrivate(), 'base64url'));
  const send = webPushTransport({ keys, fetchImpl: local, nowSeconds: () => 1_800_000_000 });
  // 瀏覽器那邊的訂閱金鑰（P-256 公鑰與 16 個位元組的 auth）：測試裡現產生。
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const sub = (path: string): PushSubscriptionRecord => ({ deviceId: 'd', endpoint: `https://web.push.apple.com${path}`, p256dh: ua.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url'), createdAt: 0 });
  assert.equal(await send(sub('/redirect'), new Uint8Array(1)), 'redirect');
  assert.equal(redirected, 0, '沒有跟著轉址');
  assert.equal(await send(sub('/gone'), new Uint8Array(1)), 'gone');
  assert.equal(await send(sub('/ok'), new Uint8Array(1)), 'sent');
  assert.equal(await send({ ...sub('/ok'), endpoint: `http://127.0.0.1:${port}/ok` }, new Uint8Array(1)), 'failed', '存進來之後才變成不合法的端點也不送');
  assert.equal(await send({ ...sub('/ok'), p256dh: KEYS.p256dh }, new Uint8Array(1)), 'failed', '訂閱的金鑰壞了：加密失敗、不送');
  assert.deepEqual(seen.map((s) => s.path), ['/redirect', '/gone', '/ok']);
  assert.ok(seen.every((s) => s.ttl === String(PUSH_TTL_SECONDS)));
  assert.ok(seen.every((s) => s.encoding === 'aes128gcm'));
  // VAPID（RFC 8292）：JWT 用伺服器的公鑰驗得過；aud 是推播服務的來源，exp 是 12 小時後，sub 是 repo 的網址。
  const auth = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(seen[2]!.auth ?? '');
  assert.ok(auth, '有 VAPID 的標頭');
  assert.equal(auth[4], keys.publicKey.toString('base64url'));
  const claims = JSON.parse(Buffer.from(auth[2]!, 'base64url').toString()) as { aud: string; exp: number; sub: string };
  assert.deepEqual(claims, { aud: 'https://web.push.apple.com', exp: 1_800_000_000 + 12 * 3600, sub: 'https://github.com/kuohappiness/iStock' });
  assert.ok(verify('sha256', Buffer.from(`${auth[1]}.${auth[2]}`), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(auth[3]!, 'base64url')));
});

test('4-5 撤銷的裝置：排著的通知取消、沒有送出；轉址與 410 的訂閱刪掉；其他裝置照送', async () => {
  const subs: PushSubscriptionRecord[] = [
    { deviceId: 'a', endpoint: 'https://web.push.apple.com/a', p256dh: KEYS.p256dh, auth: KEYS.auth, createdAt: 0 },
    { deviceId: 'b', endpoint: 'https://web.push.apple.com/b', p256dh: KEYS.p256dh, auth: KEYS.auth, createdAt: 0 },
    { deviceId: 'c', endpoint: 'https://web.push.apple.com/c', p256dh: KEYS.p256dh, auth: KEYS.auth, createdAt: 0 },
  ];
  const deleted: string[] = [];
  const sent: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const transport: PushTransport = async (subscription) => {
    await gate;
    sent.push(subscription.deviceId);
    return subscription.deviceId === 'c' ? 'redirect' : 'sent';
  };
  const service = createPushService({
    storage: {
      pushSubscriptions: async (id?: string) => subs.filter((s) => id === undefined || s.deviceId === id),
      deletePushSubscription: async (endpoint: string) => { deleted.push(endpoint); return true; },
      savePushSubscription: async () => true,
    },
    transport,
    systemNow: () => 0,
  });
  const job = (deviceId: string) => ({ deviceId, payload: new Uint8Array(1) });
  service.enqueue([job('b'), job('a'), job('a'), job('b'), job('c')]);
  assert.equal(service.queued, 4, '第一則已經在送');
  service.cancelDevices(['a']);
  assert.equal(service.queued, 2);
  release();
  await service.idle();
  assert.deepEqual(sent, ['b', 'b', 'c']);
  assert.deepEqual(deleted, ['https://web.push.apple.com/c']);
});

test('4-5 正在送的那一則：查訂閱的時候那台被撤銷，就不送（R1-S10）', async () => {
  const subs: PushSubscriptionRecord[] = [{ deviceId: 'a', endpoint: 'https://web.push.apple.com/a', p256dh: KEYS.p256dh, auth: KEYS.auth, createdAt: 0 }];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const sent: string[] = [];
  const service = createPushService({
    storage: {
      pushSubscriptions: async (id?: string) => { await gate; return subs.filter((s) => id === undefined || s.deviceId === id); },
      deletePushSubscription: async () => true,
      savePushSubscription: async () => true,
    },
    transport: async (subscription) => { sent.push(subscription.deviceId); return 'sent'; },
    systemNow: () => 0,
  });
  service.enqueue([{ deviceId: 'a', payload: new Uint8Array(1) }]);
  assert.equal(service.queued, 0, '已經拿出來在送');
  service.cancelDevices(['a']);
  release();
  await service.idle();
  assert.deepEqual(sent, []);
});
