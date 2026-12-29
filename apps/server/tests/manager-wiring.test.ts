// 管家的接線（manager/wiring.ts）：面板與終端機的動作真的接到開關、伺服器、資料夾上。開關用真的子程序，伺服器是真的（同一個資料夾、同一個管理通道）。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readSupportEnds } from '../src/platform/linux/host-facts.ts';
import { allowKeyTrial, createKeyGate, readKeyGate } from '../src/platform/linux/key-gate.ts';
import { askManager, listenControl } from '../src/platform/linux/manager/control.ts';
import type { Launch } from '../src/platform/linux/manager/launch.ts';
import { layoutArgs } from '../src/platform/linux/manager/layout.ts';
import { SECRET_NAMES } from '../src/platform/linux/manager/panel-actions.ts';
import { createSwitch } from '../src/platform/linux/manager/switch.ts';
import type { SwitchOptions } from '../src/platform/linux/manager/switch.ts';
import { wire } from '../src/platform/linux/manager/wiring.ts';
import type { WiringOptions } from '../src/platform/linux/manager/wiring.ts';
import { SERVE_STATUS_FILE } from '../src/platform/shared.ts';
import { PRIVATE_HOST_SETTING } from '../src/server.ts';
import { generationOf } from '../src/storage/generation.ts';
import { lockDir } from '../src/storage/lock.ts';
import { exportPackage, importPackage, PACKAGE_MAX, readPackage } from '../src/storage/user-package.ts';
import { openStorage } from '../src/storage/storage.ts';
import { tempDir } from './harness.ts';
import { startServer, until } from './server-harness.ts';

const linux = { skip: process.platform === 'linux' ? false : '只在 Linux 跑', timeout: 60_000 };
const HOST = 'example-host.example.ts.net'; // leak-ok: 自編的測試主機名稱
const FAKE = 'fake-credential-3a-Zx7Nq2Bt5Lw9'; // leak-ok: 自編的假金鑰

async function wired(t: TestContext, change: Partial<SwitchOptions> = {}) {
  const make = (mode: number) => { const dir = tempDir(t); fs.chmodSync(dir, mode); return dir; };
  const [app, data, sockets, serveStatus] = [make(0o700), make(0o700), make(0o750), make(0o755)];
  const layout = { app, data, sockets, serveStatus, keys: '/none', ask: '/none', build: '/none', version: 'a'.repeat(40) }; // leak-ok: 資料夾，不是金鑰
  fs.writeFileSync(join(serveStatus, SERVE_STATUS_FILE), JSON.stringify({ Web: { [`${HOST}:443`]: {}, [`${HOST}:8443`]: {} } }));
  const log: string[] = [];
  const exits: number[] = [];
  const options: SwitchOptions = {
    file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: app, healthy: () => Promise.resolve(true), strays: () => [], log() {}, stopMs: 3000, strayMs: 20, backoffMs: [20], steadyMs: 60_000, pollMs: 5,
    watchMs: 60_000, silentMax: 5, wantFile: join(app, 'desired.json'), ready: () => true, exit: (code) => { exits.push(code); }, ...change,
  };
  const power = createSwitch(options);
  t.after(async () => { await power.server.stop(); });
  const updates: boolean[] = [];
  const at = { open: true, launch: undefined as Launch | undefined, usable: false };
  const wires: WiringOptions = {
    layout, power, source: 'sinopac', log: (text) => { log.push(text); }, marketOpen: async () => at.open, summary: async () => ['一行'],
    updater: { doing: '下載', last: { at: 5, to: null }, refusal: () => undefined, update: async (anytime) => { updates.push(anytime); return { to: null }; } },
    state: () => ({ ready: true, usable: at.usable, problem: '有問題', launch: at.launch }),
  };
  const wiring = wire(wires);
  const run = async (name: string, args: Record<string, unknown> = {}, body = Readable.from([]), allowed = () => true) => { try { return { ok: await wiring.panel[name]!.run(args, body, allowed) as any }; } catch (error) { return { code: (error as { code?: string }).code, error: (error as Error).message }; } };
  const control = join(app, 'control.sock');
  const server = await listenControl(control, wiring.control);
  t.after(() => { server.close(); });
  return { layout, app, data, log, exits, power, updates, at, options, wires, wiring, run, term: (name: string) => askManager(control, name) as Promise<any> };
}
const running = (w: { power: { server: { state: string } } }) => until(() => w.power.server.state === 'running');

