// 給控制面板的管理介面（docs/tasks/linux-host.md 3.3、3.4、第 3 段的 3a）：真的開在 Unix socket 上、用 HTTP 問；伺服器一直沒有開著，照樣要回答。
// 開關、更新用假的，檔案與資料庫是真的。主機名稱、金鑰都是自編的。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { createPairingCodes } from '../src/net/pairing-code.ts';
import { isDay, readSupportEnds, saveSupportEnds, supportEndsSoon } from '../src/platform/linux/host-facts.ts';
import { ActionError } from '../src/platform/linux/manager/action-error.ts';
import { createHostDevices } from '../src/platform/linux/manager/devices.ts';
import { createInUse, IN_USE_MS } from '../src/platform/linux/manager/in-use.ts';
import { panelActions, SECRET_NAMES, SendFile } from '../src/platform/linux/manager/panel-actions.ts';
import type { PanelActionOptions } from '../src/platform/linux/manager/panel-actions.ts';
import { createPanelKeys, PANELS_MAX } from '../src/platform/linux/manager/panel-keys.ts';
import { listenPanel, WRONG_MAX, WRONG_WINDOW_MS } from '../src/platform/linux/manager/panel-server.ts';
import { sharedFiles } from '../src/platform/linux/manager/shared-files.ts';
import type { Switch, Want } from '../src/platform/linux/manager/switch.ts';
import { SERVE_STATUS_FILE } from '../src/platform/shared.ts';
import { openStorage } from '../src/storage/storage.ts';
import { tempDir } from './harness.ts';
import { until } from './server-harness.ts';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑', timeout: 60_000 };
const HOST = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
const FAKE = 'fake-credential-3a-Qm4Zt8Vx1Kp6'; // leak-ok: 自編的假金鑰
const WRONG_KEY = 'A'.repeat(43);
const BOOK_KEY = Buffer.alloc(32, 7).toString('base64'); // leak-ok: 自編的備份鑰匙
const REFUSED = '主機現在還不收金鑰';

/** 還開著這個資料夾裡的哪些檔。 */
const leftOpen = (dir: string) => fs.readdirSync('/proc/self/fd').flatMap((fd) => { try { const path = fs.readlinkSync(`/proc/self/fd/${fd}`); return path.startsWith(dir) ? [path] : []; } catch { return []; } });

interface Reply { status: number; body: any; raw: Buffer; headers: IncomingMessage['headers'] }
interface Sending { key?: string; method?: string; headers?: Record<string, string | undefined>; raw?: string | Buffer }

async function panel(t: TestContext, change: Partial<PanelActionOptions> = {}, now?: () => number, bodyMs?: number) {
  const make = (mode: number) => { const dir = tempDir(t); fs.chmodSync(dir, mode); return dir; };
  const [app, data, sockets, serve] = [make(0o700), make(0o700), make(0o750), make(0o755)];
  const socketPath = join(sockets, 'manager.sock');
  const serving = (extra: Record<string, unknown> = {}) => {
    fs.writeFileSync(join(serve, SERVE_STATUS_FILE), JSON.stringify({
      TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
      Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: `unix:${join(sockets, 'server.sock')}` } } }, [`${HOST}:8443`]: { Handlers: { '/': { Proxy: `unix:${socketPath}` } } } }, ...extra,
    }));
  };
  serving();
  const log: string[] = [];
  const did: string[] = [];
  const heard: number[] = [];
  const clock = { tick: 0 };
  const file = join(app, 'panels.json');
  const say = (text: string) => { log.push(text); };
  const keys = createPanelKeys({ file, log: say, tick: () => clock.tick, ...(now ? { now } : {}) });
  const power = {
    want: 'on' as Want,
    server: { state: 'off' } as Switch['server'], check: () => {}, guard(check: () => void) { power.check = check; },
    start: async () => { power.check(); did.push('start'); power.want = 'on'; }, stop: async () => { did.push('stop'); power.want = 'off'; }, standby: async () => { did.push('standby'); power.want = 'standby'; },
  };
  const inUse = createInUse({ power, log: say, heard: (generation) => { heard.push(generation); return false; }, tick: () => clock.tick });
  const received: Buffer[] = [];
  const still: boolean[] = [];
  /** 收完之後排隊等多久。 */
  const slow = { now: Promise.resolve() };
  const gone: AbortSignal[] = [];
  const userData: PanelActionOptions['userData'] = {
    info: async () => null, send: async () => { throw new ActionError('no-data', '還沒有使用者的資料'); }, keep: async () => { did.push('keep'); return { generation: 9 }; },
    take: async (body, discard, allowed) => {
      did.push(`take ${discard}`);
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(chunk as Buffer);
      received.push(Buffer.concat(chunks));
      await slow.now;
      still.push(allowed());
      return { generation: 3 };
    },
  };
  const accounting: PanelActionOptions['accounting'] = {
    send: async (key, signal) => { did.push(`books ${key.length}`); gone.push(signal!); await slow.now; const path = join(app, 'books'); fs.writeFileSync(path, '帳'); const fd = fs.openSync(path, 'r'); return new SendFile(fd, 3); },
    done: async () => { did.push('books done'); }, take: async (body) => { for await (const _ of body) { /* 收完 */ } did.push('books put'); }, merge: async (key, same, _allowed, signal) => { gone.push(signal!); did.push(`books merge ${key.length} ${same.join()}`); return { fetches: 1 }; },
  };
  const off = async () => { throw new ActionError('server-off', '伺服器沒有開著'); };
  const server = await listenPanel({
    socketDir: sockets, serveStatusDir: serve, keys, log: say, tick: () => clock.tick, ...(bodyMs ? { bodyMs } : {}),
    actions: panelActions({
      status: () => ({ server: 'off' }), power, inUse, updater: { refusal: () => undefined, update: async (anytime) => { did.push(`update ${anytime}`); return { to: null }; } }, marketOpen: async () => false,
      devices: createHostDevices({ dataDir: data, stopped: () => true, ask: off }), pairDevice: off, ask: off,
      files: sharedFiles(data), userData, accounting, setSupportEnds: (day) => { saveSupportEnds(data, day); }, closeKeys: () => { did.push('close'); return { kind: 'closed' }; }, keys, ...change,
    }),
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (path: string, args?: unknown, { key, method = 'POST', headers = {}, raw }: Sending = {}) => new Promise<Reply>((resolve, reject) => {
    const all = { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'X-Forwarded-For': 'device-a', 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers };
    const asked = request({ socketPath, path, method, headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)) as Record<string, string>, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        const whole = Buffer.concat(chunks);
        resolve({ status: response.statusCode!, raw: whole, headers: response.headers, body: /json/.test(response.headers['content-type'] ?? '') ? JSON.parse(whole.toString()) : undefined });
      });
    });
    asked.on('error', reject);
    asked.end(raw ?? (args === undefined ? undefined : JSON.stringify(args)));
  });
  const pair = async () => { const { status, body } = await send('/pair', { code: keys.newCode() }); assert.equal(status, 200); return body.result as { id: string; key: string }; };
  return { app, data, sockets, socketPath, file, log, did, clock, keys, power, inUse, heard, received, still, slow, gone, server, send, pair, serving };
}

