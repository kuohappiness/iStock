// 控制面板連主機的那一半（tools/panel-host/）：接上真的管家、真的 HTTPS（自己的 CA）與兩邊真的資料夾。
// 這台電腦的 Windows 服務是假的（只記開著沒）；要系統管理員身分的那一步直接在這裡跑（tools/panel-host/elevated.mjs）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:https';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { generationOf } from '../src/storage/generation.ts';
import { readPackage } from '../src/storage/user-package.ts';
import { openStorage } from '../src/storage/storage.ts';
import { tempDir } from './harness.ts';
import { group, HOST, linux, running } from './manager-harness.ts';
import { startServer } from './server-harness.ts';
import { ADDRESS, both, certificate, createClient, DAY, hostOn, isStandby, load, office, packed, perform } from './support/panel-office.ts';
import type { Office } from './support/panel-office.ts';

test('連接：網址、配對碼不對時說清楚；鑰匙存檔是加密的，重開還在；解不開、被撤銷、憑證不對各說各的', linux, async (t) => {
  const o = await office(t, { connected: false });
  assert.deepEqual(o.state(), { paired: false, pc: 'unknown' });
  await o.helper.tick();
  assert.deepEqual([o.state(), o.net.asked], [{ paired: false, pc: 'off' }, []], '沒連接過就不連');
  for (const address of ['http://x.ts.net:8443', `https://${HOST}`, `${ADDRESS}/x`, 'https://example.com:8443', '', undefined]) assert.equal((await o.run('connect', { address, code: 'ABCD2345' })).code, 'bad-address', String(address)); // leak-ok: 自編的測試主機名稱
  assert.equal((await o.run('connect', { address: ADDRESS, code: '' })).code, 'bad-code');
  assert.equal((await o.run('connect', { address: ADDRESS, code: 'ABCD2345' })).code, 'bad-code');
  assert.deepEqual(await o.pair(), { ok: true, result: { forgot: 0 } });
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
  assert.deepEqual((await again.helper.run('disconnect')).result, { told: true, id, revoking: 0 });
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

test('整個接起來：給面板的只有要畫的樣子；按鈕真的換過去；配好的新手機認得出來；鑰匙與網址不在裡面', linux, async (t) => {
  const { createPanel } = await load('panel-host/panel.mjs');
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  const events: any[] = [];
  const asked: string[][] = [];
  let git = { head: { code: 0, stdout: '2026-12-28\n' }, theirs: { code: 128, stdout: '' } };
  const capture = async (_: string, args: string[]) => { asked.push(args); return args.includes('HEAD') ? git.head : git.theirs; };
  const { store, local, home } = o;
  const panel = createPanel({ store, local, folder: join(home, 'folder'), repo: home, capture, env: { APPDATA: home }, emit: (event: any) => { events.push(event); }, connect: (options: object) => createClient({ ...options, tls: o.reach }), now: () => o.clock.now, wait: async () => {} });
  await panel.load();
  await panel.tick();
  await panel.tick();
  const shown = () => events.filter((one) => one.event === 'view').at(-1).view;
  assert.equal(asked.filter((args) => args.includes('--format=%cs') && !args.includes('HEAD')).length, 1, '沒有的那一版只問一次');
  assert.deepEqual([shown().paired, shown().first, shown().tabs.host.tag, shown().tabs.host.version, shown().tabs.pc.version], [true, 'host', '更新中', '主機的版本這台電腦還沒有', '這台電腦 12-28 版'], '剛裝好的那一版還沒確認');

  // 真的伺服器怎麼配對在 manager-wiring.test.ts；這裡只看面板拿到什麼。
  const phone = (name: string) => ({ id: name.repeat(18), label: 'iPhone', createdAt: o.clock.now, lastSeenAt: o.clock.now, revoked: false });
  let list = [phone('a')];
  o.net.fake = (name, res) => {
    const said = { devices: list, 'pair-device': { code: 'K7MP4QRW', host: HOST } }[name];
    if (said) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result: said }));
    return said !== undefined;
  };
  assert.deepEqual((await panel.run('devices')).result.host.devices.map((one: any) => one.pairedMs), [0], '還沒按配對：沒有新的');
  const code = await panel.run('pair');
  assert.deepEqual([code.ok, code.result.seconds, code.result.address], [true, 300, `https://${HOST}`]);
  assert.equal(code.result.code, 'K7MP4QRW');
  list = [phone('a'), phone('b')];
  assert.deepEqual((await panel.run('devices')).result.host.devices.map((one: any) => [one.id[0], one.pairedMs]), [['a', 0], ['b', 1]]);
  o.net.fake = undefined;

  const { result } = await panel.run('press', { act: 'take-over' });
  assert.equal(result.page.title, '換到這台電腦');
  assert.deepEqual(both(o), ['on', 'off'], '還沒確認');
  assert.deepEqual((await panel.run('press', { act: 'take-over-now', args: { checks: {} } })).result, { page: null, side: 'pc' });
  assert.deepEqual([both(o), shown().tabs.pc.tag, events.some((one) => one.event === 'page' && one.page === null && one.side === 'pc')], [['standby', 'running'], '開著', true]);

  // 電腦更新之後再看一次：有主機的那一版了；讀不到時不留著舊的日期。
  git = { head: { code: 128, stdout: '2026-12-28\n' }, theirs: { code: 0, stdout: '2026-12-29\n' } };
  assert.equal((await panel.run('look')).ok, true);
  assert.deepEqual([shown().tabs.host.version, shown().tabs.pc.version], ['主機 12-29 版', '']);
  await panel.run('press', { act: 'ack', args: { id: 'failed:abc' } });
  assert.equal((await o.open()).store.data.ack, 'failed:abc', '重開面板也記得看過了');
  const quiet = JSON.stringify(events);
  assert.ok(!quiet.includes(HOST) && !quiet.includes(await o.store.hostKey()));
  for (const name of ['take-over', 'toString', undefined]) assert.equal((await panel.run(name, {})).code, 'no-action', '面板叫不到裡面的動作');
  assert.equal((await panel.run('press', undefined)).result.note, '不認得的動作：控制面板關掉再打開');
});

/** 整個面板的後半，照畫面上真的有的鈕按。 */
const desk = async (o: Office, git = (_: string[]) => ({ code: 1, stdout: '' })) => {
  const { createPanel } = await load('panel-host/panel.mjs');
  const views: any[] = [];
  const { store } = await o.open();
  const { local, home } = o;
  const panel = createPanel({ store, local, folder: join(home, 'folder'), repo: home, capture: async (_: string, args: string[]) => git(args), env: { APPDATA: home }, emit: (event: any) => { if (event.event === 'view') views.push(event.view); }, connect: (options: object) => createClient({ ...options, tls: o.reach }), now: () => o.clock.now, wait: async () => {} });
  await panel.load();
  await panel.tick();
  return { panel, views, view: () => views.at(-1), press: async (act: string, args = {}) => (await panel.run('press', { act, args })).result };
};
const pick = (page: any, choice: string) => page.blocks.find((one: any) => one.args?.choice === choice);

test('從畫面按到底：正在用這台電腦時打開停在它那一頁；主機壞了、兩邊都改過，選一次就換得過來', linux, async (t) => {
  const p = await office(t);
  await group(p.data, '主機的');
  await hostOn(p);
  assert.equal((await p.run('take-over')).ok, true);
  const { views } = await desk(p);
  assert.deepEqual([views[0].first, views.map((view) => view.first).find(Boolean)], [null, 'pc']);

  for (const choice of ['host', 'pc']) {
    const o = await office(t);
    await group(o.data, '主機的');
    await group(o.laptop, '這台電腦的');
    await hostOn(o);
    const { press, panel } = await desk(o);
    // 主機真的停電：關著，也連不到。
    await o.power.stop();
    o.net.mode = 'down';
    await panel.tick();
    assert.equal((await press('take-over')).page.title, '用備份接手');
    const { page } = await press('take-over-now', { checks: { sure: true } });
    const button = pick(page, choice);
    assert.deepEqual(await press(button.act, { ...button.args, inputs: {}, checks: {} }), { page: null, side: 'pc' });
    assert.equal(o.pc.state, 'running');
    o.pc.state = 'off';
    assert.deepEqual(await group(o.laptop), [choice === 'host' ? '主機的' : '這台電腦的']);
  }
});

test('兩邊都改過、原本開著的又開不回去：選的那一頁先說兩邊都關著', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await group(o.laptop, '這台電腦的');
  await hostOn(o);
  const { press, view } = await desk(o);
  o.net.fake = (name, res) => { if (name !== 'start') return false; res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'failed', error: '開不起來' })); return true; };
  const { page } = await press('take-over-now');
  assert.ok(pick(page, 'host'));
  assert.deepEqual([both(o), page.blocks[0].title], [['standby', 'off'], '現在兩邊可能都關著']);
  await press('close');
  assert.match(JSON.stringify(view().tabs.pc.blocks), /兩邊可能都關著/);
});