test('伺服器開著：配對碼、裝置、撤銷都是問它，撤銷當下就生效', linux, async (t) => {
  const w = await wired(t);
  await w.power.start();
  assert.ok(await running(w));
  assert.equal((await w.run('devices')).code, 'server-off', '程序在、還問不到');
  const real = await startServer(t, { dir: w.data });
  const paired = await w.run('pair-device');
  assert.deepEqual([paired.ok.host, /^[0-9A-Z]{8}$/.test(paired.ok.code), await real.storage.getSetting(PRIVATE_HOST_SETTING)], [HOST, true, HOST], '順便把網址告訴伺服器');
  const { deviceId } = await real.pair();
  assert.deepEqual((await w.run('devices')).ok.map((d: { id: string; revoked: boolean }) => [d.id, d.revoked]), [[deviceId, false]]);
  assert.deepEqual(await w.run('revoke-device', { id: deviceId }), { ok: undefined });
  assert.ok(real.devices.list().every((d) => d.revokedAt !== undefined), '開著的那一個伺服器就知道，不是只改資料庫');
  assert.equal((await w.run('revoke-device', { id: deviceId })).code, 'no-device', '早就撤銷了，和沒做成分得出來');
  assert.equal((await w.run('revoke-device', { id: 'ff' })).code, 'no-device');
});

test('存金鑰：收不收由伺服器的閘決定，照它的話說；准許只能在主機的終端機，面板怎麼按都打不開', linux, async (t) => {
  const w = await wired(t);
  await w.power.start();
  assert.ok(await running(w));
  const real = await startServer(t, { dir: w.data, platform: { keyGate: createKeyGate(w.data) } });
  const broker = SECRET_NAMES.filter((name) => name.startsWith('sinopac'));
  assert.equal(broker.length, 4);
  const save = async (name: string) => (await w.run('set-secret', { name, value: FAKE })).error ?? 'saved';
  for (const name of broker) assert.match(await save(name), /還沒准許存券商的金鑰.*keys allow/, name);
  assert.deepEqual([broker.map((name) => real.vault.get(name)), (await w.run('status')).ok.keyGate], [broker.map(() => undefined), { kind: 'closed' }]);

  // 面板的每一個動作、每一種看起來像打開的內容。
  for (const name of Object.keys(w.wiring.panel).filter((one) => !['start', 'stop', 'standby', 'in-use'].includes(one))) for (const args of [{}, { name: 'keys', value: 'allow', keys: 'allow', id: 'allow', anytime: true }]) await w.run(name, args);
  assert.equal(readKeyGate(w.data).kind, 'closed');
  const manager = new URL('../src/platform/linux/manager/', import.meta.url);
  assert.deepEqual(fs.readdirSync(manager).filter((name) => fs.readFileSync(new URL(name, manager), 'utf8').includes('allowKeyTrial')), ['cli.ts'], '叫得到它的只有終端機的指令');

  allowKeyTrial(w.data);
  assert.equal((await w.run('status')).ok.keyGate.kind, 'trial');
  for (const name of broker) assert.match(await save(name), name.startsWith('sinopac-accounting') ? /下單鎖還沒驗過/ : /^saved$/, name);
  assert.equal(real.vault.get('sinopac.api-key'), FAKE);

  // 面板只關得上；關上之後再按也不會回到准許。
  assert.deepEqual([(await w.run('keys-close')).ok, readKeyGate(w.data)], [{ kind: 'closed' }, { kind: 'closed' }]);
  assert.match(await save(broker[0]!), /還沒准許存券商的金鑰/);
  // 因為下單鎖沒開而關上的，原因留著：使用者要看得到「先作廢那把金鑰」。
  allowKeyTrial(w.data);
  createKeyGate(w.data).close(true);
  assert.deepEqual([(await w.run('keys-close')).ok, (await w.run('status')).ok.keyGate], [{ kind: 'closed', unlocked: true }, { kind: 'closed', unlocked: true }]);
});