test('沒有對的鑰匙就什麼都不說：路徑在不在、有沒有配對過、伺服器開著沒，答的都一字不差', linux, async (t) => {
  const p = await panel(t);
  const answers = async () => {
    const seen = new Set<string>();
    for (const key of [undefined, WRONG_KEY, 'short', `${WRONG_KEY}A`]) {
      for (const path of ['/status', '/none', '/', '/panels']) {
        const { status, raw, headers } = await p.send(path, {}, key ? { key, headers: { 'X-Forwarded-For': path } } : {});
        const { date: _, ...rest } = headers;
        seen.add(`${status} ${raw.toString()} ${JSON.stringify(rest)}`);
      }
    }
    return [...seen];
  };
  const before = await answers();
  assert.equal(before.length, 1);
  assert.match(before[0]!, /^401 \{"ok":false\} /);
  await p.pair();
  assert.deepEqual(await answers(), before);
  assert.deepEqual([(await p.send('/pair', { code: 'ABCD' })).raw.toString(), (await p.send('/pair', {})).raw.toString()], ['{"ok":false}', '{"ok":false}']);
  assert.deepEqual(p.did, []);
});

test('每一道檢查：Funnel、轉送的狀態、網址、像瀏覽器送的、方法、內容；對的鑰匙也不能略過', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  const cases: [string, Record<string, string | undefined>, number][] = [
    ['照 tailscale serve 的樣子', {}, 200],
    ['網址大小寫不分', { 'X-Forwarded-Host': `${HOST.toUpperCase()}:8443` }, 200],
    ['cookie 不看', { Cookie: 'a=b' }, 200],
    ['Funnel', { 'Tailscale-Funnel-Request': '?1' }, 403],
    ['伺服器的埠', { 'X-Forwarded-Host': HOST }, 421],
    ['別的網址', { 'X-Forwarded-Host': 'evil.example:8443' }, 421],
    ['沒有 X-Forwarded-Host', { 'X-Forwarded-Host': undefined }, 421],
    ['Host 不是 localhost', { Host: `${HOST}:8443` }, 421],
    ['自己網址的 Origin 也不行', { Origin: `https://${HOST}:8443` }, 403],
    ['Origin 是 null', { Origin: 'null' }, 403],
    ['瀏覽器的 Sec-Fetch-Site', { 'Sec-Fetch-Site': 'none' }, 403],
    ['鑰匙放在 cookie', { Authorization: undefined, Cookie: `key=${key}` }, 401],
    ['鑰匙的寫法不對', { Authorization: key }, 401],
    ['表單的內容', { 'Content-Type': 'text/plain' }, 400],
    ['沒寫是什麼內容', { 'Content-Type': undefined }, 400],
  ];
  for (const [name, headers, status] of cases) assert.equal((await p.send('/status', {}, { key, headers })).status, status, name);
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    const reply = await p.send('/status', undefined, { key, method });
    assert.equal(reply.status, 404, method);
    assert.ok(!Object.keys(reply.headers).some((name) => name.startsWith('access-control-') || name === 'set-cookie'), method);
  }
  assert.equal((await p.send('/status', undefined, { key, raw: `{}${' '.repeat(200_000)}` })).status, 400, '太長的回得了原因，不是斷線');
  for (const raw of ['[]', '"x"', '{', JSON.stringify({ code: 'x'.repeat(40_000) })]) assert.equal((await p.send('/status', undefined, { key, raw })).status, 400, raw.slice(0, 9));

  // 轉送的狀態：開了 Funnel、多了別的轉送、檔不見，馬上就擋。
  p.serving({ AllowFunnel: { [`${HOST}:8443`]: true } });
  assert.equal((await p.send('/status', {}, { key })).status, 503);
  p.serving({ TCP: { 22: { TCPForward: '127.0.0.1:22' } } });
  assert.equal((await p.send('/pair', { code: 'x' })).status, 503);
  p.serving({ Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: `unix:${join(p.sockets, 'server.sock')}` } } } } });
  assert.equal((await p.send('/status', {}, { key, headers: { 'X-Forwarded-Host': 'undefined:8443' } })).status, 421, '還沒有自己的網址');
  p.serving();
  assert.equal((await p.send('/status', {}, { key })).status, 200);
});

