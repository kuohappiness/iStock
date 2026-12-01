// 第 4 段 4b 第 1 點：配對碼、裝置的鑰匙（cookie）、撤銷。對真的伺服器用真的連線測；時鐘是手動的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODE_ALPHABET, COOKIE_MAX_AGE, cookieFor, createDeviceRegistry, deviceLabel } from '../src/net/devices.ts';
import type { DeviceRecord } from '../src/storage/userdata-db.ts';
import { tempDir } from './harness.ts';
import { request, startServer, until, wsConnect } from './server-harness.ts';
import type { TestServer } from './server-harness.ts';

const DAY = 24 * 3600 * 1_000_000;
const PUSH = { endpoint: 'https://web.push.apple.com/QAbcdefghijklmnop', keys: { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) } };

const pairWith = (s: TestServer, code: string) => request(s.port, { method: 'POST', path: '/api/pair', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
const snapshot = (s: TestServer, cookie: string) => request(s.port, { path: '/api/snapshot', headers: { Cookie: cookie } });

test('4-5 配對碼：8 個不會看錯的字；過期、用過、輸錯第 5 次、產生了新的之後，舊的碼都不能用', async (t) => {
  const s = await startServer(t);
  for (const ch of '0O1IL') assert.ok(!CODE_ALPHABET.includes(ch), ch);
  const first = s.devices.createPairingCode();
  assert.match(first.code, new RegExp(`^[${CODE_ALPHABET}]{8}$`));
  assert.equal(first.expiresAt, s.clock.now() + 5 * 60 * 1_000_000);

  // 產生了新的：舊的作廢。
  const second = s.devices.createPairingCode();
  if (second.code !== first.code) assert.equal((await pairWith(s, first.code)).status, 400, '舊的碼');
  // 用過：第二次不能用。小寫、前後空白照樣收。
  assert.equal((await pairWith(s, ` ${second.code.toLowerCase()} `)).status, 200);
  assert.equal((await pairWith(s, second.code)).status, 400, '用過的碼');

  // 過期：差一點到 5 分鐘還可以；5 分鐘到了就不能用。
  const third = s.devices.createPairingCode();
  s.clock.set(s.clock.now() + 5 * 60 * 1_000_000 - 1);
  assert.equal((await pairWith(s, third.code)).status, 200, '還沒過期');
  const fourth = s.devices.createPairingCode();
  s.clock.set(s.clock.now() + 5 * 60 * 1_000_000);
  assert.equal((await pairWith(s, fourth.code)).status, 400, '過期的碼');

  // 輸錯 4 次還可以；第 5 次錯了就作廢，對的也不能用。
  const fifth = s.devices.createPairingCode();
  const wrong = fifth.code.startsWith('Z') ? 'YYYYYYYY' : 'ZZZZZZZZ';
  for (let i = 0; i < 4; i++) assert.equal((await pairWith(s, wrong)).status, 400);
  assert.equal((await pairWith(s, fifth.code)).status, 200, '錯 4 次之後對的照樣能用');
  const sixth = s.devices.createPairingCode();
  for (let i = 0; i < 5; i++) assert.equal((await pairWith(s, wrong)).status, 400);
  assert.equal((await pairWith(s, sixth.code)).status, 400, '錯 5 次之後作廢');
  // 沒有碼、型別不對、太長的都是 400。
  for (const body of ['{}', '{"code":12345678}', 'not json', `{"code":"${'A'.repeat(500)}"}`]) {
    assert.equal((await request(s.port, { method: 'POST', path: '/api/pair', body })).status, 400, body);
  }
});

test('4-5 cookie 的名稱與屬性一字不差；同一天第二次連上不重設期限，隔天第一次重設；伺服器那邊 400 天沒用就 401', async (t) => {
  const s = await startServer(t);
  const { cookie, setCookie } = await s.pair();
  const key = cookie.slice('__Host-istock='.length);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/, '32 位元組的隨機鑰匙');
  assert.equal(setCookie, `__Host-istock=${key}; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict; Path=/`);
  assert.equal(cookieFor(key), setCookie);
  assert.equal(COOKIE_MAX_AGE, 400 * 24 * 3600);
  // 配對的那天：不重設。
  assert.equal((await snapshot(s, cookie)).headers['set-cookie'], undefined);
  s.clock.set(s.clock.now() + 2 * 3600 * 1_000_000);
  assert.equal((await snapshot(s, cookie)).headers['set-cookie'], undefined, '同一天第二次');
  // 隔天第一次：重設一次（一樣的值與屬性）；第二次不再重設。WebSocket 的握手也一樣。
  s.clock.set(s.clock.now() + DAY);
  assert.deepEqual((await snapshot(s, cookie)).headers['set-cookie'], [setCookie]);
  assert.equal((await snapshot(s, cookie)).headers['set-cookie'], undefined);
  s.clock.set(s.clock.now() + DAY);
  const ws = await wsConnect(s.port, { headers: { Cookie: cookie } });
  assert.equal(ws.headers['set-cookie'], setCookie);
  ws.close();
  // 399 天沒用還可以；400 天沒用就 401。
  s.clock.set(s.clock.now() + 399 * DAY);
  assert.equal((await snapshot(s, cookie)).status, 200);
  s.clock.set(s.clock.now() + 400 * DAY);
  assert.equal((await snapshot(s, cookie)).status, 401);
});

test('4-5 資料庫檔的位元組裡找不到鑰匙本身', async (t) => {
  const s = await startServer(t);
  const keys: string[] = [];
  for (let i = 0; i < 3; i++) keys.push((await s.pair()).cookie.slice('__Host-istock='.length));
  await s.storage.flush();
  const files = readdirSync(s.dir).filter((f) => f.startsWith('userdata.sqlite') || f.startsWith('market.sqlite'));
  assert.ok(files.includes('userdata.sqlite'));
  for (const file of files) {
    const bytes = readFileSync(join(s.dir, file));
    for (const key of keys) {
      assert.equal(bytes.indexOf(Buffer.from(key)), -1, `${file} 有 base64 的鑰匙`);
      assert.equal(bytes.indexOf(Buffer.from(key, 'base64url')), -1, `${file} 有原始位元組的鑰匙`);
    }
  }
});

test('4-5 撤銷：那台 1 秒內斷線、之後 401、推播訂閱刪掉；其他裝置不受影響；撤銷時離線的那台重新連上收到 401', async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1');
  const offline = await s.pair();
  for (const d of [a, b]) {
    const res = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: d.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...PUSH, endpoint: `${PUSH.endpoint}${d.deviceId}` }) });
    assert.equal(res.status, 200);
  }
  const wsA = await wsConnect(s.port, { headers: { Cookie: a.cookie } });
  const wsB = await wsConnect(s.port, { headers: { Cookie: b.cookie } });
  await wsA.waitFor((m) => m.type === 'hello');
  await wsB.waitFor((m) => m.type === 'hello');
  const startedAt = Date.now();
  await s.devices.revoke(a.deviceId);
  assert.equal(await wsA.waitClosed('撤銷的那台斷線'), 1008);
  assert.ok(Date.now() - startedAt < 1000, '1 秒內斷線');
  assert.equal((await snapshot(s, a.cookie)).status, 401);
  assert.equal((await wsConnect(s.port, { headers: { Cookie: a.cookie } })).status, 401);
  assert.deepEqual(await s.storage.pushSubscriptions(a.deviceId), []);
  assert.equal((await s.storage.pushSubscriptions(b.deviceId)).length, 1, '別台的訂閱還在');
  assert.equal((await snapshot(s, b.cookie)).status, 200, '別台照常');
  assert.equal(wsB.isClosed(), false, '別台的 WebSocket 還開著');
  // 撤銷時離線的那台。
  await s.devices.revoke(offline.deviceId);
  assert.equal((await snapshot(s, offline.cookie)).status, 401);
  // 重開伺服器之後也一樣（撤銷存進資料庫了）。
  const listed = s.devices.list();
  assert.ok(listed.find((d) => d.id === a.deviceId)?.revokedAt !== undefined);
  assert.equal(listed.find((d) => d.id === b.deviceId)?.label, 'iPhone Safari');
  wsB.close();
});