test('伺服器一直自己結束、等著再開：照樣直接看資料庫，不用等它好', linux, async (t) => {
  const w = await wired(t, { args: ['-e', 'process.exit(1)'], healthy: () => Promise.resolve(false), backoffMs: [60_000] });
  await w.power.start();
  assert.ok(await until(() => w.power.server.state === 'waiting' && w.power.server.crashes === 1));
  assert.match((await w.run('devices')).error!, /還沒有配對過裝置/);
  assert.equal((await w.run('status')).ok.crashes, 1);
});

test('終端機與面板看到、開關的是同一份；檔案與日期用的是資料的資料夾', linux, async (t) => {
  const w = await wired(t);
  w.at.launch = { current: 'a'.repeat(40), unproven: true, failed: 'b'.repeat(40), failedWhy: '開不起來' };
  assert.deepEqual(await w.term('start'), { ready: false });
  assert.ok(await running(w));
  await w.run('support-ends', { day: '2020-01-31' });
  assert.equal(readSupportEnds(w.data), '2020-01-31');
  const status = (await w.run('status')).ok;
  assert.deepEqual(await w.term('status'), status);
  assert.equal(status.source, 'sinopac');
  assert.deepEqual([status.want, status.server, status.problem, status.unproven, status.failed, status.failedWhy, status.inUse, status.supportEnds, status.supportEndsSoon], ['on', 'running', '有問題', true, 'b'.repeat(40), '開不起來', false, '2020-01-31', true]);
  assert.deepEqual([status.ready, status.hold, status.updating, status.lastUpdate, status.crashes, Math.abs(status.since - Date.now()) < 60_000], [true, null, '下載', { at: 5, to: null }, 0, true]);
  fs.mkdirSync(join(w.data, 'logs'));
  fs.writeFileSync(join(w.data, 'logs/istock-2026-12-29.log'), 'x');
  assert.deepEqual((await w.run('logs')).ok, ['istock-2026-12-29.log']);
  await w.term('stop');
  assert.deepEqual([w.power.want, w.power.server.state], ['off', 'off']);
  await w.term('standby');
  assert.equal(w.power.want, 'standby');
  assert.deepEqual(await w.term('summary'), ['一行']);

  assert.equal((await w.run('update', { anytime: false })).code, 'market-open');
  w.at.open = false;
  await w.run('update', { anytime: false });
  await w.term('update');
  await w.term('update-anytime');
  assert.deepEqual(w.updates, [false, false, true]);
  const { address, code } = await w.term('pair-panel');
  assert.deepEqual([address, code.length, await w.term('panels'), await w.term('revoke-panel all')], [`https://${HOST}:8443`, 8, [], 0]);
  fs.writeFileSync(join(w.layout.serveStatus, SERVE_STATUS_FILE), JSON.stringify({ Web: { [`${HOST}:443`]: {} } }));
  await assert.rejects(w.term('pair-panel'), /轉送還沒設好/);
  fs.rmSync(join(w.layout.serveStatus, SERVE_STATUS_FILE));
  await assert.rejects(w.term('pair-panel'), /Tailscale 還沒登入/);
  assert.equal((await w.run('pair-device')).code, 'not-serving');
});

test('給面板的連線：真的配對、問狀態，終端機撤銷得掉；開不起來時記下來，不丟錯', linux, async (t) => {
  const w = await wired(t);
  const server = await w.wiring.openPanel();
  t.after(() => { server?.close(); });
  const socketPath = join(w.layout.sockets, 'manager.sock');
  fs.writeFileSync(join(w.layout.serveStatus, SERVE_STATUS_FILE), JSON.stringify({
    TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: Object.fromEntries([['443', 'server.sock'], ['8443', 'manager.sock']].map(([port, name]) => [`${HOST}:${port}`, { Handlers: { '/': { Proxy: `unix:${join(w.layout.sockets, name!)}` } } }])),
  }));
  const post = (path: string, args: unknown, key?: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const asked = request({ socketPath, path, method: 'POST', agent: false, headers: { Host: 'localhost', 'X-Forwarded-Host': `${HOST}:8443`, 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) } }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += String(chunk); });
      response.on('end', () => { resolve({ status: response.statusCode!, body: JSON.parse(text) }); });
    });
    asked.on('error', reject);
    asked.end(JSON.stringify(args));
  });
  const { id, key } = (await post('/pair', { code: (await w.term('pair-panel')).code })).body.result;
  assert.deepEqual((await post('/panels', {}, key)).body.result.map((one: { id: string }) => one.id), [id]);
  assert.equal((await post('/logs', {}, key)).status, 200);
  assert.ok(fs.existsSync(join(w.app, 'panels.json')), '鑰匙的雜湊和資料分開放');
  assert.deepEqual([await w.term(`revoke-panel ${id}`), (await post('/status', {}, key)).status], [1, 401]);
  const bad = await wired(t);
  fs.chmodSync(bad.layout.sockets, 0o777);
  assert.equal(await bad.wiring.openPanel(), undefined);
  assert.match(bad.log.join(), /連線開不起來/);
});