test('兩邊都關著時再做一次又沒做成：還是說兩邊都關著', linux, async (t) => {
  for (const act of ['take-over-now', 'hand-back']) {
    const o = await office(t);
    await group(o.data, '主機的');
    await group(o.laptop, '這台電腦的');
    await hostOn(o);
    const { press, view } = await desk(o);
    o.net.fake = (name, res) => { if (name !== 'start') return false; res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'failed', error: '開不起來' })); return true; };
    await press('take-over-now');
    o.pc.declined = true;
    const { side } = await press(act, { choice: act === 'hand-back' ? 'pc' : 'host' });
    assert.deepEqual([both(o), view().tabs[side].blocks[0].title], [['standby', 'off'], '沒有做成，兩邊可能都關著'], act);
  }
});

test('換版時主機回 502：說正在更新，不叫人改用這台電腦；更新了這台電腦，馬上看得出主機可以更新', linux, async (t) => {
  const o = await office(t);
  await hostOn(o);
  const status = await o.wiring.panel['status']!.run({}, undefined as never, () => true) as object;
  const [old, fresh] = ['a'.repeat(40), 'b'.repeat(40)];
  let head = old;
  let now: { code: number; more?: object } = { code: 200, more: { updating: '換成 abc1234' } };
  o.net.fake = (name, res) => {
    if (now.code !== 200) { res.writeHead(now.code).end(); return true; }
    if (name === 'status') res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result: { ...status, updating: null, unproven: false, version: old, ...now.more } }));
    return name === 'status';
  };
  const git = (args: string[]) => (args.includes('rev-parse') ? { code: 0, stdout: `${head}\n` } : args.includes('merge-base') ? { code: head === fresh ? 0 : 1, stdout: '' } : { code: 1, stdout: '' });
  const { panel, view } = await desk(o, git);
  const big = async () => { o.clock.now += 10_000; await panel.tick(); return view().tabs.host.big; };
  now = { code: 502 };
  assert.equal(await big(), '正在更新主機');
  now = { code: 200 };
  assert.equal(await big(), '主機開著');
  now = { code: 502 };
  assert.equal(await big(), '連不到主機', '沒在更新的 502 是真的壞了');
  now = { code: 200 };
  await big();
  const has = () => JSON.stringify(view().tabs.host.blocks).includes('主機可以更新');
  assert.equal(has(), false);
  head = fresh;
  await panel.run('look');
  assert.equal(has(), true);
});

test('配對新手機：主機那一下連不到，拿記得的舊清單比會認錯，就不說哪一台是新的', linux, async (t) => {
  const o = await office(t);
  await hostOn(o);
  const phone = (name: string) => ({ id: name.repeat(18), label: 'iPhone', createdAt: o.clock.now, lastSeenAt: o.clock.now, revoked: false });
  let list: unknown = [phone('a')];
  o.net.fake = (name, res) => {
    const said = { devices: list, 'pair-device': { code: 'K7MP4QRW', host: HOST } }[name];
    if (name === 'devices' && !list) { res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'off', error: '沒有回答' })); return true; }
    if (said) res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true, result: said }));
    return said !== undefined;
  };
  const { panel } = await desk(o);
  const marks = async () => (await panel.run('devices')).result.host.devices.map((one: any) => [one.id[0], one.pairedMs]);
  await marks();
  list = undefined;
  assert.equal((await panel.run('pair')).ok, true);
  list = [phone('a'), phone('b')];
  assert.deepEqual(await marks(), [['a', 0], ['b', 0]]);
});

test('接手再換回：主機先停、資料跟著走、兩台沒有同時開過；每一份都留了備份', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  assert.deepEqual(await o.run('take-over'), { ok: true, result: { generation: 1 } });
  assert.deepEqual([both(o), o.pc.jobs, generationOf(o.laptop), o.state().holder], [['standby', 'running'], ['take'], 1, 'pc']);
  assert.equal(o.state().host.inUse, true, '馬上就說了，不等 30 秒');
  assert.deepEqual([o.names(), (await o.run('take-over')).code], [['host-g0', 'host-g0'], 'pc-on'], '每天的、接手時的');
  o.pc.state = 'off';
  assert.deepEqual(await group(o.laptop, '電腦加的一組'), ['主機的', '電腦加的一組'].sort());
  o.pc.state = 'running';
  assert.equal((await o.run('start-host')).code, 'pc-on');

  assert.deepEqual(await o.run('hand-back'), { ok: true, result: { generation: 2 } });
  assert.deepEqual([both(o), generationOf(o.data), o.state().holder], [['on', 'off'], 2, 'host']);
  assert.equal((await o.run('start-pc')).code, 'take-over-first', '電腦這一份舊了，不能直接開');
  assert.deepEqual(o.names(), ['host-g0', 'host-g0', 'host-g2', 'pc-g1']);
  await o.power.stop();
  assert.deepEqual(await group(o.data), ['主機的', '電腦加的一組'].sort());
  assert.deepEqual([...new Set(o.events.map((event) => event.state.step).filter(Boolean))], ['ask-host', 'stop-host', 'pack', 'put', 'start-pc', 'stop-pc', 'start-host']);
  assert.equal(o.state().step, null);
});

test('和主機換過的電腦記成備援（K 棒由主機匯出與上傳），主機自己不記；第一次換沒換成、開回這台電腦就不算', linux, async (t) => {
  // 換過來：開的時候就是備援；換回去、下次再換過來也是。
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  assert.deepEqual([isStandby(o.laptop), isStandby(o.data)], [true, false]);
  assert.equal((await o.run('hand-back')).ok, true);
  assert.deepEqual([isStandby(o.laptop), isStandby(o.data)], [true, false]);

  // 一直在這台電腦用的人第一次放進主機。
  const p = await office(t);
  await group(p.laptop, '這台電腦的');
  p.pc.state = 'running';
  p.net.before = (name) => { p.net.mode = name === 'import' ? 'down' : 'up'; };
  assert.deepEqual([(await p.run('hand-back')).code, p.pc.state, isStandby(p.laptop)], ['unreachable', 'running', false], '沒換成：照舊由這台電腦做');
  p.net.mode = 'up';
  p.net.before = undefined;
  assert.equal((await p.run('hand-back')).ok, true);
  assert.deepEqual([both(p), isStandby(p.laptop), isStandby(p.data)], [['on', 'off'], true, false]);

  // 接手中要換回沒換成：還是備援。
  assert.equal((await p.run('take-over')).ok, true);
  p.net.before = (name) => { p.net.mode = name === 'import' ? 'down' : 'up'; };
  assert.deepEqual([(await p.run('hand-back')).code, p.pc.state, isStandby(p.laptop)], ['unreachable', 'running', true]);
  p.net.mode = 'up';

  // 第一次換、電腦那一步做完了卻沒有回話：開回這台電腦，K 棒還是由它做。管理通道這時不通的話先欠著，下次開再做。
  for (const deaf of [false, true]) {
    const r = await office(t);
    await group(r.laptop, '這台電腦的');
    r.pc.state = 'running';
    r.pc.instead = unanswered(r);
    r.pc.deafAdmin = deaf;
    assert.deepEqual([(await r.run('hand-back')).code, both(r), isStandby(r.laptop)], ['no-answer', ['standby', 'running'], deaf]);
    r.pc.instead = undefined;
    r.pc.deafAdmin = false;
    assert.equal((await r.run('stop-pc')).ok, true);
    const { helper, store } = await r.open();
    // 還沒換成過，面板給的是「換到這台電腦」；主機從來沒有過這份資料。
    assert.equal((await helper.run('take-over')).ok, true);
    assert.deepEqual([isStandby(r.laptop), store.data.uploads], [false, true]);
    // 換成了、再接手：是備援，之後再開也不會變回去。
    assert.equal((await helper.run('hand-back')).ok, true);
    assert.equal((await helper.run('take-over')).ok, true);
    assert.equal((await helper.run('stop-pc')).ok, true);
    assert.equal((await helper.run('start-pc')).ok, true);
    assert.deepEqual([isStandby(r.laptop), store.data.uploads], [true, false]);
  }
  // 沒換成、這台電腦也沒開回來：之後從這台電腦開，也照舊由它做。
  const s = await office(t);
  await group(s.laptop, '這台電腦的');
  s.pc.state = 'running';
  s.net.before = (name) => { s.net.mode = name === 'import' ? 'down' : 'up'; };
  s.pc.deaf = true;
  assert.equal((await s.run('hand-back')).code, 'unreachable');
  s.pc.deaf = false;
  s.pc.state = 'off';
  s.net.before = undefined;
  s.net.mode = 'up';
  assert.equal(isStandby(s.laptop), true);
  assert.equal((await s.run('take-over')).ok, true);
  assert.equal(isStandby(s.laptop), false);

  // 電腦本來就關著時換、沒換成：那時問不到它，一樣記得。
  const u = await office(t);
  await group(u.laptop, '這台電腦的');
  await u.power.standby();
  u.net.before = (name) => { u.net.mode = name === 'import' ? 'down' : 'up'; };
  assert.equal((await u.run('hand-back')).code, 'unreachable');
  u.net.before = undefined;
  u.net.mode = 'up';
  assert.equal((await u.run('take-over')).ok, true);
  assert.equal(isStandby(u.laptop), false);

  // 用自己的那一份接手也是。
  const q = await office(t);
  await group(q.laptop, '這台電腦的');
  assert.equal((await q.run('take-over')).ok, true);
  assert.deepEqual([q.pc.jobs, isStandby(q.laptop)], [['keep'], false], '主機從來沒有資料：K 棒照舊由這台電腦做');
  assert.equal((await q.run('hand-back')).ok, true);
  assert.equal((await q.run('take-over')).ok, true);
  assert.equal(isStandby(q.laptop), true);

  // 主機其實放好了，只是沒收到回答、之後也連不到；或面板在記下來之前被關掉：換成過了，再接手就是備援。
  for (const cut of [false, true]) {
    const v = await office(t);
    await group(v.laptop, '這台電腦的');
    await v.power.standby();
    let saved = '';
    v.net.before = (name) => { if (name === 'import') { saved = fs.readFileSync(v.file, 'utf8'); if (!cut) v.net.mode = 'import'; } else if (saved && !cut) v.net.mode = 'down'; };
    assert.equal((await v.run('hand-back')).ok, cut);
    v.net.before = undefined;
    v.net.mode = 'up';
    if (cut) { fs.writeFileSync(v.file, saved); assert.equal(JSON.parse(saved).uploads, true); }
    const { helper, store } = cut ? await v.open() : v;
    await helper.tick();
    assert.equal(store.data.uploads, false);
    if (!cut) assert.equal((await helper.run('start-host')).ok, true);
    assert.equal((await helper.run('take-over')).ok, true);
    assert.equal(isStandby(v.laptop), true);
  }

  // 本來就是備援的，接上一台還沒有資料的主機、又接回來：還是備援。
  const x = await office(t);
  await group(x.laptop, '這台電腦的');
  assert.equal((await perform({ do: 'keep', newest: 0, service: 'istock', dataDir: x.laptop }, { power: () => true })).ok, true);
  assert.equal((await x.run('take-over')).ok, true);
  assert.equal(isStandby(x.laptop), true);
  x.pc.deafAdmin = true;
  assert.equal((await x.run('disconnect')).result.line, undefined, '沒有欠著的不提');

  // 沒換成就不連了：電腦開著就讓它照舊上傳，做不到的給那一行指令。
  for (const deaf of [false, true]) {
    const w = await office(t);
    await group(w.laptop, '這台電腦的');
    w.pc.state = 'running';
    w.pc.instead = unanswered(w);
    w.pc.deafAdmin = true;
    assert.equal((await w.run('hand-back')).code, 'no-answer');
    w.pc.deafAdmin = deaf;
    const { line } = (await w.run('disconnect')).result;
    assert.deepEqual([isStandby(w.laptop), line?.includes('kbars-standby off')], [deaf, deaf || undefined]);
  }
});

