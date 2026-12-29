// 控制面板連主機的那一半（tools/panel-host/）：接上真的管家、真的 HTTPS（自己的 CA）與兩邊真的資料夾。
// 這台電腦的 Windows 服務是假的（只記開著沒）；要系統管理員身分的那一步直接在這裡跑（tools/panel-host/elevated.mjs）。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { SwitchOptions } from '../src/platform/linux/manager/switch.ts';
import type { WiringOptions } from '../src/platform/linux/manager/wiring.ts';
import { generationOf } from '../src/storage/generation.ts';
import { readPackage } from '../src/storage/user-package.ts';
import { openStorage } from '../src/storage/storage.ts';
import { tempDir } from './harness.ts';
import { forwarded, group, HOST, linux, running, wired } from './manager-harness.ts';
import { startServer } from './server-harness.ts';

const load = (name: string) => import(new URL(`../../../tools/${name}`, import.meta.url).href) as Promise<any>;
const { createClient } = await load('panel-host/client.mjs');
const { perform } = await load('panel-host/elevated.mjs');
const { createHelper } = await load('panel-host/helper.mjs');
const { openStore } = await load('panel-host/store.mjs');

const ADDRESS = `https://${HOST}:8443`;
const DAY = 24 * 3_600_000;

/** 自己簽的憑證，只給這一次測試。 */
function certificate(dir: string, name: string) {
  const [key, cert] = [join(dir, `${name}.key`), join(dir, `${name}.crt`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-keyout', key, '-out', cert, '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`], { stdio: 'ignore' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

async function office(t: TestContext, { source = 'sinopac', power = {}, connected = true }: { source?: WiringOptions['source']; power?: Partial<SwitchOptions>; connected?: boolean } = {}) {
  const w = await wired(t, power);
  w.wires.source = source;
  const { wire } = await import('../src/platform/linux/manager/wiring.ts');
  const wiring = wire(w.wires);
  forwarded(w.layout);
  w.at.usable = true;
  const inner = await wiring.openPanel();
  const tls = certificate(tempDir(t), HOST);
  /** 中間的網路：up 照轉、down 連不上、lost 做了但回答沒送到。每個動作都記下來。 */
  const net = { mode: 'up' as 'up' | 'down' | string, asked: [] as string[], before: undefined as undefined | ((name: string) => void | Promise<void>) };
  const outer = createServer(tls, (req, res) => {
    void (async () => {
      const name = req.url!.slice(1);
      await net.before?.(name);
      if (net.mode === 'down') { req.socket.destroy(); return; }
      net.asked.push(name);
      const pass = request({ socketPath: join(w.layout.sockets, 'manager.sock'), path: req.url, method: req.method, agent: false, headers: { ...req.headers, host: 'localhost', 'x-forwarded-host': `${HOST}:8443`, 'x-forwarded-for': 'device-a' } }, (answer) => {
        if (net.mode === name) { net.mode = 'up'; req.socket.destroy(); answer.resume(); return; }
        res.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(res);
      });
      pass.on('error', () => { req.socket.destroy(); });
      req.pipe(pass);
    })();
  });
  await new Promise<void>((resolve) => { outer.listen(0, '127.0.0.1', resolve); });
  t.after(() => { outer.close(); outer.closeAllConnections(); inner?.close(); });
  const { port } = outer.address() as AddressInfo;
  const reach = { hostname: '127.0.0.1', port, servername: HOST, ca: tls.cert };

  // 這台電腦。
  const home = tempDir(t);
  const laptop = tempDir(t);
  const pc = { state: 'off', declined: false, jobs: [] as string[], revoked: [] as string[], fails: false };
  const move = (action: string) => { if (pc.fails) return false; pc.state = action === 'Start' ? 'running' : 'off'; return true; };
  const local = {
    state: async () => pc.state,
    start: async () => move('Start'),
    stop: async () => move('Stop'),
    elevate: async (job: { do: string }) => {
      if (pc.declined) return { ok: false, code: 'declined', error: '沒有做' };
      pc.jobs.push(job.do);
      return perform({ ...job, service: 'istock', dataDir: laptop }, { power: move });
    },
    devices: async () => undefined as unknown,
    revoke: async (id: string) => { pc.revoked.push(id); return true; },
  };
  const file = join(home, 'host-istock.json');
  const protection = { protect: async (text: string) => Buffer.from(text).toString('hex'), unprotect: async (text: string) => Buffer.from(text, 'hex').toString() };
  const clock = { now: Date.now() };
  const events: any[] = [];
  const git = { code: 1, stdout: '' };
  const open = async () => {
    const store = openStore({ file, protection });
    const helper = createHelper({ store, local, folder: join(home, 'folder'), repo: home, capture: async () => git, env: { APPDATA: home }, emit: (event: unknown) => { events.push(event); }, connect: (options: object) => createClient({ ...options, tls: reach }), now: () => clock.now, wait: async () => {} });
    await helper.load();
    return { store, helper };
  };
  const { store, helper } = await open();
  const pair = async () => { const { code } = await wiring.control['pair-panel']!('') as { code: string }; return helper.run('connect', { address: ADDRESS, code }); };
  if (connected) {
    assert.deepEqual(await pair(), { ok: true, result: null });
    // 剛連上時主機還沒有資料：過一小時才會再試著備份。
    clock.now += 3_600_000;
  }
  const backups = () => { const dir = join(home, 'folder', fs.readdirSync(join(home, 'folder')).find((name) => name.startsWith('backups-'))!); return fs.readdirSync(dir).sort().map((name) => join(dir, name)); };
  const names = () => backups().map((path) => /(host|pc)-g\d+/.exec(path)![0]);
  return { ...w, wiring, net, reach, tls, home, laptop, pc, local, file, clock, events, git, open, store, helper, pair, backups, names, run: (name: string, args = {}) => helper.run(name, args) as Promise<any>, state: () => helper.state() };
}
type Office = Awaited<ReturnType<typeof office>>;
/** 資料夾裡的備份檔有哪幾組自選股。 */
const packed = async (t: TestContext, path: string) => { const dir = tempDir(t); fs.copyFileSync(path, join(dir, 'userdata.sqlite')); return group(dir); };
const hostOn = async (o: Office) => { await o.power.start(); assert.ok(await running(o)); await o.helper.tick(); };
const both = (o: Office) => [o.power.want, o.pc.state];

test('連接：網址、配對碼不對時說清楚；鑰匙存檔是加密的，重開還在；解不開、被撤銷、憑證不對各說各的', linux, async (t) => {
  const o = await office(t, { connected: false });
  assert.deepEqual(o.state(), { paired: false, pc: 'unknown' });
  await o.helper.tick();
  assert.deepEqual([o.state(), o.net.asked], [{ paired: false, pc: 'off' }, []], '沒連接過就不連');
  for (const address of ['http://x.ts.net:8443', `https://${HOST}`, `${ADDRESS}/x`, 'https://example.com:8443', '', undefined]) assert.equal((await o.run('connect', { address, code: 'ABCD2345' })).code, 'bad-address', String(address)); // leak-ok: 自編的測試主機名稱
  assert.equal((await o.run('connect', { address: ADDRESS, code: '' })).code, 'bad-code');
  assert.equal((await o.run('connect', { address: ADDRESS, code: 'ABCD2345' })).code, 'bad-code');
  assert.deepEqual(await o.pair(), { ok: true, result: null });
  const { id } = (await o.wiring.control.panels!('') as { id: string }[])[0]!;
  assert.deepEqual([o.store.data.host.address, o.store.data.host.id], [ADDRESS, id]);
  const key = await o.store.hostKey();
  assert.match(key, /^[\w-]{43}$/);
  assert.ok(!fs.readFileSync(o.file, 'utf8').includes(key) && !JSON.stringify(o.events).includes(key) && !JSON.stringify(o.events).includes(HOST), '鑰匙與網址不送給畫面');
  assert.deepEqual([o.state().paired, o.state().host.server, o.state().error], [true, 'off', null]);

  const again = await o.open();
  await again.helper.tick();
  assert.equal(again.helper.state().host.version, 'a'.repeat(40));
  // 不是這個帳號存的。
  o.store.save({ host: { ...o.store.data.host, key: 'zz' } });
  fs.writeFileSync(o.file, fs.readFileSync(o.file, 'utf8').replace('"zz"', '""'));
  const other = await o.open();
  await other.helper.tick();
  assert.equal(other.helper.state().error.code, 'key-lost');

  o.net.mode = 'down';
  await again.helper.tick();
  assert.equal(again.helper.state().error.code, 'unreachable');
  assert.equal(again.helper.state().host, null, '不拿舊的狀態充數');
  o.net.mode = 'up';
  await o.wiring.control['revoke-panel']!(id);
  await again.helper.tick();
  assert.equal(again.helper.state().error.code, 'bad-key');
  assert.deepEqual((await again.helper.run('disconnect')).result, { told: true, id });
  assert.equal(again.helper.state().paired, false);
});

test('憑證不是主機的（別的 CA、別的名稱）：什麼都不送，鑰匙沒有出去', linux, async (t) => {
  const o = await office(t);
  const seen: string[] = [];
  const other = 'other-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
  for (const [name, trusted] of [[HOST, false], [other, true]] as const) {
    const fake = certificate(tempDir(t), name);
    const server = createServer(fake, (req, res) => { seen.push(String(req.headers.authorization)); res.end('{}'); });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    t.after(() => { server.close(); });
    const client = createClient({ address: ADDRESS, key: 'k', tls: { ...o.reach, ca: trusted ? fake.cert : o.tls.cert, port: (server.address() as AddressInfo).port } });
    assert.equal((await client.call('status')).code, 'bad-cert', name);
  }
  assert.deepEqual(seen, []);
});

test('接手再換回：主機先停、資料跟著走、兩台沒有同時開過；每一份都留了備份', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  // 每次有人要問主機時看一眼：兩邊不能都開著。
  const together: string[] = [];
  o.net.before = (name) => { if (o.power.server.state !== 'off' && o.pc.state === 'running') together.push(name); };
  assert.deepEqual(await o.run('take-over'), { ok: true, result: { generation: 1 } });
  assert.deepEqual([both(o), o.pc.jobs, generationOf(o.laptop), o.state().holder], [['standby', 'running'], ['take'], 1, 'pc']);
  assert.equal(o.state().host.inUse, true, '馬上就說了，不等 30 秒');
  assert.deepEqual([o.names(), (await o.run('take-over')).code], [['host-g0', 'host-g0'], 'pc-on'], '每天的、接手時的');
  o.pc.state = 'off';
  assert.deepEqual(await group(o.laptop, '電腦加的一組'), ['主機的', '電腦加的一組'].sort());
  o.pc.state = 'running';
  assert.equal((await o.run('start-host')).code, 'pc-on');

  assert.deepEqual(await o.run('hand-back'), { ok: true, result: { generation: 2 } });
  assert.deepEqual([both(o), generationOf(o.data), o.state().holder, o.state().pcOld], [['on', 'off'], 2, 'host', true]);
  assert.equal((await o.run('start-pc')).code, 'take-over-first', '電腦這一份舊了，不能直接開');
  assert.deepEqual(o.names(), ['host-g0', 'host-g0', 'host-g2', 'pc-g1']);
  await o.power.stop();
  assert.deepEqual(await group(o.data), ['主機的', '電腦加的一組'].sort());
  assert.deepEqual(together, []);
  assert.deepEqual([...new Set(o.events.map((event) => event.state.step).filter(Boolean))], ['ask-host', 'stop-host', 'pack', 'put', 'start-pc', 'stop-pc', 'start-host']);
  assert.equal(o.state().step, null);
});