test('另一台說在用：停好了才回答；期間面板、終端機都開不了，排在後面的開始也不行；使用者按停止的維持停止', linux, async (t) => {
  // 停下來要一點時間的伺服器。
  const up = join(tempDir(t), 'up');
  const w = await wired(t, { args: ['-e', `process.on('SIGTERM', () => setTimeout(() => process.exit(), 150)); require('fs').writeFileSync(${JSON.stringify(up)} + process.pid, ''); setInterval(() => {}, 1000)`], healthy: () => Promise.resolve(fs.existsSync(`${up}${w.power.server.pid}`)) });
  const use = async (using = true) => { const answer = await w.run('in-use', { using, generation: 0 }); return [answer.ok === undefined && answer.error === undefined, w.power.want, w.power.server.state]; };
  await w.term('start');
  assert.ok(await running(w));
  const first = use();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.match((await w.run('devices')).error!, /伺服器沒有開著/, '還在收尾：問它，不直接改資料庫');
  assert.deepEqual([await use(), await first], [[true, 'standby', 'off'], [true, 'standby', 'off']], '正在停的時候再說一次，也是停好了才回答');
  assert.match((await w.run('devices')).error!, /還沒有配對過裝置/, '停好了：直接看資料庫');
  assert.equal((await w.term('status')).inUse, true);
  assert.equal((await w.run('start')).code, 'in-use');
  await assert.rejects(w.term('start'), /另一台說它在用/);
  assert.deepEqual([w.power.want, w.power.server.state], ['standby', 'off']);

  await use(false);
  await w.run('start');
  assert.ok(await running(w));
  await w.run('standby');
  assert.equal(w.power.server.state, 'off', '停好了才回答');
  await w.run('start');
  assert.ok(await running(w));
  // 停止還沒做完就按開始，接著另一台說在用：輪到開始時不能開。
  const stopping = w.run('stop');
  const starting = w.run('start');
  await use();
  await stopping;
  assert.deepEqual([(await starting).code, w.power.want, w.power.server.state], ['in-use', 'standby', 'off']);
});

test('待命、停止記不進去（空間滿了）：照樣停好、說原因；正在換版時按的，重開之後照它', linux, async (t) => {
  const w = await wired(t);
  await w.power.start();
  assert.ok(await running(w));
  const blocked = join(w.app, 'desired.json.tmp');
  fs.mkdirSync(blocked);
  const said = await w.run('in-use', { using: true, generation: 0 });
  assert.deepEqual([/停好了，但是記不進去/.test(said.error!), w.power.server.state], [true, 'off']);
  assert.deepEqual(await w.run('in-use', { using: true, generation: 0 }), { ok: undefined });
  fs.rmdirSync(blocked);
  await w.run('in-use', { using: false, generation: 0 });

  await w.run('start');
  assert.ok(await running(w));
  const swapping = w.power.swap(() => {});
  void w.run('in-use', { using: true, generation: 0 });
  await swapping;
  // 換版時停止、又改按開始：照最後的。
  const again = await wired(t);
  await again.power.start();
  assert.ok(await running(again));
  const changing = again.power.swap(() => {});
  void again.run('stop');
  void again.run('start');
  await changing;
  assert.deepEqual(JSON.parse(fs.readFileSync(join(again.app, 'desired.json'), 'utf8')), { want: 'on' });
  assert.deepEqual([w.exits, JSON.parse(fs.readFileSync(join(w.app, 'desired.json'), 'utf8'))], [[0], { want: 'standby' }]);
});