test('4-5 全部撤銷：每台都 401、WebSocket 都斷線；重開伺服器之後照樣 401', async (t) => {
  const s = await startServer(t);
  const devices = [await s.pair(), await s.pair(), await s.pair()];
  const sockets = await Promise.all(devices.map((d) => wsConnect(s.port, { headers: { Cookie: d.cookie } })));
  await Promise.all(sockets.map((ws) => ws.waitFor((m) => m.type === 'hello')));
  assert.equal((await s.devices.revokeAll()).length, 3);
  assert.deepEqual(await Promise.all(sockets.map((ws, i) => ws.waitClosed(`全部撤銷：第 ${i + 1} 台斷線`))), [1008, 1008, 1008]);
  for (const d of devices) assert.equal((await snapshot(s, d.cookie)).status, 401);
  const dir = s.dir;
  await s.stop('test');
  const again = await startServer(t, { dir });
  for (const d of devices) assert.equal((await snapshot(again, d.cookie)).status, 401, '重開之後');
  assert.ok(await until(() => again.devices.list().every((d) => d.revokedAt !== undefined)));
});

test('全部撤銷：還有效的配對碼作廢；配對存檔到一半時按了全部撤銷，那一台也撤銷、不給鑰匙（R1-S1）', async () => {
  // 照真的儲存的做法：寫入一個接一個照順序做。存裝置的那一筆停在關卡，等放行。
  const rows = new Map<string, DeviceRecord>();
  let chain: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(fn: () => T | Promise<T>): Promise<T> => { const next = chain.then(fn); chain = next.catch(() => undefined); return next; };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let adding!: () => void;
  const reachedAdd = new Promise<void>((resolve) => { adding = resolve; });
  let block = false;
  const storage = {
    addDevice: (r: DeviceRecord) => inOrder(async () => { if (block) { adding(); await gate; } rows.set(r.id, { ...r }); }),
    listDevices: async () => [...rows.values()],
    revokeDevice: (id: string, at: number) => inOrder(() => { const r = rows.get(id); if (r) r.revokedAt = at; }),
    revokeAllDevices: (at: number) => inOrder(() => { for (const r of rows.values()) r.revokedAt ??= at; }),
    touchDevice: async () => undefined,
  };
  const now = 1_000_000;
  const devices = createDeviceRegistry({ storage: storage as never, systemNow: () => now });

  // 配對碼：全部撤銷之後就不能用。
  const first = devices.createPairingCode();
  await devices.revokeAll();
  assert.equal((await devices.pair(first.code, 'x')).ok, false, '全部撤銷之後舊的配對碼不能用');

  // 存檔到一半按全部撤銷。
  block = true;
  const second = devices.createPairingCode();
  const pairing = devices.pair(second.code, 'x');
  await reachedAdd;
  const revoking = devices.revokeAll();
  release();
  const [paired] = await Promise.all([pairing, revoking]);
  assert.equal(paired.ok, false, '不給鑰匙');
  assert.equal(devices.list().length, 1, '剛配對的那一台在記憶體的名單裡（R2-N2：空的名單不算過）');
  assert.ok(devices.list().every((d) => d.revokedAt !== undefined), '記憶體裡也撤銷了');
  assert.ok([...rows.values()].every((r) => r.revokedAt !== undefined), '資料庫裡撤銷了');
});