test('兩邊都改過：先問、主機照樣開著；留哪一份都做得到，沒留的那一份找得回來', linux, async (t) => {
  for (const choice of ['host', 'pc']) {
    const o = await office(t);
    await group(o.data, '主機');
    await group(o.laptop, '這台電腦的');
    await hostOn(o);
    const asked = await o.run('take-over');
    assert.equal(asked.code, 'both-changed');
    assert.deepEqual([asked.compare.host.groups, asked.compare.pc.groups, both(o)], [1, 1, ['on', 'off']]);
    assert.ok(await running(o), '還沒選：主機開回去');
    assert.equal((await o.run('take-over', { choice })).ok, true, choice);
    assert.deepEqual(both(o), ['standby', 'running']);
    o.pc.state = 'off';
    assert.deepEqual(await group(o.laptop), [choice === 'host' ? '主機' : '這台電腦的']);
    if (choice === 'host') {
      const kept = fs.readdirSync(join(o.laptop, 'backups')).filter((name) => name.startsWith('userdata-before-generation'));
      assert.deepEqual(await packed(t, join(o.laptop, 'backups', kept[0]!)), ['這台電腦的']);
    } else assert.deepEqual(await packed(t, o.backups()[0]!), ['主機']);
  }
});

test('換回時主機也改過：電腦開回去、並排給人選；留主機的時電腦那份在備份，留電腦的時主機自己備份', linux, async (t) => {
  for (const choice of ['host', 'pc']) {
    const o = await office(t);
    await group(o.data, '原本');
    await hostOn(o);
    assert.equal((await o.run('take-over')).ok, true);
    o.pc.state = 'off';
    await group(o.laptop, '電腦加的一組');
    o.pc.state = 'running';
    await group(o.data, '主機加的');
    const asked = await o.run('hand-back');
    assert.equal(asked.code, 'both-changed');
    assert.deepEqual([asked.compare.host.groups, asked.compare.pc.groups, both(o)], [2, 2, ['standby', 'running']], '沒選之前電腦照樣能用');
    assert.equal((await o.run('hand-back', { choice })).ok, true);
    assert.deepEqual(both(o), ['on', 'off']);
    await o.power.stop();
    assert.deepEqual(await group(o.data), ['原本', choice === 'host' ? '主機加的' : '電腦加的一組'].sort());
    if (choice === 'host') assert.deepEqual(await packed(t, o.backups().find((path) => path.includes('pc-g1'))!), ['原本', '電腦加的一組'].sort());
    else assert.deepEqual(await packed(t, join(o.data, 'backups', fs.readdirSync(join(o.data, 'backups')).find((name) => name.startsWith('userdata-before-generation'))!)), ['原本', '主機加的'].sort());
  }
});