/** 在這一台建一組自選股，回傳所有的組名。 */
async function group(dir: string, name?: string): Promise<string[]> {
  const storage = await openStorage({ dir });
  try {
    const id = `g${name?.length}`;
    if (name) assert.equal((await storage.applyWatchlist({ opId: id, deviceId: 'dev', command: { op: 'createGroup', groupId: id, name } }, 1000)).applied.result.ok, true);
    return (await storage.getWatchlist()).groups.map((g) => g.name).sort();
  } finally { await storage.close(); }
}

test('主機停電：筆電接手、改自選股；主機回來發現自己比較舊就不開；換回來一筆不少，接著照常', linux, async (t) => {
  const w = await wired(t);
  w.at.usable = true;
  const laptop = tempDir(t);
  const file = (name: string) => join(tempDir(t), name);
  /** 面板拿主機的資料包。 */
  const fetch = async () => {
    const sent = (await w.run('export')).ok as { fd: number; size: number };
    const path = file('host.sqlite');
    const bytes = Buffer.alloc(sent.size);
    fs.readSync(sent.fd, bytes);
    fs.closeSync(sent.fd);
    fs.writeFileSync(path, bytes);
    return path;
  };
  assert.deepEqual([(await w.run('user-data')).ok, (await w.run('export')).code, (await w.run('status')).ok.newest], [null, 'no-data', 0]);
  await group(w.data, '原本的');
  // 平常：伺服器開著也拿得到。
  await w.power.start();
  assert.ok(await running(w));
  const daily = await fetch();
  assert.deepEqual([readPackage(daily).generation, (await w.run('user-data')).ok.groups], [0, 1]);
  assert.deepEqual(fs.readdirSync(join(w.data, 'user-data-transfer')), [], '不留在主機上');
  for (const name of ['import', 'use-this-data']) assert.equal((await w.run(name, {}, Readable.from([fs.readFileSync(daily)]))).code, 'server-on', name);

  // 筆電接手。
  assert.equal(await importPackage({ dataDir: laptop, file: daily, newest: 0, discard: false, now: Date.now() }), 1);
  assert.deepEqual(await group(laptop, '接手時加的'), ['原本的', '接手時加的'].sort());
  await w.run('in-use', { using: true, generation: generationOf(laptop) });
  assert.deepEqual([w.power.want, w.power.server.state], ['standby', 'off']);
  const status = (await w.run('status')).ok;
  assert.deepEqual([status.generation, status.newest], [0, 1]);

  // 筆電停好了，主機還是舊的：面板、終端機、重開都不開。
  await w.run('in-use', { using: false, generation: 1 });
  assert.equal((await w.run('start')).code, 'old-data');
  await assert.rejects(w.term('start'), /另一台的資料比較新/);
  assert.equal((await w.run('import', {}, Readable.from([fs.readFileSync(daily)]))).code, 'old-generation', '舊的那一份放不回來');

  const back = file('laptop.sqlite');
  await exportPackage(laptop, back, Date.now());
  assert.deepEqual((await w.run('import', {}, Readable.from([fs.readFileSync(back)]))).ok, { generation: 2 });
  assert.deepEqual(await group(w.data), ['原本的', '接手時加的'].sort());
  assert.deepEqual(await w.run('start'), { ok: undefined });
  assert.ok(await running(w));
  const after = (await w.run('status')).ok;
  assert.deepEqual([after.generation, after.newest], [2, 2]);
  assert.equal(readPackage(await fetch()).generation, 2);
});