test('socket 只給共用群組的帳號連；資料夾的權限不對就不開', linux, async (t) => {
  const p = await panel(t);
  assert.deepEqual([fs.statSync(p.socketPath).mode & 0o777, fs.statSync(p.socketPath).gid === fs.statSync(p.sockets).gid], [0o660, true]);
  const wide = tempDir(t);
  fs.chmodSync(wide, 0o755);
  await assert.rejects(listenPanel({ socketDir: wide, serveStatusDir: wide, keys: p.keys, actions: {}, log() {} }), /權限/);
});

test('配對：碼只能用一次、5 分鐘、輸錯 5 次作廢；鑰匙只給一次，檔裡只有雜湊，記錄裡都沒有', linux, async (t) => {
  const p = await panel(t);
  const tryCode = async (code: unknown) => (await p.send('/pair', { code })).status;
  assert.equal(await tryCode('ABCD-2345'), 401, '還沒產生過');
  assert.equal(p.log.length, 0, '沒有配對碼時不記：外面一直試不會灌滿記錄');
  const code = p.keys.newCode();
  const { body } = await p.send('/pair', { code });
  const { id, key } = body.result as { id: string; key: string };
  assert.equal(await tryCode(code), 401, '用過的');
  assert.equal((await p.send('/status', {}, { key })).status, 200);

  const late = p.keys.newCode();
  p.clock.tick += 5 * 60_000;
  assert.equal(await tryCode(late), 401, '過期的');
  const guessed = p.keys.newCode();
  for (const bad of ['22222222', '', 5, null, undefined]) assert.equal(await tryCode(bad), 401, String(bad));
  assert.equal(await tryCode(guessed), 401, '錯 5 次就作廢');

  assert.equal(fs.statSync(p.file).mode & 0o777, 0o600);
  const everything = fs.readFileSync(p.file, 'utf8') + p.log.join('\n');
  for (const secret of [key, code, late, guessed]) assert.equal(everything.includes(secret), false);
  assert.ok(p.log.some((text) => text.includes(id)));
  // 存不進去就不算配對好。
  fs.mkdirSync(`${p.file}.tmp`);
  assert.equal((await p.send('/pair', { code: p.keys.newCode() })).status, 500);
  fs.rmdirSync(`${p.file}.tmp`);
  assert.deepEqual(p.keys.list().map((one) => one.id), [id]);
  // 重開之後照樣認得。
  const again = createPanelKeys({ file: p.file, log() {} });
  assert.deepEqual([again.find(key)?.id, again.find(WRONG_KEY)], [id, undefined]);
});

test('配對碼：大小寫、前後的空格不管；沒產生過、過期、錯幾次分得出來', () => {
  let now = 0;
  const codes = createPairingCodes({ now: () => now, ttl: 100, maxFailures: 2 });
  assert.deepEqual(codes.use('x'), { ok: false, reason: 'none' });
  const { code } = codes.create();
  assert.deepEqual(codes.use(` ${code.toLowerCase()} `), { ok: true });
  codes.create();
  now = 100;
  assert.equal((codes.use('x') as { reason: string }).reason, 'expired');
  const { code: next } = codes.create();
  assert.deepEqual([codes.use('x'), codes.use('x'), codes.use(next)].map((r) => (r.ok ? 'ok' : r.reason)), ['wrong', 'wrong', 'none']);
});

test('撤銷：當下就失效，重開也是；全部撤銷連還沒用的配對碼也作廢；存不進去時說得出來、可以再試；最多幾個', linux, async (t) => {
  const p = await panel(t);
  const [a, b, c] = [await p.pair(), await p.pair(), await p.pair()];
  const works = async (one: { key: string }) => (await p.send('/status', {}, { key: one.key })).status === 200;
  const listed = (await p.send('/panels', {}, { key: a.key })).body.result as { id: string }[];
  assert.deepEqual(listed.map(Object.keys), Array(3).fill(['id', 'createdAt', 'lastSeenAt']), '不說鑰匙的雜湊');
  assert.equal((await p.send('/revoke-panel', { id: b.id }, { key: a.key })).status, 200);
  assert.deepEqual([await works(a), await works(b), await works(c)], [true, false, true]);
  assert.equal((await p.send('/revoke-panel', { id: b.id }, { key: a.key })).body.code, 'no-panel');
  assert.equal(createPanelKeys({ file: p.file, log() {} }).find(b.key), undefined);

  // 存不進去（同名的暫存檔是資料夾）：照樣擋下，說原因；空出來之後再按一次就存進去。
  fs.mkdirSync(`${p.file}.tmp`);
  const failed = await p.send('/revoke-panel', { id: c.id }, { key: a.key });
  assert.deepEqual([failed.status, /存不進去/.test(failed.body.error), await works(c)], [409, true, false]);
  fs.rmdirSync(`${p.file}.tmp`);
  p.keys.revoke(c.id);
  assert.equal(createPanelKeys({ file: p.file, log() {} }).find(c.key), undefined);

  const code = p.keys.newCode();
  assert.equal(p.keys.revoke('all'), 1);
  assert.deepEqual([await works(a), (await p.send('/pair', { code })).status], [false, 401]);
  for (let i = 0; i < PANELS_MAX; i++) await p.pair();
  assert.throws(() => p.keys.newCode(), /先.*撤銷/);
  // 檔壞掉：不認得的不收，也不擋著不讓開。
  fs.writeFileSync(p.file, '{"panels":[{"id":"x"}]}');
  const said: string[] = [];
  assert.deepEqual([createPanelKeys({ file: p.file, log: (text) => { said.push(text); } }).list(), said.length], [[], 1]);
});