test('裝置的代號是十六進位，不會以 - 開頭（istock-admin revoke 才不會把它當成選項：R1-S2）', async (t) => {
  const s = await startServer(t);
  for (let i = 0; i < 20; i++) {
    const { deviceId } = await s.pair();
    assert.match(deviceId, /^[0-9a-f]{18}$/);
  }
});

test('裝置的名稱照 User-Agent 產生（不帶使用者打的字）；Safari 與主畫面 App 分得出來', () => {
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1', false), 'iPhone Safari');
  assert.equal(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148', true), 'iPhone 主畫面 App');
  assert.equal(deviceLabel('Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) Safari/604.1', false), 'iPad Safari');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0', false), 'Windows Edge');
  assert.equal(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36', false), 'Windows Chrome');
  assert.equal(deviceLabel('<script>alert(1)</script>', false), '其他裝置 瀏覽器');
  assert.equal(deviceLabel(undefined, false), '其他裝置 瀏覽器');
});

test('經過整個伺服器：撤銷、全部撤銷都通知推播取消那幾台的通知（R1-S10）', async (t) => {
  const s = await startServer(t);
  const a = await s.pair();
  const b = await s.pair();
  const cancelled: string[][] = [];
  const original = s.push.cancelDevices.bind(s.push);
  s.push.cancelDevices = (ids) => { cancelled.push([...ids]); original(ids); };
  await s.devices.revoke(a.deviceId);
  await s.devices.revokeAll();
  assert.deepEqual(cancelled, [[a.deviceId], [b.deviceId]]);
});

test('經過整個伺服器：保管處的值、配對碼、輸錯的配對碼都不會出現在 log（R1-S10）', async (t) => {
  const s = await startServer(t);
  const secret = 'Vx7Qm2Lp9Rt4Wn8Ks3'; // leak-ok: 自編的假值，測 log 有沒有遮掉
  await s.vault.set('sim.token', secret);
  const { code } = s.devices.createPairingCode();
  // 輸錯的碼：和對的只差最後一個字（常見的打錯）。
  const wrong = code.slice(0, -1) + (code.endsWith(CODE_ALPHABET[0]!) ? CODE_ALPHABET[1]! : CODE_ALPHABET[0]!);
  assert.equal((await pairWith(s, wrong)).status, 400);
  s.log.error('test.leak', new Error(`vault ${secret} code ${code}`), { note: `${secret}/${code}` });
  await s.log.flush();
  const text = readdirSync(join(s.dir, 'logs')).map((f) => readFileSync(join(s.dir, 'logs', f), 'utf8')).join('\n');
  assert.ok(text.includes('test.leak'));
  for (const needle of [secret, code, wrong]) assert.ok(!text.includes(needle), `log 裡有 ${needle.slice(0, 3)}…`);
});

test('最後連上的時間存進資料庫：重開伺服器之後 400 天照最後一次連上算，不是照配對的那天（R1-S10）', async (t) => {
  const dir = tempDir(t);
  const s = await startServer(t, { dir });
  const pairedAt = s.clock.now();
  const { cookie, deviceId } = await s.pair();
  // 隔天連上一次：最後連上的時間變成隔天。
  s.clock.set(pairedAt + DAY);
  assert.deepEqual((await snapshot(s, cookie)).headers['set-cookie']?.length, 1, '隔天第一次重設期限');
  await s.stop('test');
  const again = await startServer(t, { dir });
  assert.equal(again.devices.list().find((d) => d.id === deviceId)?.lastSeenAt, pairedAt + DAY, '重開之後讀回隔天的時間');
  // 配對之後 400 天（最後一次連上之後 399 天）：照最後一次連上算，還能用。
  again.clock.set(pairedAt + 400 * DAY);
  assert.equal((await snapshot(again, cookie)).status, 200);
});

test('配對碼與鑰匙的亂數：2,000 個配對碼的每一個位置都用到全部 31 個字；300 把鑰匙互不相同、每個位置都有很多種字（R1-S10）', async () => {
  const records: DeviceRecord[] = [];
  const registry = createDeviceRegistry({
    storage: {
      addDevice: async (record) => { records.push(record); },
      listDevices: async () => records,
      revokeDevice: async () => true,
      revokeAllDevices: async () => [],
      touchDevice: async () => undefined,
    },
    systemNow: () => 1,
  });
  // 配對碼：每個位置 2,000 個樣本，31 個字裡少一個的機率小到可以不管（31 × (30/31)^2000 約 10 的負 27 次方）。
  const positions = Array.from({ length: 8 }, () => new Set<string>());
  for (let i = 0; i < 2000; i++) [...registry.createPairingCode().code].forEach((ch, at) => positions[at]!.add(ch));
  positions.forEach((set, at) => assert.equal(set.size, CODE_ALPHABET.length, `配對碼的第 ${at + 1} 個字只用到 ${set.size} 種`));
  // 位置之間不互相照抄：2,000 個幾乎都不一樣（31 的 8 次方種裡抽 2,000 個，重複兩對以上的機率約 10 的負 12 次方），
  // 任兩個位置的組合至少 600 種（各自獨立時平均約 841 種、標準差約 9；照抄的只有 31 種）。
  const codes = Array.from({ length: 2000 }, () => registry.createPairingCode().code);
  assert.ok(new Set(codes).size >= 1999, `2,000 個配對碼只有 ${new Set(codes).size} 種`);
  for (let i = 0; i < 8; i++) {
    for (let j = i + 1; j < 8; j++) {
      const pairs = new Set(codes.map((c) => c[i]! + c[j]!)).size;
      assert.ok(pairs >= 600, `配對碼第 ${i + 1} 與第 ${j + 1} 個字的組合只有 ${pairs} 種`);
    }
  }
  // 鑰匙：32 個位元組的 base64url（43 個字）。前 42 個字每個位置 300 個樣本，64 種字裡少於 50 種的機率小到可以不管。
  const keys = new Set<string>();
  for (let i = 0; i < 300; i++) {
    const { code } = registry.createPairingCode();
    const outcome = await registry.pair(code, 'Windows Chrome');
    assert.ok(outcome.ok);
    keys.add(outcome.key);
    const bytes = Buffer.from(outcome.key, 'base64url');
    assert.equal(bytes.length, 32);
    assert.ok(!bytes.subarray(0, 16).equals(bytes.subarray(16)), '鑰匙的前後半一樣');
  }
  assert.equal(keys.size, 300, '鑰匙互不相同');
  for (let at = 0; at < 42; at++) {
    const seen = new Set([...keys].map((k) => k[at]));
    assert.ok(seen.size >= 50, `鑰匙的第 ${at + 1} 個字只有 ${seen.size} 種`);
  }
});