test('主機重開時自己比較舊（或換回上一版還原成舊的）：記得別台第幾代，改成待命不開；說用這一台的就能開', linux, async (t) => {
  const w = await wired(t);
  w.at.usable = true;
  await group(w.data, '這一台的');
  await w.power.start();
  assert.ok(await running(w));
  await w.power.server.stop();
  // 開著的時候聽到，接著就斷電：重開之後照記得的。
  fs.writeFileSync(join(w.app, 'newest-data.json'), JSON.stringify({ newest: 4 }));
  fs.mkdirSync(join(w.data, 'user-data-transfer'));
  fs.writeFileSync(join(w.data, 'user-data-transfer/1.sqlite'), 'half');
  const said: string[] = [];
  const again = createSwitch({ ...w.options, log: (text) => { said.push(text); } });
  t.after(async () => { await again.server.stop(); });
  const wiring = wire({ ...w.wires, power: again });
  assert.ok(!fs.existsSync(join(w.data, 'user-data-transfer')), '上次收到一半的清掉');
  assert.equal(again.want, 'on');
  await again.resume({ waitMs: 60_000 }); // 已經知道比較舊的不用等
  assert.deepEqual([again.want, again.server.state], ['standby', 'off']);
  assert.match(said.join(), /待命，不開伺服器：另一台的資料比較新/);
  assert.deepEqual(await wiring.control['use-this-data']!(''), { generation: 5 });
  assert.deepEqual([generationOf(w.data), JSON.parse(fs.readFileSync(join(w.app, 'newest-data.json'), 'utf8'))], [5, { newest: 5 }]);
  await again.start();
  assert.ok(await until(() => again.server.state === 'running'));
});

test('放資料包：另一台在用、還在安裝時不做；太大的、不是的不收；放棄比較新的要明說；放的時候按開始要等', linux, async (t) => {
  const w = await wired(t);
  await group(w.data, '這一台的');
  const from = tempDir(t);
  await group(from, '別台的');
  const path = join(tempDir(t), 'p.sqlite');
  await exportPackage(from, path, Date.now());
  const put = (name: string, body: Buffer = fs.readFileSync(path)) => w.run(name, {}, Readable.from([body]));
  assert.equal((await put('import')).code, 'not-now');
  w.at.usable = true;
  await w.run('in-use', { using: true, generation: 3 });
  assert.deepEqual([(await put('import')).code, (await w.run('use-this-data')).code], ['in-use', 'in-use']);
  await w.run('in-use', { using: false, generation: 0 });
  assert.equal((await w.run('status')).ok.newest, 3, '聽過的不會變小');
  assert.equal((await put('import', Buffer.alloc(PACKAGE_MAX + 1))).code, 'not-package');
  // 一直送不停的：超過上限就不讀了。
  let read = 0;
  const endless = Readable.from((function* () { for (; read < 4 * PACKAGE_MAX; read += 1 << 20) yield Buffer.alloc(1 << 20); })());
  assert.equal((await w.run('import', {}, endless)).code, 'not-package');
  assert.ok(read < 2 * PACKAGE_MAX);
  assert.equal((await put('import', Buffer.from('x'))).code, 'not-package');
  // 主機的終端機正在直接改資料夾。
  const lock = lockDir(w.data);
  assert.equal((await put('import-discard')).code, 'server-on');
  lock.release();
  assert.equal((await put('import')).code, 'old-generation');
  assert.deepEqual([await group(w.data), fs.readdirSync(join(w.data, 'user-data-transfer'))], [['這一台的'], []]);
  // 一放好就開：開始排在後面，開起來的是新的那一份。
  const putting = put('import-discard');
  assert.deepEqual([(await putting).ok, (await w.run('start')).ok], [{ generation: 4 }, undefined]);
  assert.ok(await running(w));
  const swapping = w.power.whileOff(async () => 1);
  await assert.rejects(swapping, /伺服器開著/);
  await w.run('standby');
  let finish = () => { /* 還沒開始 */ };
  const slow = w.power.whileOff(() => new Promise<void>((resolve) => { finish = resolve; }));
  const starting = w.run('start');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(w.power.server.state, 'off');
  finish();
  await slow;
  await starting;
  assert.ok(await running(w));
  assert.deepEqual(await group(w.data), ['別台的']);
});

test('等著要開的時候不換資料；資料庫壞了照樣開，由伺服器說', linux, async (t) => {
  const w = await wired(t);
  w.at.usable = true;
  await group(w.data, '這一台的');
  fs.writeFileSync(join(w.app, 'desired.json'), JSON.stringify({ want: 'on' }));
  const again = createSwitch(w.options);
  t.after(async () => { await again.server.stop(); });
  const wiring = wire({ ...w.wires, power: again });
  await again.resume({ waitMs: 60_000 });
  assert.equal(again.server.state, 'off');
  await assert.rejects(async () => wiring.control['use-this-data']!(''), { code: 'server-on' });
  await again.stop();

  fs.writeFileSync(join(w.data, 'userdata.sqlite'), 'broken');
  await w.run('in-use', { using: false, generation: 2 });
  assert.equal((await w.run('status')).ok.generation, null);
  assert.deepEqual(await w.run('start'), { ok: undefined });
});