test('最近用過：一天記一次，記不進去也照用', linux, async (t) => {
  let now = 1_800_000_000_000;
  const p = await panel(t, {}, () => now);
  const { key } = await p.pair();
  const seen = () => createPanelKeys({ file: p.file, log() {} }).list()[0]!.lastSeenAt;
  const first = now;
  now += 24 * 3_600_000 - 1;
  await p.send('/status', {}, { key });
  assert.equal(seen(), first);
  now += 1;
  fs.mkdirSync(`${p.file}.tmp`);
  assert.equal((await p.send('/status', {}, { key })).status, 200);
  fs.rmdirSync(`${p.file}.tmp`);
  now += 24 * 3_600_000;
  await p.send('/status', {}, { key });
  assert.equal(seen(), now);
});

test('要求送到一半，那個面板被撤銷：不做', linux, async (t) => {
  const p = await panel(t);
  const { id, key } = await p.pair();
  const status = await new Promise((resolve) => {
    const asked = request({ socketPath: p.socketPath, path: '/stop', method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'Content-Length': '2' } }, (response) => { response.resume(); resolve(response.statusCode); });
    asked.write('{');
    setTimeout(() => { p.keys.revoke(id); asked.end('}'); }, 100);
  });
  assert.deepEqual([status, p.did], [401, []]);
});

test('一直用錯的鑰匙：那個位址先擋一段時間，別的位址照用；重新配對就好', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  const from = (address: string, one = key) => p.send('/status', {}, { key: one, headers: { 'X-Forwarded-For': address } });
  for (let i = 0; i < WRONG_MAX; i++) assert.equal((await from('device-b', WRONG_KEY)).status, 401);
  assert.deepEqual([(await from('device-b')).status, (await from('device-a')).status], [429, 200]);
  assert.equal(p.log.filter((text) => text.includes('不對的鑰匙')).length, 1, '記錄只寫一次');
  p.clock.tick += WRONG_WINDOW_MS;
  assert.equal((await from('device-b')).status, 200);
  for (let i = 0; i < WRONG_MAX; i++) await from('device-a', WRONG_KEY);
  assert.equal((await from('device-a')).status, 429);
  await p.pair();
  assert.equal((await from('device-a')).status, 200);
  // 從第一次錯算起，不是一直往後延。
  for (let i = 0; i < WRONG_MAX - 1; i++) await from('device-c', WRONG_KEY);
  p.clock.tick += WRONG_WINDOW_MS - 1;
  await from('device-c', WRONG_KEY);
  assert.equal((await from('device-c')).status, 429);
  p.clock.tick += 1;
  assert.equal((await from('device-c')).status, 200);
  // 換很多位址：記不下的算在一起，不會一直長大，也不會因此放行。
  for (let i = 0; i < 100 + WRONG_MAX; i++) await from(`address-${i}`, WRONG_KEY);
  assert.equal((await from('address-new')).status, 429);
});

test('能做的事就是列出來的這些：別的名稱、多的少的內容都不做；沒有執行指令、沒有「開始收金鑰」', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  const actions = panelActions({} as PanelActionOptions);
  assert.deepEqual(Object.keys(actions).sort(), [
    'accounting-backup', 'accounting-backup-done', 'accounting-merge', 'accounting-put', 'devices', 'export', 'import', 'import-discard', 'in-use', 'kbar', 'kbars', 'keys-close', 'log', 'logs', 'pair-device', 'panels', 'revoke-device', 'revoke-panel', 'set-secret', 'standby', 'start', 'status', 'stop', 'support-ends', 'update', 'use-this-data', 'user-data',
  ]);
  for (const name of ['none', 'exec', 'get-secret', 'restore', 'userdata', 'allow-keys', 'keys', 'toString', '__proto__', 'constructor', 'status/', 'status?x=1', '../status', 'STATUS', '']) {
    const { status, body } = await p.send(`/${name}`, {}, { key });
    assert.deepEqual([status, body.code], [404, 'no-action'], name);
  }
  const wrong: [string, unknown][] = [
    ['start', { force: true }], ['keys-close', { allow: true }], ['in-use', {}], ['in-use', { using: 'yes', generation: 0 }], ['in-use', { using: true }], ['in-use', { using: true, generation: -1 }], ['in-use', { using: true, generation: 1.5 }], ['in-use', { using: true, generation: 1_000_001 }], ['update', {}], ['update', { anytime: 1 }], ['revoke-device', { id: '../x' }], ['revoke-device', { id: ['ab'] }], ['revoke-panel', { id: 'all' }],
    ['set-secret', { name: 'web-push.private', value: 'x' }], ['set-secret', { name: SECRET_NAMES[0], value: 1 }], ['set-secret', { name: SECRET_NAMES[0] }], ['support-ends', { day: '2030-02-30' }], ['log', { name: null }],
    ...['x', `${'A'.repeat(42)}=`, `${'A'.repeat(44)}`, `${'A'.repeat(42)}\n=`, 5].map((key): [string, unknown] => ['accounting-backup', { key }]), ['accounting-merge', { key: BOOK_KEY }],
    ...['sinopac-S1', ['--help'], ['a,b'], ['sinopac-S1 x'], [1], Array(21).fill('sinopac-S1')].map((same): [string, unknown] => ['accounting-merge', { key: BOOK_KEY, same }]),
    ['in-use', JSON.parse('{"__proto__":true}')],
  ];
  for (const [name, args] of wrong) assert.deepEqual((({ status, body }) => [status, body.code])(await p.send(`/${name}`, args, { key })), [400, 'bad-args'], `${name} ${JSON.stringify(args)}`);
  assert.deepEqual(p.did, []);
  // 只有配對過才寫得進記錄，寫的是固定的句子，不是送來的字。
  assert.ok(!p.log.join('\n').includes('get-secret') && !p.log.join('\n').includes('__proto__'));
});