test('換的時候把電腦的服務改成手動啟動：重開機時自己開起來會和主機同時登入券商；改不成就不換', linux, async (t) => {
  for (const [flow, from] of [['take-over', 'host'], ['hand-back', 'pc']] as const) {
    const o = await office(t);
    await group(from === 'pc' ? o.laptop : o.data, '一組');
    if (from === 'pc') o.pc.state = 'running'; else await hostOn(o);
    o.pc.stuck = true;
    const before = generationOf(o.laptop);
    const answer = await o.run(flow);
    assert.deepEqual([answer.code, answer.bothOff, o.pc.state, generationOf(o.laptop), isStandby(o.laptop)], ['not-manual', undefined, from === 'pc' ? 'running' : 'off', before, false], flow);
    if (from === 'host') assert.ok(await running(o));
    o.pc.stuck = false;
    assert.equal((await o.run(flow)).ok, true);
    assert.equal(o.pc.manual, true);
  }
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
      assert.deepEqual(await packed(t, o.backups().find((path) => path.includes('left-pc-g0'))!), ['這台電腦的']);
    } else assert.deepEqual(await packed(t, o.backups().find((path) => path.includes('left-host-g0'))!), ['主機']);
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
    if (choice === 'host') assert.deepEqual(await packed(t, o.backups().find((path) => path.includes('left-pc-g1'))!), ['原本', '電腦加的一組'].sort());
    else assert.deepEqual(await packed(t, o.backups().find((path) => path.includes('left-host-g0'))!), ['原本', '主機加的'].sort());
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
  assert.deepEqual([p.pc.state, p.state().holder, p.state().error.code, p.store.data.newest], ['running', 'pc', 'unreachable', 1]);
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
  assert.deepEqual([both(o), o.state().holder], [['on', 'off'], 'host']);
  // 主機本來就關著的，不去開它。
  await o.power.stop();
  assert.equal((await o.run('take-over')).code, 'declined');
  assert.equal(o.power.server.state, 'off');
  o.pc.declined = false;
  await hostOn(o);
  // 其實開了、只是沒有回話：主機不能跟著開。
  o.pc.instead = () => { o.pc.state = 'running'; return { ok: false, code: 'failed', error: '中途停了' }; };
  o.net.asked.length = 0;
  assert.equal((await o.run('take-over')).code, 'failed');
  assert.deepEqual([both(o), o.net.asked.includes('start')], [['standby', 'running'], false]);
  o.pc.instead = undefined;
  assert.equal((await o.run('stop-pc')).ok, true);
  assert.equal((await o.run('start-host')).ok, true);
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
  await group(o.laptop, '這台電腦的');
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
  assert.equal((await o.run('stop-pc')).ok, true);
  assert.ok(!o.net.asked.includes('in-use'));
  assert.deepEqual([both(o), o.pc.jobs], [['on', 'off'], []]);
  assert.equal(isStandby(o.laptop), false, '試跑的時候 K 棒照舊由這台電腦上傳');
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
  o.clock.now += 4 * DAY;
  await o.helper.tick();
  assert.equal(o.state().backup.late, true);
  const tries = o.net.asked.filter((name) => name === 'export').length;
  await o.helper.tick();
  assert.equal(o.net.asked.filter((name) => name === 'export').length, tries, '剛失敗過，隔一小時再試');
  o.clock.now += 3_600_000;
  await o.helper.tick();
  assert.equal(o.net.asked.filter((name) => name === 'export').length, tries + 1);

  o.store.save({ pcGeneration: 99, pcCounts: true });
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
  o.store.save({ pcGeneration: 99, pcCounts: true });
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

const parts = (o: Office) => o.backups().filter((path) => path.includes('part-'));

test('接手的邊邊角角：正要開、沒有服務、主機停不了、主機沒有資料、只有比較舊的備份、撤銷不了、開了沒回應', linux, async (t) => {
  const o = await office(t);
  for (const [state, code] of [['starting', 'pc-on'], ['unknown', 'pc-on'], ['missing', 'no-service']] as const) {
    o.pc.state = state;
    assert.equal((await o.run('take-over')).code, code, state);
  }
  o.pc.state = 'missing';
  assert.equal((await o.run('hand-back')).code, 'no-service');
  o.pc.state = 'off';
  await group(o.laptop, '這台電腦的');
  // 主機沒有回答停好了：不能開。
  o.net.before = (name) => { o.net.mode = name === 'standby' ? 'down' : 'up'; };
  assert.deepEqual([(await o.run('take-over')).code, o.pc.state, o.pc.jobs], ['unreachable', 'off', []]);
  o.net.before = undefined;
  o.net.mode = 'up';
  // 主機還沒有資料：用電腦自己的。
  assert.deepEqual([(await o.run('take-over')).ok, o.pc.jobs, both(o)], [true, ['keep'], ['standby', 'running']]);
  o.pc.state = 'off';
  assert.deepEqual(await group(o.laptop), ['這台電腦的']);

  const p = await office(t);
  await group(p.data, '主機的');
  await hostOn(p);
  p.store.heard({ newest: 9 }, false);
  p.net.mode = 'down';
  assert.equal((await p.run('take-over', { sure: true })).code, 'old-generation', '聽過更新的：要問');
  p.pc.instead = () => ({ ok: true, result: { generation: 10, revoked: false, started: false } });
  assert.deepEqual([(await p.run('take-over', { sure: true })).code, p.pc.state], ['not-revoked', 'off']);
  p.pc.instead = undefined;
  p.pc.deaf = true;
  const slow = await p.run('take-over', { sure: true, choice: 'host' });
  assert.equal(slow.code, 'not-started', '服務在跑、伺服器沒回應');
});

test('換回的邊邊角角：電腦停了卻做不成就開回去、不留做到一半的檔；主機聽不到、放的那一下斷線都不會弄錯', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  o.pc.instead = (job) => { fs.writeFileSync(job.file, 'half'); o.pc.state = 'off'; return { ok: false, code: 'failed', error: '磁碟滿了' }; };
  assert.deepEqual([(await o.run('hand-back')).code, o.pc.state, parts(o)], ['failed', 'running', []]);
  o.pc.instead = undefined;
  o.net.before = (name) => { o.net.mode = name === 'in-use' ? 'down' : 'up'; };
  assert.deepEqual([(await o.run('hand-back')).code, o.pc.state, o.net.asked.includes('import')], ['unreachable', 'running', false]);
  // 送到一半斷線、主機沒收到，接著又連得到：世代沒變，不能當成放好了。
  o.net.mode = 'up';
  o.net.before = (name) => { o.net.mode = name === 'import' ? 'down' : 'up'; };
  assert.deepEqual([(await o.run('hand-back')).code, o.pc.state, o.power.want, generationOf(o.data)], ['unreachable', 'running', 'standby', 0]);
  // 換到一半時，定時的那一下不插進來。
  o.net.asked.length = 0;
  o.net.before = async (name) => { if (name === 'import') { o.net.mode = 'up'; await o.helper.tick(); assert.equal(o.net.asked.at(-1), 'in-use'); assert.equal((await o.run('connect', { address: ADDRESS, code: 'x' })).code, 'busy'); } };
  assert.equal((await o.run('hand-back')).ok, true);
  assert.deepEqual(both(o), ['on', 'off']);

  // 不經面板，兩邊都開著：先停主機才換得過去。
  const p = await office(t);
  await group(p.data, '主機的');
  await hostOn(p);
  p.pc.state = 'running';
  assert.equal((await p.run('hand-back', { choice: 'pc' })).code, 'no-data', '電腦還沒有資料');
  assert.equal((await p.run('stop-pc')).ok, true);
  await group(p.laptop, '這台電腦的');
  // 說過停了：不用等 90 秒。
  await p.power.start();
  p.pc.state = 'running';
  assert.equal((await p.run('hand-back', { choice: 'pc' })).ok, true);
  await p.power.stop();
  assert.deepEqual(await group(p.data), ['這台電腦的']);
});