test('連不到主機：不確定就不開；說確定了才用備份；按的時候又連得到，就走平常的，拿最新的', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '備份那時');
  await hostOn(o);
  assert.deepEqual(o.names(), ['host-g0'], '連上就做了今天的備份');
  await o.power.server.stop();
  await group(o.data, '備份之後加的');
  await o.power.start();
  o.net.mode = 'down';
  const asked = await o.run('take-over');
  assert.deepEqual([asked.code, asked.backup.info.groups, o.pc.state], ['unreachable', 1, 'off']);
  // 又連得到了：勾了「確定」也先停主機、拿新的。
  o.net.mode = 'up';
  assert.equal((await o.run('take-over', { sure: true })).ok, true);
  assert.deepEqual(both(o), ['standby', 'running']);
  o.pc.state = 'off';
  assert.deepEqual(await group(o.laptop), ['備份之後加的', '備份那時'].sort());

  const p = await office(t);
  await group(p.data, '備份那時');
  await hostOn(p);
  p.net.mode = 'down';
  assert.equal((await p.run('take-over', { sure: true })).ok, true);
  assert.deepEqual([p.pc.state, p.state().holder, p.state().error.code], ['running', 'pc', 'unreachable']);
  // 主機回來了：30 秒內說到，它就待命。
  p.net.mode = 'up';
  await p.helper.tick();
  await p.helper.tick();
  assert.deepEqual([both(p), p.state().host.newest], [['standby', 'running'], 1]);
  p.pc.state = 'off';
  assert.deepEqual(await group(p.laptop), ['備份那時']);
});