test('開始、停止、待命、狀態：伺服器停著也照樣回答；每一個改變都記下來，看的不記', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  p.log.length = 0;
  for (const name of ['stop', 'start', 'standby']) assert.deepEqual((await p.send(`/${name}`, undefined, { key })).body, { ok: true, result: null });
  assert.deepEqual((await p.send('/status', {}, { key })).body, { ok: true, result: { server: 'off' } });
  assert.deepEqual(p.did, ['stop', 'start', 'standby']);
  assert.deepEqual(p.log, ['面板：停止：好了', '面板：開始：好了', '面板：待命：好了']);
  // 作業系統的錯誤裡有路徑：只說代碼。
  const broken = await panel(t, { power: { start: async () => { fs.readFileSync('/none/private-path'); }, stop: async () => { throw new Error('有程序清不掉'); }, standby: async () => undefined } });
  const { key: other } = await broken.pair();
  assert.deepEqual((await broken.send('/start', {}, { key: other })).body, { ok: false, code: 'failed', error: '沒有做成（ENOENT）' });
  assert.deepEqual((await broken.send('/stop', {}, { key: other })).body, { ok: false, code: 'failed', error: '有程序清不掉' });
  assert.deepEqual(broken.log.slice(-2), ['面板：開始：沒有做（ENOENT）', '面板：停止：沒有做（失敗）']);
});

test('另一台說在用：開著的就待命、關著的不動；說在用的期間不開；太久沒說或說不用了就可以開', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  const say = async (using: boolean) => { assert.equal((await p.send('/in-use', { using, generation: 0 }, { key })).status, 200); };
  const start = async () => (await p.send('/start', {}, { key })).body.code ?? 'ok';
  await say(true);
  await say(true);
  assert.deepEqual([p.did, p.inUse.now], [['standby'], true]);
  assert.equal(await start(), 'in-use');
  p.clock.tick += IN_USE_MS - 1;
  await say(true);
  p.clock.tick += IN_USE_MS - 1;
  assert.equal(await start(), 'in-use');
  p.clock.tick += 1;
  assert.deepEqual([p.inUse.now, await start()], [false, 'ok']);
  await say(true);
  await say(false);
  assert.equal(await start(), 'ok');
  p.power.want = 'off';
  p.did.length = 0;
  await say(true);
  assert.deepEqual([p.did, p.power.want], [[], 'off'], '使用者按停止的不改成待命');
  await p.send('/in-use', { using: false, generation: 7 }, { key });
  assert.equal(p.heard.at(-1), 7, '順便說那一邊的資料是第幾代');
});

test('更新：馬上回答、在背景做；正在做、盤中先說，再按一次才做', linux, async (t) => {
  let refusal: string | undefined;
  let open = true;
  let finish: () => void = () => undefined;
  const asked: boolean[] = [];
  const p = await panel(t, { marketOpen: async () => open, updater: { refusal: () => refusal, update: (anytime) => { asked.push(anytime); return new Promise((_, reject) => { finish = () => { reject(new Error('下載不到')); }; }); } } });
  const { key } = await p.pair();
  const update = async (anytime: boolean) => { const { body } = await p.send('/update', { anytime }, { key }); return body.code ?? 'ok'; };
  assert.equal(await update(false), 'market-open');
  assert.deepEqual(asked, []);
  assert.equal(await update(true), 'ok');
  finish();
  open = false;
  assert.equal(await update(false), 'ok');
  refusal = '已經在更新了';
  assert.equal(await update(true), 'not-now');
  assert.deepEqual(asked, [true, false]);
});

test('存金鑰：照轉給伺服器，它不收就照它的話說；只寫不讀，值不出現在任何回答與記錄裡', linux, async (t) => {
  const closed = await panel(t, { ask: (work) => work(async () => { throw new Error(REFUSED); }) });
  const { key: first } = await closed.pair();
  for (const name of SECRET_NAMES) assert.deepEqual((await closed.send('/set-secret', { name, value: FAKE }, { key: first })).body, { ok: false, code: 'failed', error: REFUSED });
  assert.ok(!closed.log.join().includes(FAKE));

  const kept = new Map<unknown, unknown>();
  const p = await panel(t, { ask: (work) => work(async (cmd, args) => { assert.equal(cmd, 'set-secret'); kept.set(args!.name, args!.value); return {}; }) });
  const { key } = await p.pair();
  const said: string[] = [];
  for (const name of SECRET_NAMES) said.push((await p.send('/set-secret', { name, value: FAKE }, { key })).raw.toString());
  assert.deepEqual([...kept], SECRET_NAMES.map((name) => [name, FAKE]));
  for (const name of Object.keys(panelActions({} as PanelActionOptions))) for (const args of [{}, { name: SECRET_NAMES[0] }]) said.push((await p.send(`/${name}`, args, { key })).raw.toString());
  assert.ok(!said.join().includes(FAKE) && !p.log.join().includes(FAKE));
});