test('定時說的「我在用」還在路上就按換回：等它到了才說停好了；定時的備份在做就等它，其他的事不插隊', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  o.clock.now += 60_000;
  let slow = true;
  o.net.before = async (name) => { if (name === 'in-use' && slow) { slow = false; await new Promise((resolve) => { setTimeout(resolve, 150); }); } };
  const beat = o.helper.tick();
  assert.equal((await o.run('hand-back')).ok, true);
  await beat;
  assert.deepEqual([both(o), o.state().host.inUse], [['on', 'off'], false]);

  o.clock.now += 2 * DAY;
  const daily = o.helper.tick();
  while (!o.net.asked.includes('export') || !o.helper.busy) await new Promise((resolve) => { setTimeout(resolve, 1); });
  assert.equal((await o.run('take-over')).ok, true);
  await daily;
  // 沒說成的馬上再說，不等 30 秒。
  o.net.before = undefined;
  o.net.asked.length = 0;
  o.clock.now += 60_000;
  o.net.mode = 'in-use';
  await o.helper.tick();
  await o.helper.tick();
  await o.helper.tick();
  assert.equal(o.net.asked.filter((name) => name === 'in-use').length, 2);
});

test('按開始開電腦這一份：資料在這一台、沒有更新的才行；先問主機；欠著的撤銷先做', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await group(o.laptop, '這台電腦的');
  const seen = (await o.run('compare')).result;
  assert.deepEqual([seen.host.groups, seen.pc.groups, o.pc.jobs], [1, 1, ['info']]);
  assert.equal((await o.run('start-pc')).code, 'take-over-first', '看過而已，還沒換過來');
  assert.equal((await o.run('take-over', { choice: 'pc' })).ok, true);
  assert.equal((await o.run('stop-pc')).ok, true);
  o.net.mode = 'down';
  assert.equal((await o.run('start-pc')).code, 'unreachable');
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  assert.deepEqual((await o.run('revoke', { pc: [mine] })).result, { host: 0, pc: 1 });
  o.pc.jobs.length = 0;
  o.pc.instead = () => ({ ok: true, result: { revoked: false, started: false } });
  assert.deepEqual([(await o.run('start-pc', { sure: true })).code, o.pc.state], ['not-revoked', 'off']);
  o.pc.instead = undefined;
  assert.deepEqual([(await o.run('start-pc', { sure: true })).ok, o.pc.state, o.pc.jobs, o.state().revoking.pc], [true, 'running', ['start', 'start'], 0]);
  o.pc.fails = true;
  assert.equal((await o.run('stop-pc')).code, 'not-stopped');
  o.pc.fails = false;
  await o.run('stop-pc');
  // 換回沒做成、電腦本來就關著：維持關著。接著換過來也沒做成，也不會去開。
  o.net.mode = 'up';
  o.pc.declined = true;
  for (const flow of ['hand-back', 'take-over']) assert.deepEqual([(await o.run(flow)).code, both(o)], ['declined', ['standby', 'off']], flow);
  o.pc.state = 'running';
  assert.equal((await o.run('hand-back')).code, 'declined');
  await o.run('stop-pc');
  assert.deepEqual([(await o.run('take-over')).code, both(o)], ['declined', ['standby', 'off']], '上一件要做的不留到這一件');
  o.pc.declined = false;
  // 主機那邊說就用它自己的：電腦這一份變舊了。
  assert.ok((await o.wiring.control['use-this-data']!('') as { generation: number }).generation > 1);
  assert.equal((await o.run('start-pc')).code, 'take-over-first');
  assert.equal((await o.run('start-pc')).code, 'take-over-first', '記得了');
  o.net.mode = 'down';
  assert.equal((await o.run('start-pc', { sure: true })).code, 'take-over-first', '連不到也記得');
  assert.equal(o.pc.state, 'off');
});

test('換一台主機連接：世代、欠著的撤銷、備份都不拿上一台的；同一台重新連接照舊；中斷時主機那邊也撤銷', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.store.heard({ generation: 3, newest: 7 }, false);
  o.store.save({ revoke: { host: ['a'.repeat(18)], pc: [] } }); // leak-ok: 自編的裝置代號
  o.net.mode = 'down';
  await o.helper.tick();
  o.net.mode = 'up';
  assert.equal((await o.pair()).ok, true);
  assert.deepEqual([o.store.data.newest, o.store.data.hostGeneration], [7, 0]);
  assert.ok(o.state().backup.at, '同一台：備份還在');
  assert.equal((await o.wiring.control.panels!('') as unknown[]).length, 2);
  assert.equal((await o.run('disconnect')).result.told, true);
  assert.equal((await o.wiring.control.panels!('') as unknown[]).length, 1);
  o.store.save({ was: undefined, host: { address: 'https://other-host.example.ts.net:8443', key: '00', id: 'x' } }); // leak-ok: 自編的測試主機名稱
  await o.helper.load();
  assert.equal(o.state().backup.at, null, '別台的備份不拿來用');
  assert.equal((await o.pair()).ok, true);
  assert.deepEqual([o.store.data.newest, o.store.data.revoke.host], [0, []]);
  // 電腦自己做的那種不算主機的備份。
  for (const dir of fs.readdirSync(join(o.home, 'folder'))) for (const name of fs.readdirSync(join(o.home, 'folder', dir))) fs.renameSync(join(o.home, 'folder', dir, name), join(o.home, 'folder', dir, name.replace('host-g', 'pc-g')));
  assert.equal(o.state().backup.at, null);
});

test('主機回的東西不對：不是資料包、比說好的短、太大、不是 JSON，都說得出來，不留半個檔', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  const send = (bytes: Buffer, length = bytes.length) => (name: string, res: ServerResponse) => {
    if (name !== 'export') return false;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(length) });
    res.write(bytes, () => { if (length === bytes.length) res.end(); else res.destroy(); });
    return true;
  };
  for (const [fake, code] of [[send(Buffer.from('not a package')), 'not-package'], [send(Buffer.from('half'), 100), 'unreachable'], [send(Buffer.from('x'), 65 * 1024 * 1024), 'bad-answer']] as const) {
    o.net.fake = fake;
    assert.equal((await o.run('take-over')).code, code);
    assert.deepEqual([parts(o), both(o)], [[], ['on', 'off']]);
  }
  o.net.fake = (name, res) => { if (name !== 'export') return false; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('<html>'); return true; };
  assert.equal((await o.run('back-up')).code, 'bad-answer');
  o.net.fake = (name, res) => { if (name !== 'devices') return false; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(`{"ok":true,"result":["${'x'.repeat(9 * 1024 * 1024)}"]}`); return true; };
  assert.equal((await o.run('devices')).result.host.known, false);
});