test('中途沒做成：按「否」、拿不到資料包時主機開回去；電腦沒開好、停不下來都說得出來，按開始接著做', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.pc.declined = true;
  assert.equal((await o.run('take-over')).code, 'declined');
  assert.ok(await running(o));
  assert.deepEqual([both(o), o.state().holder], [['on', 'off'], null]);
  o.pc.declined = false;
  o.net.mode = 'export';
  assert.equal((await o.run('take-over')).code, 'unreachable');
  assert.deepEqual(both(o), ['on', 'off']);
  o.pc.fails = true;
  assert.equal((await o.run('take-over')).code, 'not-started');
  assert.deepEqual([both(o), o.state().holder], [['standby', 'off'], 'pc'], '資料已經在電腦：主機不能再開舊的');
  o.pc.fails = false;
  assert.deepEqual(await o.run('start-pc'), { ok: true, result: {} });
  assert.deepEqual(both(o), ['standby', 'running']);
  // 換回時按「否」：電腦照開。
  o.pc.declined = true;
  assert.equal((await o.run('hand-back')).code, 'declined');
  o.pc.declined = false;
  o.pc.fails = true;
  assert.equal((await o.run('hand-back')).code, 'not-stopped');
  assert.deepEqual([both(o), generationOf(o.data)], [['standby', 'running'], 0]);
  o.pc.fails = false;
  // 主機放好了、回答沒送到：不再送一次，接著開。
  o.net.mode = 'import';
  o.net.asked.length = 0;
  assert.deepEqual(await o.run('hand-back'), { ok: true, result: { generation: 2 } });
  assert.deepEqual([both(o), o.net.asked.filter((name) => name === 'import').length], [['on', 'off'], 1]);
});