test('log 與 K 棒的檔：只給清單上的名稱，不給路徑、捷徑、別的檔；內容一模一樣', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  const [logs, kbars] = [join(p.data, 'logs'), join(p.data, 'kbars')];
  assert.deepEqual([(await p.send('/logs', {}, { key })).body.result, (await p.send('/kbars', {}, { key })).body.result], [[], null]);
  for (const dir of [logs, kbars]) fs.mkdirSync(dir);
  const outside = join(p.data, 'private.txt');
  fs.writeFileSync(outside, FAKE);
  fs.writeFileSync(join(logs, 'istock-2026-12-28.log'), '');
  fs.writeFileSync(join(logs, 'istock-2026-12-29.log'), '一行\n');
  fs.writeFileSync(join(logs, 'other.log'), FAKE);
  fs.symlinkSync(outside, join(logs, 'istock-2026-12-30.log'));
  execFileSync('mkfifo', [join(logs, 'istock-2026-12-31.log')]);
  const whole = await p.send('/log', { name: 'istock-2026-12-29.log' }, { key });
  assert.deepEqual([whole.raw.toString(), whole.headers['content-length']], ['一行\n', '7'], '先說多長，斷在一半看得出來');
  assert.deepEqual((({ status, raw }) => [status, raw.length])(await p.send('/log', { name: 'istock-2026-12-28.log' }, { key })), [200, 0]);
  for (const name of ['istock-2026-12-30.log', 'istock-2026-12-31.log', 'other.log', '../private.txt', 'istock-2020-01-01.log', '', `${logs}/istock-2026-12-29.log`]) {
    const { status, body } = await p.send('/log', { name }, { key });
    assert.deepEqual([status, body.code], [409, 'no-file'], name);
  }

  const big = Buffer.alloc(3 << 20, 'kbar');
  const text = JSON.stringify({ full: { name: 'kbars-full.sqlite' }, updates: [{ name: 'kbars-2026-12-27.sqlite' }, { name: 'kbars-2026-12-28.sqlite' }, { name: '../private.txt' }, null], minute: { files: [{ name: 'kbars-1m-2026-12.sqlite' }] } }, null, 1);
  fs.writeFileSync(join(kbars, 'manifest.json'), text);
  fs.writeFileSync(join(kbars, 'kbars-full.sqlite'), big);
  fs.writeFileSync(join(kbars, 'kbars-1m-2026-12.sqlite'), 'x');
  fs.writeFileSync(join(kbars, 'kbars-old.sqlite'), 'x');
  assert.equal((await p.send('/kbars', {}, { key })).body.result, text);
  assert.ok((await p.send('/kbar', { name: 'kbars-full.sqlite' }, { key })).raw.equals(big));
  fs.writeFileSync(join(kbars, 'kbars-2026-12-27.sqlite'), 'y');
  assert.equal((await p.send('/kbar', { name: 'kbars-1m-2026-12.sqlite' }, { key })).raw.toString(), 'x');
  assert.equal((await p.send('/kbar', { name: 'kbars-2026-12-27.sqlite' }, { key })).raw.toString(), 'y');
  for (const name of ['../private.txt', 'kbars-old.sqlite', 'kbars-2026-12-28.sqlite', 'manifest.json']) assert.equal((await p.send('/kbar', { name }, { key })).body.code, 'no-file', name);
  assert.ok(await until(() => leftOpen(p.data).length === 0), `檔案都有關掉：${leftOpen(p.data).join()}`);
});

test('拿檔案拿到一半，那個面板被撤銷：當下就斷；別的面板照拿', linux, async (t) => {
  const p = await panel(t);
  const [a, b] = [await p.pair(), await p.pair()];
  fs.mkdirSync(join(p.data, 'logs'));
  const size = 64 << 20;
  fs.writeFileSync(join(p.data, 'logs/istock-2026-12-29.log'), Buffer.alloc(size, 'x'));
  /** 收到第一段就停住不讀，等叫了才繼續。 */
  const slow = (key: string) => new Promise<{ go(): Promise<number | 'cut'> }>((resolve) => {
    const asked = request({ socketPath: p.socketPath, path: '/log', method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'Content-Type': 'application/json', Authorization: `Bearer ${key}` } }, (response) => {
      let length = 0;
      response.pause();
      resolve({ go: () => new Promise((done) => {
        response.on('data', (chunk: Buffer) => { length += chunk.length; });
        response.on('end', () => { done(length); });
        response.on('error', () => { done('cut'); });
        response.resume();
      }) });
    });
    asked.end(JSON.stringify({ name: 'istock-2026-12-29.log' }));
  });
  const [one, two] = [await slow(a.key), await slow(b.key)];
  p.keys.revoke(a.id);
  assert.deepEqual([await one.go(), await two.go()], ['cut', size]);
  assert.ok(await until(() => leftOpen(p.data).length === 0), '檔案都有關掉');
});

