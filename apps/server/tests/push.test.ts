// 第 4 段 4b 第 1 點：推播的端點只收已知推播服務的 HTTPS 網址、送的時候不跟著轉址走；撤銷的裝置排著的通知不送。
// 第一批 4b 第 3 點（B1-4-6、B1-4-7）：每台各自送、不排隊；提醒排在一般通知前面；送不出去的重送；撤銷後不再開新的請求。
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
    if (req.url === '/bad') { res.writeHead(400); res.end(); return; }
    if (req.url === '/busy') { res.writeHead(429); res.end(); return; }
    if (req.url === '/down') { res.writeHead(503); res.end(); return; }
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
  // 推播服務明白不收的（4xx）不重送；忙（429）、出錯（5xx）的可以再試（第一批 4b 第 3 點）。
  assert.equal(await send(sub('/bad'), new Uint8Array(1)), 'rejected');
  assert.equal(await send(sub('/busy'), new Uint8Array(1)), 'failed');
  assert.equal(await send(sub('/down'), new Uint8Array(1)), 'failed');
  assert.equal(await send({ ...sub('/ok'), endpoint: `http://127.0.0.1:${port}/ok` }, new Uint8Array(1)), 'rejected', '存進來之後才變成不合法的端點也不送');
  assert.equal(await send({ ...sub('/ok'), p256dh: KEYS.p256dh }, new Uint8Array(1)), 'rejected', '訂閱的金鑰壞了：加密失敗、不送');
  assert.deepEqual(seen.map((s) => s.path), ['/redirect', '/gone', '/ok', '/bad', '/busy', '/down']);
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
  assert.equal(service.inFlight, 3, '三台各送第一則（不同裝置同時送）');
  assert.equal(service.queued, 2);
  service.cancelDevices(['a']);
  assert.equal(service.queued, 1, 'a 排著的那一則拿掉');
  release();
  await service.idle();
  // a 的第一則還在查訂閱、沒交給推播服務：也不送（已經交出去的才擋不住）；排著的第二則沒送。
  assert.deepEqual([...sent].sort(), ['b', 'b', 'c']);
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