test('K 棒與記錄檔的邊邊角角：少一個檔時其他的照抓、換資料夾重新抓、沒有 1 分 K 的清單不刪 1 分 K', linux, async (t) => {
  const { createHash } = await import('node:crypto');
  const o = await office(t);
  await o.helper.tick();
  const out = join(o.data, 'kbars');
  fs.mkdirSync(out);
  const put = (name: string) => { fs.writeFileSync(join(out, name), name); return { name, sha256: createHash('sha256').update(name).digest('hex'), bytes: name.length }; };
  const [a, b, minute, dividends] = [put('kbars-day-a.sqlite'), put('kbars-day-b.sqlite'), put('kbars-1m-2026-12.sqlite'), put('kbars-dividends.sqlite')];
  const publish = (rest: object) => { fs.writeFileSync(join(out, 'manifest.json'), JSON.stringify({ format: 'istock-kbars', ...rest })); };
  const [dir, other] = [tempDir(t), tempDir(t)];
  publish({ updates: [a, b], minute: { files: [minute] } });
  fs.rmSync(join(out, a.name));
  // 清單的第一個檔剛好不見了：另外兩個照抓。
  assert.equal((await o.run('kbars', { dir })).ok, false);
  assert.equal(o.state().kbars.copied, 2);
  put(a.name);
  let tries = 0;
  o.net.before = async (name) => { if (name === 'kbar') { tries++; assert.equal((await o.run('kbars', { dir })).code, 'busy'); } };
  assert.equal((await o.run('kbars', { dir })).result.copied, 1);
  assert.equal(tries, 1);
  assert.equal((await o.run('kbars', { dir: other })).result.copied, 3, '別的資料夾裡有的不算');
  o.net.before = undefined;
  publish({ updates: [a, b] });
  assert.deepEqual([(await o.run('kbars', { dir: other })).ok, fs.existsSync(join(other, minute.name))], [true, true]);
  // 除權息公告的檔：清單有就拿，之後清單少了那一段（換回舊版）也不刪。
  publish({ updates: [a, b], dividends: { files: [dividends] } });
  assert.equal((await o.run('kbars', { dir: other })).result.copied, 1);
  publish({ updates: [a, b] });
  assert.deepEqual([(await o.run('kbars', { dir: other })).ok, fs.existsSync(join(other, dividends.name))], [true, true]);
  // 換到一個本來就有同名舊檔的資料夾：不是這次放的，不刪。
  const third = tempDir(t);
  fs.writeFileSync(join(third, a.name), '使用者自己的');
  publish({ updates: [b] });
  assert.deepEqual([(await o.run('kbars', { dir: third })).ok, fs.existsSync(join(third, a.name))], [true, true]);
  publish({ updates: [a, a] });
  assert.equal((await o.run('kbars', { dir: other })).code, 'bad-answer');
  // 斷線之後不一個一個等。
  publish({ updates: [a, b], minute: { files: [minute] } });
  tries = 0;
  o.net.before = (name) => { if (name === 'kbar') { tries++; o.net.mode = 'down'; } };
  assert.equal((await o.run('kbars', { dir: tempDir(t) })).code, 'unreachable');
  assert.equal(tries, 1);
  o.net.mode = 'up';

  fs.mkdirSync(join(o.data, 'logs'));
  for (const day of ['27', '28']) fs.writeFileSync(join(o.data, 'logs', `istock-2026-12-${day}.log`), day);
  o.net.before = (name) => { if (name === 'log') fs.rmSync(join(o.data, 'logs/istock-2026-12-27.log'), { force: true }); };
  const logs = await o.run('logs');
  assert.deepEqual([logs.ok, fs.readdirSync(logs.result.folder)], [true, ['istock-2026-12-28.log']]);
});

test('撤銷的空檔：接手途中才加的不會不見；主機開之前先撤銷，沒撤銷成就不開；中斷再連回同一台還記得', linux, async (t) => {
  const mine = ['b'.repeat(18), 'c'.repeat(18)]; // leak-ok: 自編的裝置代號
  const o = await office(t);
  await group(o.data, '主機的');
  await o.run('revoke', { pc: [mine[0]] });
  // 確認視窗還開著的時候又弄丟一台。
  let more = true;
  o.pc.instead = () => { if (more) { more = false; void o.run('revoke', { pc: [mine[1]] }); } return undefined; };
  assert.equal((await o.run('take-over')).ok, true);
  await o.helper.tick();
  assert.deepEqual([o.pc.revoked.at(-1), o.state().revoking.pc], [mine[1], 0], '開著的時候補做');

  // 主機那邊：欠著的先撤銷才開。
  o.net.mode = 'down';
  await o.run('revoke', { host: [mine[0]] });
  o.net.mode = 'up';
  o.net.fake = (name) => { if (name === 'import') void o.run('revoke', { host: [mine[1]] }); return false; };
  o.net.asked.length = 0;
  assert.equal((await o.run('hand-back')).ok, true);
  const order = o.net.asked.filter((name) => name === 'start' || name === 'revoke-device');
  assert.deepEqual([order.indexOf('start') >= 2, order.at(-1), o.state().revoking.host], [true, 'start', 0]);
  await o.run('stop-host');
  // 主機說沒做成：不開。
  o.net.fake = (name, res) => { if (name !== 'revoke-device') return false; res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'failed', error: '沒有做成' })); return true; };
  assert.deepEqual((await o.run('revoke', { host: [mine[0]] })).result, { host: 1, pc: 0 });
  assert.deepEqual([(await o.run('start-host')).code, o.power.want], ['not-revoked', 'off']);
  await o.run('disconnect');
  assert.deepEqual([o.state(), (await o.pair()).result], [{ paired: false, pc: 'off' }, { forgot: 0 }]);
  assert.equal(o.state().revoking.host, 1);
  o.net.fake = undefined;
  await o.helper.tick();
  assert.equal(o.state().revoking.host, 0);
  // 換了一台：說有幾台不會再補做。
  o.store.save({ was: undefined, host: { ...o.store.data.host, address: 'https://other-host.example.ts.net:8443' }, revoke: { host: mine, pc: [] } }); // leak-ok: 自編的測試主機名稱
  assert.deepEqual((await o.pair()).result, { forgot: 2 });
});

test('接手時裝置沒撤銷成：電腦先不開，說兩邊都關著', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await o.run('revoke', { pc: ['b'.repeat(18)] }); // leak-ok: 自編的裝置代號
  o.pc.instead = () => ({ ok: true, result: { generation: 1, left: false, revoked: false, started: false } });
  const answer = await o.run('take-over');
  assert.deepEqual([answer.code, answer.bothOff, o.pc.state, o.state().revoking.pc], ['not-revoked', true, 'off', 1]);
});

test('換回失敗把電腦開回去之前，也先撤銷剛加的裝置；沒撤銷成就不開，說兩邊都關著', linux, async (t) => {
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  o.pc.jobs.length = 0;
  o.pc.instead = (job) => {
    if (job.do === 'start') return job.revoke[0] === mine && { ok: true, result: { revoked: false, started: false } };
    o.pc.state = 'off';
    o.store.save({ revoke: { host: [], pc: [mine] } });
    return { ok: false, code: 'failed', error: '磁碟滿了' };
  };
  const answer = await o.run('hand-back');
  assert.deepEqual([answer.code, answer.bothOff, /兩邊可能都關著/.test(answer.error), o.pc.state], ['failed', true, true, 'off']);
  o.pc.instead = (job) => { if (job.do === 'give') { o.pc.state = 'off'; return { ok: false, code: 'failed', error: '磁碟滿了' }; } return undefined; };
  o.pc.state = 'running';
  const again = await o.run('hand-back');
  assert.deepEqual([again.bothOff, o.pc.state, o.state().revoking.pc, o.pc.jobs], [undefined, 'running', 0, ['give', 'start', 'give', 'start']]);
  assert.deepEqual(o.pc.revoked, [], '開之前撤銷過了，不再做一次');
  // 開回去的那一步自己出錯：一樣說兩邊都關著。
  o.pc.instead = () => { o.pc.state = 'off'; o.local.start = async () => { throw new Error('壞了'); }; return { ok: false, code: 'failed', error: '磁碟滿了' }; };
  const broken = await o.run('hand-back');
  assert.deepEqual([broken.bothOff, /^磁碟滿了/.test(broken.error)], [true, true]);
});

test('開不回去、按「否」：說得出兩邊都關著；面板做到一半被關掉，下次開也說得出來', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  // 待命的回答沒送到，接著完全斷線。
  o.net.fake = (name, res) => { if (name !== 'standby') return false; void o.power.standby().then(() => { o.net.mode = 'down'; res.destroy(); }); return true; };
  const lost = await o.run('take-over');
  assert.deepEqual([lost.code, lost.bothOff, o.power.server.state, o.pc.state], ['unreachable', true, 'off', 'off']);
  o.net.fake = undefined;
  o.net.mode = 'up';
  assert.equal((await o.run('take-over')).ok, true);
  await o.run('stop-pc');
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  o.store.save({ revoke: { host: [], pc: [mine] } });
  o.pc.declined = true;
  const no = await o.run('start-pc');
  assert.deepEqual([no.code, no.bothOff], ['declined', true]);
  assert.deepEqual([o.store.data.moving, o.state().interrupted], [undefined, null], '說過了，不算面板中途被關掉');
  o.pc.declined = false;

  let cut = {} as Record<string, unknown>;
  o.pc.instead = () => { cut = JSON.parse(fs.readFileSync(o.file, 'utf8')) as Record<string, unknown>; return undefined; };
  assert.equal((await o.run('hand-back')).ok, true);
  assert.deepEqual([cut.moving, o.store.data.moving], ['hand-back', undefined]);
  await o.power.stop();
  o.store.save({ moving: 'hand-back' });
  const next = await o.open();
  await next.helper.tick();
  assert.equal(next.helper.state().interrupted, 'hand-back');
  await o.power.start();
  assert.ok(await running(o));
  await next.helper.tick();
  assert.equal(next.helper.state().interrupted, null, '有一邊好好開著就不用再提');
});