test('放資料包進來：整個檔原封不動交過去，不是檔的不收；沒有鑰匙的不讀；送到一半被撤銷或斷線就放棄', linux, async (t) => {
  const p = await panel(t);
  const [a, b] = [await p.pair(), await p.pair()];
  const file = { 'Content-Type': 'application/octet-stream' };
  const big = Buffer.alloc(3 << 20, 'data');
  assert.deepEqual((await p.send('/import', undefined, { key: a.key, headers: file, raw: big })).body, { ok: true, result: { generation: 3 } });
  assert.deepEqual((await p.send('/import-discard', undefined, { key: a.key, headers: file, raw: 'x' })).body, { ok: true, result: { generation: 3 } });
  assert.deepEqual([p.did, p.received[0]!.equals(big), p.received[1]!.toString()], [['take false', 'take true'], true, 'x']);
  assert.deepEqual((await p.send('/import', {}, { key: a.key })).body.code, 'bad-args');
  assert.equal((await p.send('/import', undefined, { headers: file, raw: 'x' })).status, 401);
  assert.equal((await p.send('/start', undefined, { key: a.key, headers: file, raw: '{}' })).status, 400, '一般的動作不收檔');
  assert.deepEqual((await p.send('/export', {}, { key: a.key })).body, { ok: false, code: 'no-data', error: '還沒有使用者的資料' });
  assert.deepEqual([(await p.send('/user-data', {}, { key: a.key })).body, (await p.send('/use-this-data', {}, { key: a.key })).body.result], [{ ok: true, result: null }, { generation: 9 }]);
  assert.equal(p.did.length, 3);

  /** 送一段就停在那裡。 */
  const half = (key: string) => {
    const asked = request({ socketPath: p.socketPath, path: '/import', method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, ...file, Authorization: `Bearer ${key}`, 'Content-Length': '1000' } });
    const cut = new Promise((resolve) => { asked.on('error', () => { resolve('cut'); }); asked.on('response', () => { resolve('answered'); }); });
    asked.write('half');
    return { asked, cut };
  };
  const one = half(a.key);
  assert.ok(await until(() => p.did.length === 4));
  p.keys.revoke(a.id);
  assert.equal(await one.cut, 'cut');
  const two = half(b.key);
  assert.ok(await until(() => p.did.length === 5));
  two.asked.destroy();
  assert.ok(await until(() => p.log.filter((line) => /放進使用者資料包：沒有做/.test(line)).length === 2), p.log.join('\n'));
  assert.equal(p.received.length, 2, '不完整的沒有當成收完');
  assert.deepEqual(p.still, [true, true]);
  // 收完了、排隊等著放的時候被撤銷。
  let go = () => { /* 還沒開始等 */ };
  p.slow.now = new Promise((resolve) => { go = resolve; });
  const queued = p.send('/import', undefined, { key: b.key, headers: file, raw: 'x' }).catch(() => 'cut');
  assert.ok(await until(() => p.received.length === 3));
  p.keys.revoke(b.id);
  go();
  assert.equal(await queued, 'cut');
  assert.deepEqual(p.still, [true, true, false]);
});

test('帳務：鑰匙不進記錄；做檔的時候面板被撤銷就不送，檔也關掉', linux, async (t) => {
  const p = await panel(t);
  const [a, b] = [await p.pair(), await p.pair()];
  const file = { 'Content-Type': 'application/octet-stream' };
  assert.equal((await p.send('/accounting-backup', { key: BOOK_KEY }, { key: a.key })).raw.toString(), '帳');
  assert.deepEqual((await p.send('/accounting-backup-done', {}, { key: a.key })).body, { ok: true, result: null });
  assert.deepEqual((await p.send('/accounting-put', undefined, { key: a.key, headers: file, raw: 'x' })).body, { ok: true, result: null });
  assert.deepEqual((await p.send('/accounting-merge', { key: BOOK_KEY, same: ['sinopac-S1', 'sinopac-F2'] }, { key: a.key })).body, { ok: true, result: { fetches: 1 } });
  assert.deepEqual(p.did, ['books 44', 'books done', 'books put', 'books merge 44 sinopac-S1,sinopac-F2']);
  let go = () => { /* 還沒開始等 */ };
  p.slow.now = new Promise((resolve) => { go = resolve; });
  const asked = p.send('/accounting-backup', { key: BOOK_KEY }, { key: b.key });
  assert.ok(await until(() => p.did.length === 5));
  p.keys.revoke(b.id);
  go();
  const { status, raw } = await asked;
  assert.deepEqual([status, raw.toString()], [401, '{"ok":false}']);
  assert.ok(await until(() => leftOpen(p.app).length === 0), '檔案有關掉');
  assert.ok(!p.log.join('\n').includes(BOOK_KEY));
  // 面板不等了：告訴做檔的，做好的檔也關掉；好好送完的不算。
  assert.deepEqual(p.gone.map((one) => one.aborted), [false, false, false]);
  p.slow.now = new Promise((resolve) => { go = resolve; });
  const left = request({ socketPath: p.socketPath, path: '/accounting-backup', method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'Content-Type': 'application/json', Authorization: `Bearer ${a.key}` } });
  left.on('error', () => undefined);
  left.end(JSON.stringify({ key: BOOK_KEY }));
  assert.ok(await until(() => p.gone.length === 4));
  left.destroy();
  assert.ok(await until(() => p.gone[3]!.aborted));
  // 先等檔真的做好、開著（寫檔和打開是同一步），再等它關掉：不然還沒打開就查，沒關也會過。
  fs.rmSync(join(p.app, 'books'));
  go();
  assert.ok(await until(() => fs.existsSync(join(p.app, 'books'))));
  assert.ok(await until(() => leftOpen(p.app).length === 0), `檔案有關掉：${leftOpen(p.app).join()}`);
});