/** 可控制的計時器與時鐘（毫秒前進；systemNow 是微秒）。 */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => { const id = ++seq; pending.set(id, { at: now + ms, fn }); return id; },
      clearTimeout: (handle: unknown) => { pending.delete(handle as number); },
    },
    systemNow: () => now * 1000,
    get nowMs() { return now; },
    get pending() { return pending.size; },
    /** 往前走 ms，到時間的照順序跑（每跑一個讓非同步的做完）。 */
    async advance(ms: number) {
      await flush();
      const end = now + ms;
      for (;;) {
        const next = [...pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        pending.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

const subsOf = (...ids: string[]): PushSubscriptionRecord[] => ids.map((deviceId) => ({ deviceId, endpoint: `https://web.push.apple.com/${deviceId}`, p256dh: KEYS.p256dh, auth: KEYS.auth, createdAt: 0 }));
const storageOf = (subs: PushSubscriptionRecord[]) => ({
  pushSubscriptions: async (id?: string) => subs.filter((s) => id === undefined || s.deviceId === id),
  deletePushSubscription: async () => true,
  savePushSubscription: async () => true,
});
const text = (s: string) => new TextEncoder().encode(s);
const decode = (payload: Uint8Array) => new TextDecoder().decode(payload);

test('B1-4-6 推播不排隊：一台的推播服務一直不回，另一台照樣先收到；同一台的提醒排在一般通知前面', async () => {
  const clock = fakeTimers();
  const got: string[] = [];
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
  let releaseBusy!: () => void;
  const busy = new Promise<void>((resolve) => { releaseBusy = resolve; });
  const service = createPushService({
    storage: storageOf(subsOf('slow', 'fast', 'busy')),
    transport: async (subscription, payload) => {
      if (subscription.deviceId === 'slow') { await slow; return 'failed'; } // 一直不回（逾時之前）
      if (subscription.deviceId === 'busy' && decode(payload) === 'first') await busy;
      got.push(`${subscription.deviceId}:${decode(payload)}`);
      return 'sent';
    },
    systemNow: clock.systemNow,
    timers: clock.timers,
  });
  const results: Record<string, boolean> = {};
  const done = (key: string) => (r: { sent: boolean }) => { results[key] = r.sent; };
  service.enqueue([
    { deviceId: 'slow', payload: text('alert'), priority: 'alert', done: done('slow') },
    { deviceId: 'fast', payload: text('alert'), priority: 'alert', done: done('fast') },
  ]);
  await flush();
  assert.deepEqual(got, ['fast:alert'], 'slow 還沒回，fast 已經收到');
  assert.equal(results.fast, true);
  assert.equal(results.slow, undefined);
  // 同一台：正在送一則一般通知時，排進來的一般通知與提醒，提醒先送。
  service.enqueue([{ deviceId: 'busy', payload: text('first') }]);
  service.enqueue([{ deviceId: 'busy', payload: text('normal') }]);
  service.enqueue([{ deviceId: 'busy', payload: text('alert'), priority: 'alert' }]);
  await flush();
  releaseBusy();
  releaseSlow();
  await service.idle();
  assert.deepEqual(got.filter((g) => g.startsWith('busy')), ['busy:first', 'busy:alert', 'busy:normal']);
  assert.equal(results.slow, false, '沒有期限的不重送');
});

test('B1-4-6 同時送最多 4 台：第 5 台等前面的有一台送完', async () => {
  const gates = new Map<string, () => void>();
  const started: string[] = [];
  const service = createPushService({
    storage: storageOf(subsOf('a', 'b', 'c', 'd', 'e')),
    transport: (subscription) => new Promise((resolve) => { started.push(subscription.deviceId); gates.set(subscription.deviceId, () => resolve('sent')); }),
    systemNow: () => 0,
  });
  service.enqueue(['a', 'b', 'c', 'd', 'e'].map((deviceId) => ({ deviceId, payload: text('x') })));
  await flush();
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
  gates.get('b')!();
  await flush();
  assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e']);
  for (const id of ['a', 'c', 'd', 'e']) gates.get(id)!();
  await service.idle();
});

test('B1-4-6 送不出去的照 5、10、20、40 秒、之後每 40 秒重送，到期限停、記成沒送到；明白拒絕的不重送', async () => {
  const clock = fakeTimers();
  const attempts: number[] = [];
  const service = createPushService({
    storage: storageOf(subsOf('a', 'r')),
    transport: async (subscription) => { if (subscription.deviceId === 'r') return 'rejected'; attempts.push(clock.nowMs / 1000); return 'failed'; },
    systemNow: clock.systemNow,
    timers: clock.timers,
  });
  let result: { sent: boolean; attempts: number } | undefined;
  let rejected: { sent: boolean; attempts: number } | undefined;
  service.enqueue([
    { deviceId: 'a', payload: text('x'), priority: 'alert', retryUntil: 300 * 1_000_000, done: (r) => { result = r; } },
    { deviceId: 'r', payload: text('x'), priority: 'alert', retryUntil: 300 * 1_000_000, done: (r) => { rejected = r; } },
  ]);
  await flush();
  assert.deepEqual(rejected, { sent: false, attempts: 1 });
  await clock.advance(400_000);
  assert.deepEqual(attempts, [0, 5, 15, 35, 75, 115, 155, 195, 235, 275]);
  assert.deepEqual(result, { sent: false, attempts: 10 });
  assert.equal(clock.pending, 0, '沒有留著的計時器');
});

test('B1-4-6 重送途中送到了：記成已送，帶送到那一次的時間', async () => {
  const clock = fakeTimers();
  let calls = 0;
  const service = createPushService({
    storage: storageOf(subsOf('a')),
    transport: async () => (++calls < 3 ? 'failed' : 'sent'),
    systemNow: clock.systemNow,
    timers: clock.timers,
  });
  let result: { sent: boolean; attempts: number; handedAt?: number } | undefined;
  service.enqueue([{ deviceId: 'a', payload: text('x'), retryUntil: 300 * 1_000_000, done: (r) => { result = r; } }]);
  await clock.advance(60_000);
  assert.deepEqual(result, { sent: true, attempts: 3, handedAt: 15_000_000, respondedAt: 15_000_000 });
});

test('B1-4-7 撤銷：之後才觸發的不送到那台；正在送給那台時撤銷，之後沒有新的請求（包括重送）；其他裝置照常收到', async () => {
  const clock = fakeTimers();
  const requests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const service = createPushService({
    storage: storageOf(subsOf('a', 'b')),
    transport: async (subscription) => {
      requests.push(`${subscription.deviceId}@${clock.nowMs / 1000}`);
      if (subscription.deviceId === 'a') { await gate; return 'failed'; } // 停住那一則，回來時是失敗（本來會重送）
      return 'sent';
    },
    systemNow: clock.systemNow,
    timers: clock.timers,
  });
  const results: Record<string, boolean[]> = { a: [], b: [] };
  const job = (deviceId: string, payload: string) => ({ deviceId, payload: text(payload), priority: 'alert' as const, retryUntil: 300 * 1_000_000, done: (r: { sent: boolean }) => results[deviceId]!.push(r.sent) });
  service.enqueue([job('a', '1'), job('b', '1'), job('a', '2')]);
  await flush();
  assert.deepEqual(requests, ['a@0', 'b@0']);
  service.cancelDevices(['a']);
  assert.deepEqual(results.a, [false], '排著的第二則取消');
  release();
  await clock.advance(400_000);
  service.enqueue([job('a', '3'), job('b', '3')]);
  await clock.advance(400_000);
  assert.deepEqual(requests, ['a@0', 'b@0', 'b@400'], '撤銷之後沒有任何送往 a 的請求');
  assert.deepEqual(results.a, [false, false, false]);
  assert.deepEqual(results.b, [true, true]);
  assert.equal(clock.pending, 0);
});

test('關機：等著重送的放棄，結果標明是關機放棄的', async () => {
  const clock = fakeTimers();
  const service = createPushService({ storage: storageOf(subsOf('a')), transport: async () => 'failed', systemNow: clock.systemNow, timers: clock.timers });
  let result: { sent: boolean; aborted?: boolean } | undefined;
  service.enqueue([{ deviceId: 'a', payload: text('x'), retryUntil: 300 * 1_000_000, done: (r) => { result = r; } }]);
  await flush();
  assert.equal(result, undefined, '等著重送');
  service.close();
  assert.deepEqual(result, { sent: false, aborted: true, attempts: 1 });
  assert.equal(clock.pending, 0);
});

test('撤銷時正在等重送的那一則：馬上結束、計時器拿掉，之後不再送', async () => {
  const clock = fakeTimers();
  const requests: string[] = [];
  const service = createPushService({ storage: storageOf(subsOf('a')), transport: async (s) => { requests.push(s.deviceId); return 'failed'; }, systemNow: clock.systemNow, timers: clock.timers });
  let result: { sent: boolean } | undefined;
  service.enqueue([{ deviceId: 'a', payload: text('x'), retryUntil: 300 * 1_000_000, done: (r) => { result = r; } }]);
  await clock.advance(1_000);
  assert.equal(service.queued, 1, '等著重送');
  service.cancelDevices(['a']);
  assert.deepEqual(result, { sent: false, attempts: 1 });
  assert.equal(clock.pending, 0);
  await clock.advance(400_000);
  assert.deepEqual(requests, ['a']);
});

test('關機：正在送的回來是失敗、排著的、關機之後才排進來的，都標明是關機放棄的', async () => {
  const clock = fakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const service = createPushService({ storage: storageOf(subsOf('a', 'b')), transport: async () => { await gate; return 'failed'; }, systemNow: clock.systemNow, timers: clock.timers });
  const results: Record<string, { sent: boolean; aborted?: boolean }> = {};
  const job = (deviceId: string, key: string) => ({ deviceId, payload: text(key), retryUntil: 300 * 1_000_000, done: (r: { sent: boolean; aborted?: boolean }) => { results[key] = r; } });
  service.enqueue([job('a', 'flying'), job('a', 'queued')]);
  await flush();
  service.close();
  assert.equal(results.queued?.aborted, true);
  service.enqueue([job('b', 'late')]);
  assert.equal(results.late?.aborted, true, '關機之後才排進來的');
  release();
  await service.idle();
  assert.equal(results.flying?.aborted, true);
  assert.equal(clock.pending, 0);
});

test('重送照當時的訂閱送：中間換了端點也送得到；明白拒絕的端點不再送；查訂閱一時失敗也重送', async () => {
  const clock = fakeTimers();
  let subs = subsOf('a');
  let broken = true;
  const seen: string[] = [];
  const service = createPushService({
    storage: {
      pushSubscriptions: async (id?: string) => { if (broken) { broken = false; throw new Error('busy'); } return subs.filter((s) => id === undefined || s.deviceId === id); },
      deletePushSubscription: async () => true,
      savePushSubscription: async () => true,
    },
    transport: async (s) => { seen.push(s.endpoint.slice(-4)); return s.endpoint.endsWith('/new') ? 'sent' : s.endpoint.endsWith('/bad') ? 'rejected' : 'failed'; },
    systemNow: clock.systemNow,
    timers: clock.timers,
  });
  const results: { sent: boolean }[] = [];
  service.enqueue([{ deviceId: 'a', payload: text('x'), retryUntil: 300 * 1_000_000, done: (r) => { results.push(r); } }]);
  await flush();
  assert.deepEqual(seen, [], '第一次查訂閱失敗：還沒送');
  assert.equal(results.length, 0, '等著重送');
  subs = [...subsOf('a'), { ...subsOf('a')[0]!, endpoint: 'https://web.push.apple.com/bad' }];
  await clock.advance(5_000);
  assert.deepEqual(seen, ['om/a', '/bad']);
  subs = [{ ...subsOf('a')[0]!, endpoint: 'https://web.push.apple.com/new' }, { ...subsOf('a')[0]!, endpoint: 'https://web.push.apple.com/bad' }];
  await clock.advance(10_000);
  assert.deepEqual(seen, ['om/a', '/bad', '/new'], '換了端點送得到；拒絕過的不再送');
  assert.equal(results[0]?.sent, true);
});

test('超過 4 台：送完一則的那台排到最後，不會一直插隊；佇列頭是提醒的先', async () => {
  const order: string[] = [];
  const gates: (() => void)[] = [];
  const service = createPushService({
    storage: storageOf(subsOf('a', 'b', 'c', 'd', 'e')),
    transport: (s, payload) => new Promise((resolve) => { order.push(`${s.deviceId}${decode(payload)}`); gates.push(() => resolve('sent')); }),
    systemNow: () => 0,
  });
  const jobs = ['a', 'b', 'c', 'd'].flatMap((id) => [1, 2].map((n) => ({ deviceId: id, payload: text(String(n)) })));
  service.enqueue([...jobs, { deviceId: 'e', payload: text('!'), priority: 'alert' as const }]);
  await flush();
  assert.deepEqual(order, ['e!', 'a1', 'b1', 'c1'], '提醒先送');
  // 照送完的順序放行：每台的第二則都排在還沒送過的 d 後面。
  while (gates.length) { gates.shift()!(); await flush(); }
  await service.idle();
  assert.deepEqual(order, ['e!', 'a1', 'b1', 'c1', 'd1', 'a2', 'b2', 'c2', 'd2']);

  // 5 台一般通知各 2 則：a1 送完時輪到還沒送過的 e，不是 a 的第二則。
  order.length = 0;
  service.enqueue(['a', 'b', 'c', 'd', 'e'].flatMap((id) => [1, 2].map((n) => ({ deviceId: id, payload: text(String(n)) }))));
  await flush();
  assert.deepEqual(order, ['a1', 'b1', 'c1', 'd1']);
  gates.shift()!();
  await flush();
  assert.equal(order[4], 'e1');
  while (gates.length) { gates.shift()!(); await flush(); }
  await service.idle();
  assert.equal(order.length, 10);
});

test('第一批 4c 第 1 點 取消：同一個 key 的、等著重送的與排著的取消（標明取消），別的 key、別的裝置照送', async () => {
  const clock = fakeTimers();
  const requests: string[] = [];
  let failA = true;
  let hold: (() => void) | undefined;
  const service = createPushService({
    storage: storageOf(subsOf('a', 'b')), systemNow: clock.systemNow, timers: clock.timers, concurrency: 4,
    transport: async (s, payload) => {
      requests.push(`${s.deviceId}:${decode(payload)}`);
      if (s.deviceId === 'b' && decode(payload) === 'slow') await new Promise<void>((resolve) => { hold = resolve; });
      return s.deviceId === 'a' && failA ? 'failed' : 'sent';
    },
  });
  const results: Record<string, { sent: boolean; cancelled?: boolean }> = {};
  const done = (name: string) => (r: { sent: boolean; cancelled?: boolean }) => { results[name] = r; };
  service.enqueue([
    { deviceId: 'a', payload: text('down'), key: 'k1', retryUntil: 300 * 1_000_000, done: done('a-down') },
    { deviceId: 'b', payload: text('slow'), key: 'k1', retryUntil: 300 * 1_000_000, done: done('b-slow') },
  ]);
  await flush();
  service.enqueue([{ deviceId: 'b', payload: text('queued'), key: 'k1', done: done('b-queued') }, { deviceId: 'b', payload: text('other'), key: 'k2', done: done('b-other') }]);
  await flush();
  assert.equal(service.queued, 3, 'a 等著重送、b 排著兩則');
  service.cancel('k1');
  assert.deepEqual(results['a-down'], { sent: false, cancelled: true, attempts: 1 });
  assert.deepEqual(results['b-queued'], { sent: false, cancelled: true, attempts: 0 });
  assert.equal(results['b-slow'], undefined, '正在送的那一次擋不住');
  assert.equal(clock.pending, 0, '重送的計時器拿掉');
  failA = false;
  hold!();
  await clock.advance(400_000);
  assert.equal(results['b-slow']!.sent, true);
  assert.equal(results['b-other']!.sent, true, '別的 key 照送');
  assert.deepEqual(requests, ['a:down', 'b:slow', 'b:other']);
});

test('第一批 4c 第 1 點 取消：正在送的那一則被取消、那一次沒送到，就結束（標明取消），之後沒有新的請求', async () => {
  const clock = fakeTimers();
  const requests: string[] = [];
  let release: (() => void) | undefined;
  const service = createPushService({
    storage: storageOf(subsOf('a')), systemNow: clock.systemNow, timers: clock.timers,
    transport: async (s) => { requests.push(s.deviceId); await new Promise<void>((resolve) => { release = resolve; }); return 'failed'; },
  });
  let result: { sent: boolean; cancelled?: boolean } | undefined;
  service.enqueue([{ deviceId: 'a', payload: text('down'), key: 'k1', retryUntil: 300 * 1_000_000, done: (r) => { result = r; } }]);
  await flush();
  assert.equal(service.inFlight, 1);
  service.cancel('k1');
  release!();
  await flush();
  assert.deepEqual(result, { sent: false, cancelled: true, attempts: 1 });
  assert.equal(clock.pending, 0, '沒有排重送');
  await clock.advance(400_000);
  assert.deepEqual(requests, ['a']);
});

test('第一批 4c 第 1 點 取消：一台有兩個訂閱、送第一個的時候取消，第二個不送', async () => {
  const clock = fakeTimers();
  const requests: string[] = [];
  let release: (() => void) | undefined;
  const subs = [...subsOf('a'), { ...subsOf('a')[0]!, endpoint: 'https://web.push.apple.com/a2' }];
  const service = createPushService({
    storage: storageOf(subs), systemNow: clock.systemNow, timers: clock.timers,
    transport: async (s) => { requests.push(s.endpoint); await new Promise<void>((resolve) => { release = resolve; }); return 'failed'; },
  });
  let result: { sent: boolean; cancelled?: boolean } | undefined;
  service.enqueue([{ deviceId: 'a', payload: text('down'), key: 'k1', retryUntil: 300 * 1_000_000, done: (r) => { result = r; } }]);
  await flush();
  service.cancel('k1');
  release!();
  await flush();
  assert.deepEqual(result, { sent: false, cancelled: true, attempts: 1 });
  assert.equal(requests.length, 1, '第二個訂閱沒有送');
});