test('換回時主機連不到、放的時候斷線：電腦照開，資料還是電腦的', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  o.net.mode = 'down';
  assert.deepEqual([(await o.run('hand-back')).code, o.pc.state], ['unreachable', 'running']);
  o.net.mode = 'up';
  o.net.before = (name) => { if (name === 'import') o.net.mode = 'down'; };
  assert.equal((await o.run('hand-back')).code, 'unreachable');
  assert.deepEqual([o.pc.state, o.state().holder], ['running', 'pc']);
  o.net.mode = 'up';
  o.net.before = undefined;
  // 電腦的早就停好了也換得回去。
  assert.deepEqual([(await o.run('stop-pc')).ok, o.pc.state], [true, 'off']);
  assert.deepEqual(await o.run('hand-back'), { ok: true, result: { generation: 2 } });
  assert.equal((await o.run('hand-back')).code, 'host-on', '主機開著、電腦關著：沒有東西要換');
});

test('用模擬行情試跑的主機：不換來換去、不叫它待命、不備份、不同步 K 棒；開關照用', linux, async (t) => {
  const o = await office(t, { source: 'sim' });
  await group(o.data, '試跑的');
  o.pc.state = 'running';
  await o.helper.tick();
  assert.deepEqual([o.state().trial, o.state().backup], [true, { at: null, late: false }]);
  assert.deepEqual(await o.run('start-host'), { ok: true, result: null });
  assert.ok(await running(o));
  for (let i = 0; i < 3; i++) { o.clock.now += 60_000; await o.helper.tick(); }
  assert.deepEqual([both(o), o.net.asked.filter((name) => ['in-use', 'export', 'standby'].includes(name))], [['on', 'running'], []]);
  assert.equal((await o.run('hand-back')).code, 'trial');
  assert.equal((await o.run('back-up')).code, 'trial');
  assert.equal((await o.run('kbars', { dir: tempDir(t) })).code, 'trial');
  o.pc.state = 'off';
  assert.equal((await o.run('take-over')).code, 'trial');
  assert.deepEqual([both(o), o.pc.jobs], [['on', 'off'], []]);
  assert.deepEqual([await o.run('stop-host'), o.power.want], [{ ok: true, result: null }, 'off']);
});

test('每 30 秒說一次在用；一天備份一次，留 14 份、看不懂的不留；資料在電腦時不備份；太久沒備份要提醒', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await o.helper.tick();
  assert.equal(o.names().length, 1);
  for (let i = 0; i < 20; i++) { o.clock.now += 3_000; await o.helper.tick(); }
  assert.equal(o.names().length, 1);
  assert.ok(!o.net.asked.includes('in-use'));
  o.pc.state = 'running';
  o.net.asked.length = 0;
  for (let i = 0; i < 7; i++) { await o.helper.tick(); o.clock.now += 10_000; }
  assert.equal(o.net.asked.filter((name) => name === 'in-use').length, 3);
  o.pc.state = 'off';

  const dir = join(o.backups()[0]!, '..');
  const old = o.backups()[0]!;
  for (let i = 1; i <= 15; i++) fs.copyFileSync(old, join(dir, `host-g3-${String(1000 + i).padStart(13, '0')}.sqlite`));
  fs.writeFileSync(join(dir, 'my-notes.txt'), 'x');
  o.clock.now += DAY;
  assert.equal((await o.run('back-up')).ok, true);
  const left = fs.readdirSync(dir);
  assert.ok(left.includes('my-notes.txt'), '不是我們放的不動');
  assert.deepEqual([left.filter((name) => name.startsWith('host-g3')).length, left.filter((name) => name.startsWith('host-g0')).length], [14, 1], '比較舊的那一代就算比較晚做，也不擠掉新的；剛做好的那一份留著');

  o.net.mode = 'export';
  o.clock.now = Date.now() + 4 * DAY;
  await o.helper.tick();
  assert.equal(o.state().backup.late, true);
  const tries = o.net.asked.filter((name) => name === 'export').length;
  await o.helper.tick();
  assert.equal(o.net.asked.filter((name) => name === 'export').length, tries, '剛失敗過，隔一小時再試');
  o.clock.now += 3_600_000;
  await o.helper.tick();
  assert.equal(o.net.asked.filter((name) => name === 'export').length, tries + 1);

  o.store.save({ holder: 'pc' });
  assert.equal((await o.run('back-up')).code, 'pc-holds');
  o.clock.now += 9 * DAY;
  await o.helper.tick();
  assert.equal(o.state().backup.late, false, '現在用的是這台電腦：主機的舊資料不用備份');
});