test('主機停電時接手過、電腦也關了：主機回來聽得到有更新的，不用舊的開；從面板按也不行，按換回就好', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.net.mode = 'down';
  assert.equal((await o.run('take-over', { sure: true })).ok, true);
  await o.power.server.stop(); // 停電
  o.pc.state = 'off';
  await group(o.laptop, '電腦加的一組');
  o.net.mode = 'up';
  assert.equal(o.power.want, 'on');
  assert.equal((await o.run('start-host')).code, 'hand-back-first');
  assert.equal(o.power.want, 'standby', '看到它就告訴它');
  assert.equal((await o.run('look')).result.host.newest, 1);
  // 主機那時候剛好開起來了：一樣換得回去。
  await o.wiring.control['use-this-data']!('');
  assert.deepEqual([(await o.run('look')).result.holder, generationOf(o.data)], ['host', 2]);
  const p = await office(t);
  await group(p.data, '主機的');
  await hostOn(p);
  p.net.mode = 'down';
  await p.run('take-over', { sure: true });
  p.pc.state = 'off';
  await group(p.laptop, '電腦加的一組');
  p.net.mode = 'up';
  p.pc.declined = true;
  const undone = await p.run('hand-back');
  assert.deepEqual([undone.code, undone.bothOff, p.pc.state, p.power.want], ['declined', true, 'off', 'standby'], '主機那份比較舊：不開回去，說兩邊都關著');
  p.pc.declined = false;
  assert.equal((await p.run('hand-back')).ok, true);
  await p.power.stop();
  assert.deepEqual(await group(p.data), ['主機的', '電腦加的一組'].sort());
});

test('備份不會停住：換回最後一刻面板被關掉、主機說就用它自己的，之後照樣每天備份、照樣提醒；時鐘、資料夾不對也不會停', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  const before = fs.readFileSync(o.file, 'utf8');
  assert.equal((await o.run('hand-back')).ok, true);
  fs.writeFileSync(o.file, before);
  const next = await o.open();
  o.clock.now += 5 * DAY;
  o.net.asked.length = 0;
  await next.helper.tick();
  assert.deepEqual([next.helper.state().holder, o.net.asked.includes('export'), next.helper.state().backup.at], ['host', true, o.clock.now]);
  // 時鐘曾經跑到很後面：那一份不算「今天備份過了」。
  const file = o.backups().find((path) => path.includes('host-g2'))!;
  fs.renameSync(file, file.replace(/\d{13}/, String(o.clock.now + 400 * DAY)));
  o.clock.now += 5 * DAY;
  await next.helper.tick();
  assert.equal(next.helper.state().backup.at, o.clock.now);
  // 使用者把整個資料夾刪了。
  fs.rmSync(join(o.home, 'folder'), { recursive: true });
  o.clock.now += DAY;
  await next.helper.tick();
  await next.helper.tick();
  assert.equal(next.helper.state().backup.at, o.clock.now);
  // 接手沒做成：打算存下原本那一份的暫存檔不留。
  o.pc.instead = (job) => { fs.writeFileSync(job.left, '原本的'); return { ok: false, code: 'failed', error: '沒有做成' }; };
  assert.equal((await o.run('take-over', { choice: 'host' })).code, 'failed');
  o.pc.instead = undefined;
  assert.deepEqual(o.backups().filter((path) => path.includes('part-')), []);
  // 換回成功、最後那份備份壞了：還是成功。
  assert.equal((await o.run('take-over')).ok, true);
  o.net.fake = (name, res) => { if (name !== 'export') return false; res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' }); res.end('bad'); return true; };
  assert.deepEqual([(await o.run('hand-back')).ok, o.pc.state], [true, 'off']);
});

test('沒留的那一份不跟每天的一起輪替，連不到主機時也不會自己拿來用', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await group(o.laptop, '只有電腦有的');
  assert.equal((await o.run('take-over', { choice: 'host' })).ok, true);
  assert.equal((await o.run('hand-back')).ok, true);
  for (let i = 0; i < 20; i++) { o.clock.now += DAY; assert.equal((await o.run('back-up')).ok, true); }
  const left = o.backups().filter((path) => path.includes('left-'));
  assert.deepEqual([o.names().filter((name) => !name.startsWith('left-')).length, left.length], [14, 1]);
  assert.deepEqual(await packed(t, left[0]!), ['只有電腦有的']);
  o.net.mode = 'down';
  assert.equal((await o.run('take-over')).backup.from, 'host');
  // 最新的那一份壞了：說的是下一份的時間。
  const newest = o.backups().filter((path) => !path.includes('left-')).at(-1)!;
  fs.writeFileSync(newest, '壞了');
  assert.equal((await o.run('take-over')).backup.at, o.clock.now - DAY);
});

test('有另一台電腦換過更新的：這台電腦的不算最新，也不拿去告訴主機', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  assert.equal(o.state().holder, 'pc');
  o.store.heard({ generation: 0, newest: 9 }, false);
  assert.equal(o.state().holder, 'host');
  assert.equal((await o.run('start-pc')).code, 'take-over-first');
  const p = await office(t);
  await group(p.data, '主機的');
  assert.equal((await p.run('take-over')).ok, true);
  assert.equal((await p.run('hand-back')).ok, true);
  p.clock.now += 60_000;
  p.net.asked.length = 0;
  await p.helper.tick();
  assert.deepEqual(p.net.asked, ['status'], '主機的比較新：不用說');
});

test('主機只是試跑：這台電腦照平常開關，連不到主機也不用確認', linux, async (t) => {
  const o = await office(t, { source: 'sim' });
  await group(o.data, '試跑的');
  await group(o.laptop, '真的');
  assert.equal((await o.run('start-host')).ok, true);
  assert.deepEqual([(await o.run('start-pc')).ok, o.pc.state, o.power.want], [true, 'running', 'on']);
  await o.run('stop-pc');
  o.net.mode = 'down';
  assert.deepEqual([(await o.run('start-pc')).ok, o.pc.state], [true, 'running']);
  assert.deepEqual([o.store.data.newest, o.store.data.hostGeneration], [0, undefined], '試跑的世代不算數');
});

test('換到一半不能中斷連接；主機拒絕、鑰匙不對時一樣要使用者說確定；正要開、看不出來都當成開著', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  let mid: unknown[] = [];
  o.pc.instead = () => { o.pc.instead = undefined; mid = []; void o.run('disconnect').then((answer: any) => { mid.push(answer.code); }); return undefined; };
  assert.equal((await o.run('take-over')).ok, true);
  assert.deepEqual([mid, o.state().paired], [['busy'], true]);
  for (const state of ['starting', 'stopping', 'unknown']) { o.pc.state = state; assert.equal((await o.run('start-host')).code, 'pc-on', state); }
  o.pc.state = 'starting';
  o.clock.now += 60_000;
  o.net.asked.length = 0;
  await o.helper.tick();
  assert.ok(o.net.asked.includes('in-use'), '正要開也算在用');
  o.pc.declined = true;
  assert.equal((await o.run('hand-back')).code, 'declined', '正要開的不當成早就關了');
  o.pc.declined = false;
  o.pc.state = 'off';
  await o.wiring.control['revoke-panel']!('all');
  const refused = await o.run('take-over');
  assert.deepEqual([refused.code, o.pc.state], ['bad-key', 'off']);
  // 作業系統的錯誤：不帶路徑。
  o.local.state = async () => { throw Object.assign(new Error(`EPERM: ${o.home}`), { code: 'EPERM' }); };
  for (const name of ['take-over', 'revoke']) { const text = JSON.stringify(await o.run(name, { pc: ['b'.repeat(18)] })); assert.ok(/EPERM/.test(text) && !text.includes(o.home), text); } // leak-ok: 自編的裝置代號
});

test('K 棒同步到一半接手：抓完手上那個就停', linux, async (t) => {
  const { createHash } = await import('node:crypto');
  const o = await office(t);
  await group(o.data, '主機的');
  await o.helper.tick();
  fs.mkdirSync(join(o.data, 'kbars'));
  const updates = ['a', 'b', 'c'].map((name) => { const file = `kbars-day-${name}.sqlite`; fs.writeFileSync(join(o.data, 'kbars', file), name); return { name: file, sha256: createHash('sha256').update(name).digest('hex'), bytes: 1 }; });
  fs.writeFileSync(join(o.data, 'kbars', 'manifest.json'), JSON.stringify({ format: 'istock-kbars', updates }));
  let over: Promise<any> | undefined;
  o.net.before = async (name) => { if (name === 'kbar' && !over) { over = o.run('take-over'); await new Promise((resolve) => { setTimeout(resolve, 30); }); } };
  // 接手停在拿資料包那一步，等同步自己停下來。
  let stopped = () => {};
  const still = new Promise<void>((resolve) => { stopped = resolve; });
  const before = o.net.before;
  o.net.before = async (name) => { await before(name); if (name === 'export') await still; };
  assert.equal((await o.run('kbars', { dir: tempDir(t) })).code, 'pc-holds');
  stopped();
  assert.equal(o.net.asked.filter((name) => name === 'kbar').length, 1);
  assert.equal((await over!).ok, true);
  // 換回到一半不同步；同步到一半不換連接。
  let mid = '';
  o.net.before = async (name) => { if (name === 'import') mid = (await o.run('kbars')).code; };
  assert.equal((await o.run('hand-back')).ok, true);
  assert.equal(mid, 'busy');
  o.net.before = async (name) => { if (name === 'kbar') mid = (await o.run('disconnect')).code; };
  mid = '';
  assert.equal((await o.run('kbars', { dir: tempDir(t) })).ok, true);
  assert.deepEqual([mid, o.state().paired], ['busy', true]);
});