test('聽到另一台比較新的時候：開著的待命，正在等著要開的時間到了也不開；換資料排隊的時候面板被撤銷就不換', linux, async (t) => {
  const w = await wired(t);
  w.at.usable = true;
  await group(w.data, '這一台的');
  await w.power.start();
  assert.ok(await running(w));
  await w.run('in-use', { using: false, generation: 0 });
  assert.equal(w.power.server.state, 'running', '沒有比較新的照常開著');
  await w.run('in-use', { using: false, generation: 1 });
  assert.deepEqual([w.power.want, w.power.server.state], ['standby', 'off']);

  // 停電回來等 90 秒的時候才聽到。
  const waiting = await wired(t);
  waiting.at.usable = true;
  await group(waiting.data, '這一台的');
  await waiting.power.resume({ waitMs: 200 });
  assert.equal(waiting.power.hold, 'boot');
  void waiting.wiring.panel['in-use']!.run({ using: false, generation: 1 }, Readable.from([]), () => true);
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual([waiting.power.want, waiting.power.server.state], ['standby', 'off']);
  // 沒有經過「在用」就變成不能開的（例如主機自己改了資料）也一樣。
  const later = await wired(t);
  await later.power.resume({ waitMs: 200 });
  later.power.guard(() => { throw new Error('不能開'); });
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual([later.power.want, later.power.server.state], ['standby', 'off']);

  const from = tempDir(t);
  await group(from, '別台的');
  const path = join(tempDir(t), 'p.sqlite');
  await exportPackage(from, path, Date.now());
  assert.equal((await w.run('import-discard', {}, Readable.from([fs.readFileSync(path)]), () => false)).code, 'revoked');
  assert.deepEqual(await group(w.data), ['這一台的']);
  assert.equal((await w.run('import', {}, Readable.from([fs.readFileSync(path)]))).code, 'old-generation');
});

test('記不進別台是第幾代（空間滿了）、那個檔不見了：照樣做；自己比聽過的新就開得起來', linux, async (t) => {
  const w = await wired(t);
  w.at.usable = true;
  await group(w.data, '這一台的');
  fs.mkdirSync(join(w.app, 'newest-data.json.tmp'));
  assert.deepEqual(await w.run('in-use', { using: false, generation: 3 }), { ok: undefined });
  assert.equal((await w.run('start')).code, 'old-data');
  assert.deepEqual((await w.run('use-this-data')).ok, { generation: 4 });
  const again = wire({ ...w.wires, power: createSwitch(w.options) });
  assert.deepEqual(((await again.panel.status!.run({}, Readable.from([]), () => true)) as { generation: number; newest: number }).newest, 0);
  await again.control.start!('');
  assert.equal(((await again.panel.status!.run({}, Readable.from([]), () => true)) as { want: string }).want, 'on');
  await again.control.stop!('');
});

test('伺服器自己結束、等著再開的時候不換資料；主機的終端機不讓人繞過管家放', linux, async (t) => {
  const w = await wired(t, { args: ['-e', 'process.exit(1)'], healthy: () => Promise.resolve(false), backoffMs: [60_000] });
  w.at.usable = true;
  await group(w.data, '這一台的');
  await w.power.start();
  assert.ok(await until(() => w.power.server.state === 'waiting'));
  assert.equal((await w.run('use-this-data')).code, 'server-on');
  const cli = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/platform/linux/manager/cli.ts', import.meta.url)), ...layoutArgs(w.layout), '--', ...args], { encoding: 'utf8' });
  for (const args of [['admin', 'user-data-import', 'x', '--newest', '0'], ['admin', '--json', 'user-data-keep', '--newest', '0']]) assert.match(cli(...args).stderr, /use-this-data/);
  const asked = cli('use-this-data');
  assert.deepEqual([asked.status, /加 --yes/.test(asked.stderr)], [1, true], '不在終端機裡不會自己做');
});