test('撤銷：兩邊分開列；連不到、關著的先記著，連上時、開之前補做；同一支手機重新配對不受影響', linux, async (t) => {
  const o = await office(t);
  await hostOn(o);
  const real = await startServer(t, { dir: o.data });
  const [first, second] = [(await real.pair()).deviceId, (await real.pair()).deviceId];
  const laptop = await openStorage({ dir: o.laptop });
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  await laptop.addDevice({ id: mine, label: 'iPhone Safari', keyHash: new Uint8Array(32), createdAt: 1000 });
  await laptop.close();
  fs.mkdirSync(join(o.home, 'iStock'), { recursive: true });
  fs.writeFileSync(join(o.home, 'iStock/device-names.json'), JSON.stringify({ names: { [first]: '舊手機', [mine]: '舊手機' } }));
  const list = async () => (await o.run('devices')).result;
  const before = await list();
  assert.deepEqual([before.host.fresh, before.host.devices.map((d: any) => [d.id, d.name]).sort(), before.pc.known], [true, [[first, '舊手機'], [second, '']].sort(), false]);
  assert.equal((await o.run('revoke', { host: ['x'] })).code, 'bad-args');

  o.net.mode = 'down';
  assert.deepEqual((await o.run('revoke', { host: [first], pc: [mine] })).result, { host: 1, pc: 1 });
  const wait = await list();
  assert.deepEqual([wait.host.fresh, wait.host.devices.map((d: any) => d.id), wait.host.revoking, o.state().revoking], [false, [second], 1, { host: 1, pc: 1 }]);
  o.net.mode = 'up';
  await o.helper.tick();
  assert.deepEqual([o.state().revoking, real.devices.list().find((d) => d.id === first)!.revokedAt !== undefined], [{ host: 0, pc: 1 }, true]);
  assert.equal(JSON.parse(fs.readFileSync(join(o.home, 'iStock/device-names.json'), 'utf8')).names[first], undefined);

  // 早就撤銷了的算做到。
  assert.deepEqual((await o.run('revoke', { host: [first] })).result, { host: 0, pc: 0 });
  // 電腦那一邊：接手時先撤銷才開。
  assert.equal((await o.run('take-over')).ok, true);
  o.pc.state = 'off';
  const after = await openStorage({ dir: o.laptop });
  assert.ok((await after.listDevices())[0]!.revokedAt !== undefined);
  await after.close();
  assert.deepEqual([o.state().revoking.pc, o.pc.revoked], [0, []]);
  // 不經面板開起來的：看到就撤銷。
  o.store.save({ revoke: { host: [], pc: [mine] } });
  o.pc.state = 'running';
  await o.helper.tick();
  assert.deepEqual([o.pc.revoked, o.state().revoking.pc], [[mine], 0]);
});