test('開這台電腦的之前主機要先關好：主機不知道而開著時先叫它停，它沒答應就不開', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.net.mode = 'down';
  assert.equal((await o.run('take-over', { sure: true })).ok, true);
  o.pc.state = 'off';
  o.net.mode = 'up';
  assert.notEqual(o.power.server.state, 'off');
  o.net.fake = (name, res) => { if (name !== 'in-use') return false; res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'failed', error: '停不下來' })); return true; };
  assert.deepEqual([(await o.run('start-pc')).error, o.pc.state], ['停不下來', 'off']);
  o.net.fake = undefined;
  assert.deepEqual([(await o.run('start-pc')).ok, o.pc.state, o.power.server.state], [true, 'running', 'off']);
});

test('主機一直不回話：時間到就算斷了；憑證檢查不能從環境關掉', linux, async (t) => {
  const o = await office(t);
  o.net.fake = () => true;
  const client = createClient({ address: ADDRESS, key: 'k', tls: o.reach, quietMs: 100 });
  assert.equal((await client.call('status')).code, 'unreachable');
  o.net.fake = undefined;
  const other = certificate(tempDir(t), HOST);
  const saved = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try { assert.equal((await createClient({ address: ADDRESS, key: 'k', tls: { ...o.reach, ca: other.cert } }).call('status')).code, 'bad-cert'); } finally { if (saved === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; else process.env.NODE_TLS_REJECT_UNAUTHORIZED = saved; }
});

/** 確認視窗那一步真的做完了，但沒有回話。 */
const unanswered = (o: Office) => (job: object) => perform({ ...job, service: 'istock', dataDir: o.laptop }, { power: (action: string) => { if (action !== 'Manual') o.pc.state = action === 'Start' ? 'running' : 'off'; return true; } }).then(() => ({ ok: false, code: 'no-answer', error: '不知道做了沒' }));

test('資料換過來了但沒有回話、或面板在那一步被關掉：開主機之前先看清楚，不會用舊的開', linux, async (t) => {
  for (const cut of [false, true]) {
    const o = await office(t);
    await group(o.data, '主機的');
    await hostOn(o);
    let saved = '';
    o.pc.instead = cut ? () => { saved = fs.readFileSync(o.file, 'utf8'); return undefined; } : unanswered(o);
    const answer = await o.run('take-over');
    if (cut) fs.writeFileSync(o.file, saved); else assert.deepEqual([answer.code, both(o)], ['no-answer', ['standby', 'running']]);
    o.pc.instead = undefined;
    const { helper, store } = cut ? await o.open() : o;
    await helper.tick();
    assert.equal((await helper.run('stop-pc')).ok, true);
    await group(o.laptop, '電腦加的一組');
    o.pc.declined = true;
    assert.equal((await helper.run('start-host')).code, 'declined', '看不到就不開');
    o.pc.declined = false;
    assert.equal((await helper.run('start-host')).code, 'hand-back-first');
    assert.deepEqual([both(o), helper.state().holder, store.data.unsure], [['standby', 'off'], 'pc', undefined]);
    assert.equal((await helper.run('hand-back')).ok, true);
    assert.deepEqual(await group(o.data), ['主機的', '電腦加的一組'].sort());
  }
  // 沒有回話、這台電腦也沒開：主機不用舊的開回去，說兩邊都關著。其實沒換成的話，看過之後主機開得了。
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.pc.instead = (job) => (job.do === 'take' ? { ok: false, code: 'no-answer', error: '不知道做了沒' } : undefined);
  const answer = await o.run('take-over');
  assert.deepEqual([answer.bothOff, both(o)], [true, ['standby', 'off']]);
  assert.deepEqual([(await o.run('start-host')).ok, o.store.data.unsure], [true, undefined]);
});

test('換過來沒有回話、再按一次又沒做成：不管是按「否」、電腦說比較舊還是出錯，主機都不用舊的開', linux, async (t) => {
  const done = (o: Office) => (job: any) => perform({ ...job, service: 'istock', dataDir: o.laptop }, { power: (action: string) => action === 'Manual' });
  const silent = (o: Office) => async (job: any) => { await done(o)(job); return { ok: false, code: 'no-answer', error: '不知道做了沒' }; };
  const no = (code: string, more = {}) => () => ({ ok: false, code, error: '沒有做', ...more });
  // 說比較舊的是真的電腦那一步自己回的。
  for (const [code, second] of [['declined', no('declined')], ['old-generation', undefined], ['failed', no('failed')], ['running', no('running')], ['failed', no('failed', { pc: { generation: 1 } })], ['no-answer', no('no-answer')]] as const) {
    const o = await office(t);
    await group(o.data, '主機的');
    await hostOn(o);
    o.pc.instead = silent(o);
    assert.equal((await o.run('take-over')).code, 'no-answer');
    assert.deepEqual([o.store.data.unsure, generationOf(o.laptop), both(o)], [0, 1, ['standby', 'off']]);
    // 這中間聽到更新的世代：還是照第一次不確定的那時候比。
    if (code === 'no-answer') o.store.save({ newest: 1 });
    o.pc.instead = second as never;
    assert.equal((await o.run('take-over')).code, code);
    o.pc.instead = undefined;
    assert.equal((await o.run('start-host')).code, 'hand-back-first', code);
    assert.deepEqual([both(o), o.state().holder], [['standby', 'off'], 'pc'], code);
  }
  // 放好了才出錯：第一次就說得出兩邊都關著，不把主機用舊的開回去。
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.pc.instead = async (job) => { await done(o)(job); return { ok: false, code: 'failed', error: '沒有做成', pc: { generation: 1 } }; };
  const answer = await o.run('take-over');
  assert.deepEqual([answer.code, answer.bothOff, both(o), o.state().holder, o.store.data.unsure], ['failed', true, ['standby', 'off'], 'pc', undefined]);
  // 上一次確定的，這一次說沒做：照舊開回去，也不把電腦那一份當成比較新的。
  const p = await office(t);
  await group(p.data, '主機的');
  await group(p.laptop, '以前的');
  await perform({ do: 'keep', newest: 4, service: 'istock', dataDir: p.laptop }, { power: () => true });
  await hostOn(p);
  assert.equal((await p.run('take-over')).code, 'old-generation');
  assert.deepEqual([both(p), p.state().holder, p.store.data.pcGeneration], [['on', 'off'], 'host', undefined]);
});

test('做到一半被關掉的提醒：每天的備份、比較兩邊都不能把它清掉', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  await o.power.standby();
  o.store.save({ moving: 'take-over' });
  o.clock.now += 2 * DAY;
  const { helper } = await o.open();
  o.net.asked.length = 0;
  await helper.tick();
  assert.deepEqual([o.net.asked.includes('export'), helper.state().interrupted], [true, 'take-over']);
  assert.equal((await helper.run('compare')).ok, true);
  assert.equal(helper.state().interrupted, 'take-over');
});

test('沒留的那一份沒放好：還是算換成了，說得出來', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await group(o.laptop, '只有電腦有的');
  const perfect = o.local.elevate;
  o.local.elevate = async (job: any) => { const answer = await perfect(job); if (job.left) fs.writeFileSync(job.left, '壞了'); return answer; };
  assert.deepEqual((await o.run('take-over', { choice: 'host' })).result, { generation: 1, kept: false });
  assert.deepEqual([o.store.data.pcGeneration, o.store.data.unsure, o.state().holder, o.pc.state], [1, undefined, 'pc', 'running']);
});

test('換了一台正在用的主機：電腦上的世代是和上一台換來的，不拿來叫新的停；開著時也不說是第幾代', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '新主機的');
  await hostOn(o);
  const old = { ...o.store.data.host, address: 'https://other-host.example.ts.net:8443' }; // leak-ok: 自編的測試主機名稱
  o.store.save({ host: old, pcGeneration: 5, pcCounts: true, unsure: 5, moving: 'take-over', newest: 6, hostGeneration: 6 });
  await o.pair();
  await o.helper.tick();
  assert.deepEqual([both(o), o.state().holder, o.state().host.newest, o.store.data.unsure, o.state().interrupted], [['on', 'off'], 'host', 0, undefined, null]);
  await group(o.laptop, '以前的');
  await perform({ do: 'keep', newest: 4, service: 'istock', dataDir: o.laptop }, { power: () => true });
  assert.deepEqual([(await o.run('compare')).result.pc.generation, o.state().holder], [5, 'host'], '只是看一眼，不算換過來');
  o.pc.state = 'running';
  o.clock.now += 60_000;
  await o.helper.tick();
  await o.run('stop-pc');
  assert.deepEqual([(await o.run('start-host')).ok, o.power.want], [true, 'on'], '停好了主機就能開');
  // 真的從這一台接手之後才算數。
  assert.equal((await o.run('take-over', { choice: 'host' })).ok, true);
  assert.equal(o.state().holder, 'pc');
});

test('換了主機之後把電腦的放進去、最後一步沒做成：電腦那份就算數了，不能再用主機舊的開', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '新主機的');
  await group(o.laptop, '以前的');
  await perform({ do: 'keep', newest: 4, service: 'istock', dataDir: o.laptop }, { power: () => true });
  o.store.save({ pcGeneration: 5, pcCounts: false });
  o.pc.state = 'running';
  o.net.fake = (name, res) => { if (name === 'import-discard') res.destroy(); return name === 'import-discard'; };
  assert.equal((await o.run('hand-back', { choice: 'pc' })).code, 'unreachable');
  o.net.fake = undefined;
  assert.deepEqual([o.pc.state, o.state().holder], ['running', 'pc']);
  assert.equal((await o.run('stop-pc')).ok, true);
  assert.equal((await o.run('start-host')).code, 'hand-back-first');
});