test('慢慢送的：一般的內容過了時限就切斷，沒有鑰匙的也一樣；整個檔慢一點沒關係；回答很慢不算', linux, async (t) => {
  const p = await panel(t, { power: { start: async () => undefined, stop: () => new Promise((resolve) => { setTimeout(resolve, 400); }), standby: async () => undefined } }, undefined, 150);
  const { key } = await p.pair();
  const slow = (path: string, type: string) => new Promise((resolve) => {
    const asked = request({ socketPath: p.socketPath, path, method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'Content-Type': type, Authorization: `Bearer ${key}`, 'Content-Length': '2' } }, (response) => { response.resume(); resolve(response.statusCode); });
    asked.on('error', () => { resolve('cut'); });
    asked.write('{');
    setTimeout(() => { asked.end('}'); }, 400);
  });
  assert.deepEqual(await Promise.all([slow('/pair', 'application/json'), slow('/status', 'application/json'), slow('/import', 'application/octet-stream')]), ['cut', 'cut', 200]);
  assert.equal((await p.send('/stop', {}, { key })).status, 200, '停止要等停乾淨');
  assert.equal(p.server.requestTimeout, 600_000, '整個檔最多 10 分鐘');
});

test('裝置：伺服器停著也列得出來、撤銷得了，下次開伺服器就不能用；資料的格式不一樣不動；開著就問伺服器', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  assert.equal((await p.send('/devices', {}, { key })).body.code, 'server-off', '還沒有資料庫');
  assert.equal(fs.existsSync(join(p.data, 'userdata.sqlite')), false, '不會自己建一個空的');
  const storage = await openStorage({ dir: p.data });
  for (const id of ['aa', 'bb']) await storage.addDevice({ id, label: 'iPhone', keyHash: Buffer.alloc(32, id), createdAt: 1000 } as Parameters<typeof storage.addDevice>[0]);
  await storage.close();
  const { result } = (await p.send('/devices', {}, { key })).body;
  assert.deepEqual(result.map((d: { id: string; revoked: boolean }) => [d.id, d.revoked]), [['aa', false], ['bb', false]]);
  assert.deepEqual(Object.keys(result[0]).sort(), ['createdAt', 'id', 'label', 'lastSeenAt', 'revoked'], '不說鑰匙的雜湊');
  assert.equal((await p.send('/revoke-device', { id: 'aa' }, { key })).status, 200);
  assert.deepEqual((await p.send('/devices', {}, { key })).body.result.map((d: { revoked: boolean }) => d.revoked), [true, false]);
  for (const id of ['aa', 'cc']) assert.equal((await p.send('/revoke-device', { id }, { key })).body.code, 'no-device', id);
  assert.deepEqual(leftOpen(p.data), [], '資料庫有關掉');
  const again = await openStorage({ dir: p.data });
  assert.deepEqual((await again.listDevices()).map((d) => [d.id, d.revokedAt !== undefined]), [['aa', true], ['bb', false]]);
  assert.ok(Math.abs((await again.listDevices())[0]!.revokedAt! / 1000 - Date.now()) < 60_000, '時間的單位和伺服器自己撤銷的一樣');
  await again.close();

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(p.data, 'userdata.sqlite'));
  db.exec("UPDATE meta SET value = '99999' WHERE key = 'format'");
  db.close();
  assert.match((await p.send('/revoke-device', { id: 'bb' }, { key })).body.error, /格式/);

  const asked: string[] = [];
  const ask = <T>(work: (call: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) => Promise<T>) => work(async (cmd, args) => { asked.push(`${cmd} ${JSON.stringify(args ?? {})}`); return [{ id: 'bb', revoked: false }]; });
  // 載入程式的時候伺服器開起來了：不能改資料庫，要問它。
  let on = false;
  const starting = createHostDevices({ dataDir: p.data, stopped: () => !on, ask });
  const revoking = starting.revoke('bb');
  on = true;
  await revoking;
  assert.deepEqual(asked, ['devices {}', 'revoke {"id":"bb"}']);
});

test('主機哪一天停止安全更新：由面板給、存得住、清得掉；到期前六個月起提醒，過期之後也一直提醒', linux, async (t) => {
  const p = await panel(t);
  const { key } = await p.pair();
  assert.equal(readSupportEnds(p.data), undefined);
  await p.send('/support-ends', { day: '2031-08-31' }, { key });
  assert.equal(readSupportEnds(p.data), '2031-08-31');
  await p.send('/support-ends', { day: null }, { key });
  assert.equal(readSupportEnds(p.data), undefined);
  fs.writeFileSync(join(p.data, 'host.json'), '{"supportEnds":"soon"}');
  assert.equal(readSupportEnds(p.data), undefined);
});

test('提醒的日子照台北的日期算；那個月沒有這一天就從月底起', () => {
  const taipei = (text: string) => Date.parse(`${text}+08:00`);
  for (const [day, last, first] of [
    ['2031-10-15', '2031-04-14T23:59:59', '2031-04-15T00:00:00'], ['2031-08-31', '2031-02-27T23:59:59', '2031-02-28T00:00:00'], ['2031-03-01', '2030-08-31T23:59:59', '2030-09-01T00:00:00'],
  ] as const) assert.deepEqual([supportEndsSoon(day, taipei(last)), supportEndsSoon(day, taipei(first)), supportEndsSoon(day, taipei('2040-01-01T00:00:00'))], [false, true, true], day);
  for (const bad of ['2031-2-3', '2031-02-29', '', 'soon', 20310101, null, '1999-01-01']) assert.equal(isDay(bad), false, String(bad));
  assert.equal(isDay('2032-02-29'), true);
});