test('K 棒：只抓變動的、對過雜湊；斷線時已經抓好的留著、下次接著抓；記錄檔照主機的清單', linux, async (t) => {
  const o = await office(t);
  await o.helper.tick();
  const dir = tempDir(t);
  assert.equal((await o.run('kbars', { dir })).code, 'no-kbars');
  const { createHash } = await import('node:crypto');
  const out = join(o.data, 'kbars');
  fs.mkdirSync(out, { recursive: true });
  const put = (name: string, text: string) => { fs.writeFileSync(join(out, name), text); return { name, sha256: createHash('sha256').update(text).digest('hex'), bytes: text.length }; };
  const publish = (updates: object[]) => { fs.writeFileSync(join(out, 'manifest.json'), JSON.stringify({ format: 'istock-kbars', updates })); };
  const [a, b, c] = [put('kbars-day-a.sqlite', 'aaaa'), put('kbars-day-b.sqlite', 'bb'), put('kbars-day-c.sqlite', 'c')];
  publish([a, b]);
  fs.writeFileSync(join(dir, 'mine.txt'), 'x');
  fs.writeFileSync(join(dir, 'kbars-1m-old.sqlite'), 'minute');
  const first = await o.run('kbars', { dir });
  assert.deepEqual([first.ok, first.result?.copied, first.result?.bytes, first.error], [true, 2, 6, undefined]);
  assert.deepEqual([o.state().kbars.dir, o.state().kbars.at, o.state().kbars.doing], [dir, o.clock.now, null]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['kbars-1m-old.sqlite', 'kbars-day-a.sqlite', 'kbars-day-b.sqlite', 'manifest.json', 'mine.txt']);
  o.net.asked.length = 0;
  publish([a, c]);
  // 抓到一半斷線：不一個一個等。
  o.net.before = (name) => { if (name === 'kbar') o.net.mode = 'down'; };
  assert.equal((await o.run('kbars')).code, 'unreachable');
  assert.ok(JSON.parse(fs.readFileSync(join(dir, 'manifest.json'), 'utf8')).updates.length === 2 && fs.existsSync(join(dir, 'kbars-day-b.sqlite')), '沒做完：原本的一個不少');
  o.net.before = undefined;
  o.net.mode = 'up';
  o.net.asked.length = 0;
  assert.equal((await o.run('kbars')).result.copied, 1);
  assert.deepEqual([o.net.asked.filter((name) => name === 'kbar').length, fs.existsSync(join(dir, 'kbars-day-b.sqlite'))], [1, false]);
  // 主機上的檔和清單對不上。
  publish([a, { ...c, sha256: a.sha256 }]);
  assert.equal((await o.run('kbars')).ok, false);
  publish([{ ...a, name: '../evil.sqlite' }]);
  assert.equal((await o.run('kbars')).code, 'bad-answer');
  o.store.save({ holder: 'pc' });
  assert.equal((await o.run('kbars')).code, 'pc-holds');

  fs.mkdirSync(join(o.data, 'logs'), { recursive: true });
  for (const day of ['2026-12-28', '2026-12-29']) fs.writeFileSync(join(o.data, 'logs', `istock-${day}.log`), day);
  const { folder } = (await o.run('logs')).result;
  assert.deepEqual(fs.readdirSync(folder).sort(), ['istock-2026-12-28.log', 'istock-2026-12-29.log']);
  fs.rmSync(join(o.data, 'logs/istock-2026-12-28.log'));
  fs.writeFileSync(join(folder, 'mine.log'), 'x');
  fs.writeFileSync(join(o.data, 'logs/istock-2026-12-29.log'), 'longer');
  await o.run('logs');
  assert.deepEqual([fs.readdirSync(folder).sort(), fs.readFileSync(join(folder, 'istock-2026-12-29.log'), 'utf8')], [['istock-2026-12-29.log', 'mine.log'], 'longer']);
});

test('同時只做一件；其他動作照轉：更新、關上收金鑰、停止安全更新的日期；兩邊的版本誰新', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  const [one, two] = await Promise.all([o.run('take-over'), o.run('stop-host')]);
  assert.deepEqual([one.ok, two.code], [true, 'busy']);
  o.at.open = false;
  assert.deepEqual([(await o.run('update')).ok, o.updates], [true, [false]]);
  o.at.open = true;
  assert.equal((await o.run('update')).code, 'market-open');
  assert.equal((await o.run('update', { anytime: true })).ok, true);
  assert.deepEqual((await o.run('keys-close')).result, { kind: 'closed' });
  await o.run('support-ends', { day: '2031-01-31' });
  assert.equal(o.state().host.supportEnds, '2031-01-31');
  assert.equal((await o.run('keys-allow')).code, 'no-action');
  assert.equal((await o.run('set-secret', { name: 'sinopac.api-key', value: 'x' })).ok, false); // leak-ok: 保管處裡的名稱，不是金鑰

  for (const [code, stdout, expected] of [[1, '', null], [0, 'a'.repeat(40), 'same'], [0, 'b'.repeat(40), 'host-old']] as const) {
    Object.assign(o.git, { code, stdout });
    const { helper } = await o.open();
    await helper.tick();
    assert.equal(helper.state().versions, expected);
  }
  assert.equal(readPackage(o.backups()[0]!).generation, 0);
});