test('換了主機之後第一次接手沒有回話、其實沒換成：看過電腦還是上一台換來的那一代，主機照樣開得了', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '新主機的');
  await group(o.laptop, '以前的');
  await perform({ do: 'keep', newest: 4, service: 'istock', dataDir: o.laptop }, { power: () => true });
  o.store.save({ pcGeneration: 5, pcCounts: false, newest: 5 });
  await hostOn(o);
  o.pc.instead = (job) => (job.do === 'take' ? { ok: false, code: 'no-answer', error: '不知道做了沒' } : undefined);
  assert.equal((await o.run('take-over', { choice: 'host' })).code, 'no-answer');
  assert.deepEqual([o.store.data.unsure, both(o)], [5, ['standby', 'off']]);
  o.pc.instead = undefined;
  assert.equal((await o.run('start-host')).ok, true);
  assert.deepEqual([o.store.data.pcGeneration, o.state().holder, both(o)], [5, 'host', ['on', 'off']]);
});

test('存不進新主機的鑰匙：上一台的設定與待撤銷的都還在', linux, async (t) => {
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  const o = await office(t);
  const old = { ...o.store.data.host, address: 'https://other-host.example.ts.net:8443' }; // leak-ok: 自編的測試主機名稱
  o.store.save({ host: old, revoke: { host: [mine], pc: [] } });
  o.protection.protect = async () => { throw new Error('壞了'); };
  o.net.fake = (name, res) => { if (name === 'revoke-device') res.destroy(); return name === 'revoke-device'; };
  assert.equal((await o.pair()).ok, false);
  assert.deepEqual([o.store.data.revoke.host, o.store.data.host], [[mine], old]);
  o.net.mode = 'down';
  assert.equal((await o.run('disconnect')).result.revoking, 1, '主機上還有沒撤銷的要說');
});

test('主機還沒有資料、或換新版後還沒開過：欠著的撤銷一樣做得到，開得起來', linux, async (t) => {
  const { MIGRATIONS, openUserdata, userdataStore } = await import('../src/storage/userdata-db.ts');
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  const o = await office(t);
  assert.deepEqual((await o.run('revoke', { host: [mine] })).result, { host: 0, pc: 0 });
  assert.equal(fs.existsSync(join(o.data, 'userdata.sqlite')), false, '不會自己建一個空的');
  // 上一版的格式。
  const path = join(o.data, 'userdata.sqlite');
  const { db } = await openUserdata(path, { now: () => 1, migrations: MIGRATIONS.slice(0, -1) });
  userdataStore(db).addDevice({ id: mine, label: 'iPhone', keyHash: Buffer.alloc(32, 1), createdAt: 1000 } as never);
  db.close();
  assert.equal((await o.run('devices')).result.host.known, false, '只是看的不升級');
  assert.deepEqual((await o.run('revoke', { host: [mine] })).result, { host: 0, pc: 0 });
  const storage = await openStorage({ dir: o.data });
  assert.deepEqual((await storage.listDevices()).map((d) => [d.id, d.revokedAt !== undefined]), [[mine, true]]);
  await storage.close();
  assert.equal((await o.run('start-host')).ok, true);
});

test('另一台電腦正在用主機的資料：接手、換回、開這台都先說，不搶；剛才是自己在用的不算', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await o.power.standby();
  const say = (using: boolean, generation: number) => o.wiring.panel['in-use']!.run({ using, generation }, undefined as never, () => true);
  await say(true, 1);
  for (const [name, args] of [['take-over', {}], ['take-over', { choice: 'host' }], ['hand-back', { choice: 'pc' }]] as const) assert.equal((await o.run(name, args)).code, 'in-use', name);
  assert.deepEqual([o.pc.jobs, o.pc.state, o.state().host.inUse], [[], 'off', true]);
  o.store.save({ pcGeneration: 2, pcCounts: true });
  assert.deepEqual([(await o.run('start-pc')).code, o.pc.state], ['in-use', 'off']);
  // 這台停好了，換另一台來說。
  const q = await office(t);
  await group(q.data, '主機的');
  assert.equal((await q.run('take-over')).ok, true);
  assert.equal((await q.run('stop-pc')).ok, true);
  await q.wiring.panel['in-use']!.run({ using: true, generation: 1 }, undefined as never, () => true);
  assert.equal((await q.run('hand-back')).code, 'in-use');
  const p = await office(t);
  await group(p.data, '主機的');
  assert.equal((await p.run('take-over')).ok, true);
  p.pc.state = 'off'; // 當掉了，主機還以為在用
  assert.equal((await p.run('hand-back')).ok, true);
});

test('時鐘曾經跑掉：備份拿真的最新的；往回撥之後備份、「我在用」照樣做', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '舊的');
  await hostOn(o);
  o.clock.jump(400 * DAY);
  await o.run('back-up');
  o.clock.jump(-400 * DAY);
  await o.power.server.stop();
  await group(o.data, '後來加的一組');
  assert.equal((await o.run('start-host')).ok, true);
  o.clock.now += DAY;
  o.net.asked.length = 0;
  await o.helper.tick();
  assert.ok(o.net.asked.includes('export'), '往回撥之後照樣備份');
  o.net.mode = 'down';
  assert.equal((await o.run('take-over', { sure: true })).ok, true);
  assert.deepEqual(await group(o.laptop), ['舊的', '後來加的一組'].sort());
  o.net.mode = 'up';
  o.clock.now += 60_000;
  await o.helper.tick();
  o.clock.jump(-3_600_000);
  o.net.asked.length = 0;
  o.clock.now += 60_000;
  await o.helper.tick();
  assert.ok(o.net.asked.includes('in-use'));
});

test('設定檔寫不進去：照樣跟主機說在用', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.store.save({ hostGeneration: undefined }); // 問主機時就有東西要存
  fs.mkdirSync(`${o.file}.tmp`);
  o.pc.state = 'running';
  o.clock.now += 61_000;
  await o.helper.tick();
  assert.deepEqual([o.net.asked.includes('in-use'), o.power.want, o.power.server.state], [true, 'standby', 'off']);
});

test('兩邊都關著時每一條路都說得出來；電腦其實還開著就不說', linux, async (t) => {
  const mine = 'b'.repeat(18); // leak-ok: 自編的裝置代號
  // 主機停了、回答沒送到。
  const o = await office(t);
  await group(o.data, '主機的');
  await hostOn(o);
  o.net.mode = 'down';
  o.pc.declined = true;
  assert.deepEqual([(await o.run('take-over', { sure: true })).bothOff, o.pc.state], [true, 'off'], '用備份接手沒做成');
  o.pc.declined = false;
  assert.equal((await o.run('take-over', { sure: true })).ok, true);
  o.pc.state = 'off';
  o.net.mode = 'in-use';
  const lost = await o.run('start-pc');
  assert.deepEqual([lost.code, lost.bothOff, both(o)], ['unreachable', true, ['standby', 'off']]);
  // 換回按「否」：電腦還開著，不多問一次、不說都關著。
  assert.equal((await o.run('start-pc')).ok, true);
  o.local.revoke = async () => false;
  await o.run('revoke', { pc: [mine] });
  o.pc.jobs.length = 0;
  o.pc.declined = true;
  const no = await o.run('hand-back');
  assert.deepEqual([no.code, no.bothOff, o.pc.state], ['declined', undefined, 'running']);
  o.pc.declined = false;
  // 換回了，主機沒有開、或一直沒開好。
  o.net.fake = (name, res) => { if (name !== 'start') return false; res.writeHead(409, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'not-now', error: '還不能開' })); return true; };
  assert.equal((await o.run('hand-back')).bothOff, true);
  o.net.fake = undefined;
});

test('接手後電腦沒開好、換回後主機一直沒開好，都說兩邊都關著；留電腦的時主機那份拿不到就不換', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  o.pc.fails = true;
  const failed = await o.run('take-over');
  assert.deepEqual([failed.code, failed.bothOff], ['not-started', true]);
  o.pc.fails = false;
  assert.equal((await o.run('start-pc')).ok, true);
  o.net.fake = (name, res) => { if (name !== 'start') return false; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result: {} })); return true; };
  const slow = await o.run('hand-back');
  assert.deepEqual([slow.code, slow.bothOff], ['not-started', true]);
  const p = await office(t);
  await group(p.data, '主機的');
  await group(p.laptop, '電腦的');
  p.pc.state = 'running';
  p.net.mode = 'export';
  assert.deepEqual([(await p.run('hand-back', { choice: 'pc' })).code, generationOf(p.data), await group(p.data)], ['unreachable', 0, ['主機的']]);
});

test('這台電腦的服務不見了、資料又比較新：說得出還能怎麼辦', linux, async (t) => {
  const o = await office(t);
  await group(o.data, '主機的');
  assert.equal((await o.run('take-over')).ok, true);
  o.pc.state = 'missing';
  const answer = await o.run('start-host');
  assert.deepEqual([answer.code, answer.error.includes('./istock use-this-data')], ['pc-gone', true]);
});
