// 控制面板連主機的那一半，和這台電腦打交道的部分（tools/panel-host/ 的 local、elevated、store，tools/panel-host.mjs）。
// Windows 的 DPAPI、查服務、系統管理員身分的那一步只在 Windows 跑。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createAdminChannel } from '../src/admin/channel.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { openStorage } from '../src/storage/storage.ts';
import { exportPackage } from '../src/storage/user-package.ts';
import { createMemoryVault } from '../src/vault/vault.ts';
import { tempDir } from './harness.ts';
import { group } from './manager-harness.ts';
import { until } from './server-harness.ts';

const load = (name: string) => import(new URL(`../../../tools/${name}`, import.meta.url).href) as Promise<any>;
const { createBackups } = await load('panel-host/backups.mjs');
const { createClient } = await load('panel-host/client.mjs');
const { perform } = await load('panel-host/elevated.mjs');
const { capture, createLocal, serviceState } = await load('panel-host/local.mjs');
const { openStore, placesFor } = await load('panel-host/store.mjs');
const { serve } = await load('panel-host.mjs');

const windows = { skip: process.platform === 'win32' ? false : '只在 Windows 跑', timeout: 120_000 };
const HOST = 'https://example-host.example.ts.net:8443'; // leak-ok: 自編的測試主機名稱

async function data(dir: string, name: string, device?: string) {
  await group(dir, name);
  if (!device) return;
  const storage = await openStorage({ dir });
  await storage.addDevice({ id: device, label: 'iPhone Safari', keyHash: new Uint8Array(32), createdAt: 1000 });
  await storage.close();
}
const revoked = async (dir: string) => { const storage = await openStorage({ dir }); const list = await storage.listDevices(); await storage.close(); return list.map((d) => d.revokedAt !== undefined); };

test('服務的狀態：照 sc.exe 印的代號看，和 Windows 的語言無關；看不懂就是看不懂', () => {
  const said = (name: string, code: number) => ({ code: 0, stdout: `\r\nSERVICE_NAME: istock \r\n        TYPE               : 10  WIN32_OWN_PROCESS  \r\n        STATE              : ${code}  ${name} \r\n        WIN32_EXIT_CODE    : 0  (0x0)\r\n` });
  assert.deepEqual([['STOPPED', 1], ['START_PENDING', 2], ['STOP_PENDING', 3], ['RUNNING', 4], ['PAUSED', 7]].map(([name, code]) => serviceState(said(name as string, code as number))), ['off', 'starting', 'stopping', 'running', 'unknown']);
  assert.deepEqual([serviceState({ code: 1060, stdout: '' }), serviceState({ code: 1, stdout: '' })], ['missing', 'unknown']);
});

test('提高權限的那一步：放、用自己的、做資料包、撤銷；撤銷沒做成就不開，資料夾不對就不做', async (t) => {
  // 同一個程序裡的鎖認路徑：Windows 的暫存資料夾可能是縮短的寫法。
  const [here, there] = [fs.realpathSync.native(tempDir(t)), tempDir(t)];
  const id = 'c'.repeat(18); // leak-ok: 自編的裝置代號
  await data(here, '這裡', id);
  await data(there, '那裡');
  const file = join(tempDir(t), 'package.sqlite');
  await exportPackage(there, file, Date.now());
  const moves: string[] = [];
  const power = (action: string) => { moves.push(action); return true; };
  const run = (job: object) => perform({ service: 'istock', dataDir: here, newest: 0, ...job }, { power }) as Promise<any>;
  assert.equal((await run({ do: 'info', file })).result.package.groups, 1);
  const refused = await run({ do: 'take', file });
  assert.deepEqual([refused.code, refused.pc.groups, refused.package.groups, moves], ['both-changed', 1, 1, ['Manual']]);
  moves.length = 0;
  assert.deepEqual((await run({ do: 'take', file, discard: true, revoke: [id] })).result, { generation: 1, left: false, standby: false, revoked: true, started: true });
  assert.deepEqual([moves, await revoked(here)], [['Manual', 'Start'], [true]]);
  // 存不下原本的那一份，就不放。
  const taken = join(tempDir(t), 'left.sqlite');
  fs.writeFileSync(taken, '');
  assert.equal((await run({ do: 'take', file, discard: true, left: taken })).code, 'exists');
  assert.deepEqual((await run({ do: 'keep', newest: 6 })).result, { generation: 7, standby: true, revoked: true, started: true });
  const out = join(tempDir(t), 'out.sqlite');
  assert.equal((await run({ do: 'give', file: out })).result.generation, 7);
  assert.deepEqual([moves.at(-1), fs.existsSync(out)], ['Stop', true]);

  // 有別的程式開著資料夾：撤銷不了，不開。
  moves.length = 0;
  const open = await openStorage({ dir: here });
  assert.deepEqual((await run({ do: 'start', revoke: [id] })).result, { revoked: false, started: false });
  const busy = await run({ do: 'keep' });
  assert.deepEqual([busy.code, busy.pc.generation], ['running', 7], '沒做成也說這台電腦現在是第幾代');
  await open.close();
  assert.deepEqual(moves, ['Manual']);
  // 還沒有資料的電腦：沒有裝置要撤銷。
  const empty = tempDir(t);
  assert.deepEqual([(await run({ do: 'start', dataDir: empty, revoke: [id] })).result, fs.readdirSync(empty)], [{ revoked: true, started: true }, []]);
  for (const job of [{ dataDir: 'relative' }, { service: "x'; calc" }, { do: 'format' }]) assert.equal((await run({ do: 'info', ...job })).ok, false);
  const broken = await run({ do: 'take', file: join(here, 'none.sqlite') });
  assert.ok(!broken.ok && !broken.error.includes(here), broken.error);
  assert.equal(broken.pc.generation, 7);
  assert.equal((await run({ do: 'take', file: join(here, 'none.sqlite'), dataDir: empty })).pc, null);
});

test('真的 Windows 服務：做資料包時把自動啟動改成手動；沒有這個服務就不做', { skip: process.platform !== 'win32' || !process.env.GITHUB_ACTIONS ? '要 CI 的 Windows：會建一個服務' : false }, async (t) => {
  const name = 'istock-manual-test';
  const sc = (...args: string[]) => capture('sc.exe', args) as Promise<{ code: number; stdout: string }>;
  assert.equal((await sc('create', name, 'binPath=', 'C:\\Windows\\System32\\cmd.exe', 'start=', 'auto')).code, 0);
  t.after(() => sc('delete', name));
  const dir = fs.realpathSync.native(tempDir(t));
  await data(dir, '這裡');
  assert.match((await sc('qc', name)).stdout, /AUTO_START/);
  const answer = await perform({ do: 'give', service: name, dataDir: dir, file: join(tempDir(t), 'out.sqlite') });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.match((await sc('qc', name)).stdout, /DEMAND_START/);
  assert.equal((await perform({ do: 'give', service: 'istock-none', dataDir: dir, file: join(tempDir(t), 'out.sqlite') })).code, 'not-manual');
});

test('問、改這台電腦是不是備援：經過真的 istock-admin 與管理通道', async (t) => {
  const dir = fs.realpathSync.native(tempDir(t));
  let standby = true;
  const channel = createAdminChannel({ dataDir: dir, platform: currentPlatform(), commands: { 'kbars-standby': async (args) => { if (typeof args.on === 'boolean') standby = args.on; return { standby }; } } });
  await channel.listen();
  t.after(() => channel.close());
  const local = createLocal({ service: 'istock', folder: tempDir(t), env: { ProgramData: 'X:' }, run: (file: string, args: string[], more: object) => capture(file, args.map((arg) => (arg.startsWith('X:') ? dir : arg)), more) });
  assert.deepEqual([await local.standby(), await local.notStandby(), standby, await local.standby()], [true, true, false, false]);
});

test('記在電腦的：檔壞了、欄位不對都打得開；換了主機的網址不收', async (t) => {
  const file = join(tempDir(t), 'iStock', 'host-istock.json');
  const protection = { protect: async (text: string) => `x${text}`, unprotect: async (text: string) => text.slice(1) };
  const store = openStore({ file, protection });
  await store.saveHost({ address: HOST, key: 'k', id: 'aa' });
  store.heard({ generation: 3, newest: 2 }, false);
  store.heard({ generation: 90, newest: 90 }, true);
  store.save({ moving: 'hand-back', revoke: { host: ['a'.repeat(18)], pc: [] } }); // leak-ok: 自編的裝置代號
  // K 棒由誰上傳：主機的比電腦給過它的新才算換成過；別台主機的不能比。
  store.save({ uploads: true, pcGeneration: 3 });
  store.heard({ generation: 9, newest: 0 }, true);
  store.heard({ generation: 4, newest: 0 }, false);
  assert.equal(store.data.uploads, true);
  store.save({ pcCounts: true });
  store.heard({ generation: 3, newest: 0 }, false);
  assert.equal(store.data.uploads, true);
  store.heard({ generation: 4, newest: 0 }, false);
  assert.equal(store.data.uploads, false);
  store.save({ newest: 3, pcGeneration: undefined, pcCounts: false });
  const again = openStore({ file, protection });
  assert.deepEqual([again.data.newest, again.data.moving, again.data.revoke.host.length, await again.hostKey()], [3, 'hand-back', 1, 'k']);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...saved, host: { ...saved.host, address: 'https://example.com:8443' }, newest: 'x', moving: 'me', revoke: { host: 'x', pc: [1, 'zz'] }, kbars: 3 }));
  const odd = openStore({ file, protection }).data;
  assert.deepEqual([odd.host, odd.newest, odd.moving, odd.revoke, odd.kbars], [undefined, 0, undefined, { host: [], pc: [] }, undefined]);
  // 帳務的：放進主機做到一半的記得住；被改過的不收，多出來的欄位不留。
  const books = { code: 'f'.repeat(16), pc: true, fresh: true, todo: { to: 'host', code: 'ask', error: 'x', ask: [{ account: 'sinopac-S1', same: 1, differ: 2 }], from: 'backup', restored: 'damaged' }, confirm: { host: true, pc: false } };
  store.save({ moving: 'books-host', books });
  const kept = openStore({ file, protection }).data;
  assert.deepEqual([kept.moving, kept.books], ['books-host', books]);
  const nothing = { code: undefined, pc: false, fresh: false, todo: undefined, confirm: { host: false, pc: false } };
  for (const [bad, want] of [[undefined, nothing], [{ code: 'x', pc: 1, fresh: 'a', todo: { to: 'zz', code: 'a', error: 'b' }, confirm: 3 }, nothing], [{ todo: { ...books.todo, more: 1, from: 'zz', restored: 1, ask: [{ account: 5 }] } }, { ...nothing, todo: { to: 'host', code: 'ask', error: 'x' } }], [{ todo: { to: 'pc', code: 3, error: 'b' } }, nothing]]) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, books: bad }));
    assert.deepEqual(openStore({ file, protection }).data.books, want);
  }
  fs.writeFileSync(file, 'half');
  assert.equal(openStore({ file, protection }).data.host, undefined);
  assert.throws(() => placesFor('istock', {}), /找不到/);
});

test('備份：拿最新的一代、同一代拿最晚的；壞的跳過；上次做到一半的清掉', async (t) => {
  const [here, folder] = [tempDir(t), tempDir(t)];
  await data(here, '這裡');
  fs.writeFileSync(join(folder, 'part-1.sqlite'), 'half');
  let at = 0;
  const backups = createBackups(folder, () => at);
  assert.deepEqual([fs.readdirSync(folder), backups.latest()], [[], undefined]);
  const T = 1_796_000_000_000;
  for (at of [T + 2, T + 5, T + 3]) { const part = backups.part(); await exportPackage(here, part, T * 2); backups.keep(part, 'host'); }
  at = T + 9;
  assert.equal(backups.latest().at, T + 5);
  fs.writeFileSync(join(folder, `host-g8-${'9'.repeat(13)}.sqlite`), 'broken');
  assert.equal(backups.latest().at, T + 5);
});

test('和面板說話：一行一個，看不懂的跳過；樣子沒變不重送；面板關掉時手上的先做完', async () => {
  const input = new PassThrough();
  const lines: any[] = [];
  let finish = () => {};
  let ticks = 0;
  const done = serve({
    input, write: (line: string) => { lines.push(JSON.parse(line)); }, everyMs: 5,
    create: (emit: (event: unknown) => void) => ({
      load: async () => {}, tick: async () => { ticks++; emit({ event: 'view', view: { paired: false } }); if (ticks < 3) emit({ event: 'page', page: null }); },
      run: async (name: string, args: unknown) => { if (name === 'slow') await new Promise<void>((resolve) => { finish = resolve; }); return { ok: true, result: args }; },
    }),
  }).then(() => { lines.push('done'); });
  // Windows PowerShell 5.1 送來的第一行前面會多一個 BOM：照樣要回答。
  input.write('\uFEFF{"id":3,"cmd":"echo","args":{"a":"第一句"}}\nnot json\n"text"\n{"cmd":"x"}\n{"id":1,"cmd":"echo","args":{"a":"中文"}}\n{"id":2,"cmd":"slow"}\n');
  assert.ok(await until(() => lines.length === 5 && ticks > 3));
  assert.deepEqual(lines.filter((one) => one.event), [{ event: 'view', view: { paired: false } }, { event: 'page', page: null }, { event: 'page', page: null }], '樣子沒變不重送，換頁每次都送');
  assert.deepEqual(lines.filter((one) => one.id), [{ id: 3, ok: true, result: { a: '第一句' } }, { id: 1, ok: true, result: { a: '中文' } }]);
  input.end();
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  assert.equal(lines.length, 5);
  finish();
  await done;
  assert.deepEqual(lines.slice(5), [{ id: 2, ok: true }, 'done']);
});

test('連不到的主機：一句話說清楚，不帶網址', async () => {
  // 127.0.0.1 的 1 號埠沒有人在聽。
  const answer = await createClient({ address: HOST, key: 'k', tls: { hostname: '127.0.0.1', port: 1 } }).call('status');
  assert.deepEqual(answer, { ok: false, code: 'unreachable', error: '連不到主機' });
});

test('Windows：鑰匙用這個帳號的 DPAPI 存；查得到沒有這個服務', windows, async (t) => {
  const file = join(tempDir(t), 'host-istock.json');
  await openStore({ file }).saveHost({ address: HOST, key: 'fake-panel-key', id: 'aa' });
  assert.ok(!fs.readFileSync(file, 'utf8').includes('fake-panel-key'));
  assert.equal(await openStore({ file }).hostKey(), 'fake-panel-key');
  const local = createLocal({ service: 'istock-no-such', folder: tempDir(t) });
  assert.equal(await local.state(), 'missing');
  // 每一台 Windows 都有、一直開著的服務。
  assert.equal(await createLocal({ service: 'EventLog', folder: tempDir(t) }).state(), 'running');
});

test('Windows：真的經提高權限的視窗跑一次（路徑有中文、空白、單引號），結果拿得回來，用過的資料夾不留', windows, async (t) => {
  const root = join(tempDir(t), "資料 夾's");
  const dataDir = join(root, 'iStock', 'data', 'istock-ci');
  fs.mkdirSync(dataDir, { recursive: true });
  await data(dataDir, '這裡');
  const folder = join(root, 'work');
  const local = createLocal({ service: 'istock-ci', folder, env: { ProgramData: root } });
  const answer = await local.elevate({ do: 'info' });
  assert.deepEqual([answer.ok, answer.result?.pc?.groups, fs.readdirSync(folder)], [true, 1, []], JSON.stringify(answer));
  // 沒有這個服務：改不成手動啟動，不做資料包。
  assert.equal((await local.elevate({ do: 'give', file: join(folder, 'x.sqlite') })).code, 'not-manual');
  assert.equal(fs.existsSync(join(folder, 'x.sqlite')), false);
  // 按「否」、跑不起來：分得出來。
  const no = createLocal({ service: 'istock-ci', folder, env: { ProgramData: root }, run: async () => ({ code: 9, stdout: '' }) });
  assert.equal((await no.elevate({ do: 'info' })).code, 'declined');
});

test('Windows：installer/istock-host.cmd 接上固定版本的 Node，送得出樣子、按得了鈕，標準輸入結束就結束', windows, async (t) => {
  const home = tempDir(t);
  const cmd = fileURLToPath(new URL('../../../installer/istock-host.cmd', import.meta.url));
  const child = spawn('cmd.exe', ['/d', '/s', '/c', `""${cmd}" --service istock-no-such"`], { stdio: ['pipe', 'pipe', 'inherit'], windowsVerbatimArguments: true, env: { ...process.env, APPDATA: join(home, 'r'), LOCALAPPDATA: join(home, 'l') } });
  let out = '';
  child.stdout.on('data', (chunk) => { out += String(chunk); });
  child.stdin.write('{"id":1,"cmd":"look"}\n{"id":2,"cmd":"press","args":{"act":"connect","args":{"inputs":{"address":"x","code":"1"}}}}\n');
  assert.ok(await until(() => out.includes('"id":1') && out.includes('"id":2'), 60_000), out);
  const answers = out.trim().split(/\r?\n/).map((line) => JSON.parse(line) as any);
  assert.deepEqual(answers.filter((one) => one.event), [{ event: 'view', view: { paired: false } }]);
  assert.equal(answers.find((one) => one.id === 1).ok, true);
  assert.match(answers.find((one) => one.id === 2).result.note, /^網址不對/);
  child.stdin.end();
  assert.equal(await new Promise((resolve) => { child.on('close', resolve); }), 0);
});


test('撤銷電腦上的裝置：istock-admin 說失敗時看清單，早就撤銷、不在的算做到；時間到被結束的不算成功', async (t) => {
  const [gone, on] = ['a'.repeat(18), 'b'.repeat(18)]; // leak-ok: 自編的裝置代號
  let list: unknown = [{ id: gone, revoked: true }, { id: on, revoked: false }];
  const local = createLocal({ service: 'istock', folder: tempDir(t), env: {}, run: async (_: string, args: string[]) => (args.includes('devices') && list ? { code: 0, stdout: JSON.stringify(list) } : { code: 1, stdout: '' }) });
  assert.deepEqual([await local.revoke(gone), await local.revoke('c'.repeat(18)), await local.revoke(on)], [true, true, false]); // leak-ok: 自編的裝置代號
  list = undefined;
  assert.equal(await local.revoke(gone), false, '問不到就不知道');
  const said: string[][] = [];
  const fine = createLocal({ service: 'istock', folder: tempDir(t), env: {}, run: async (_: string, args: string[]) => { said.push(args.slice(1, 3)); return { code: 0, stdout: '{}' }; } });
  assert.deepEqual([await fine.revoke(on), said], [true, [['revoke', on]]]);
  assert.deepEqual([await fine.notStandby(), said[1], await local.notStandby(), await local.standby()], [true, ['kbars-standby', 'off'], false, undefined]);
  assert.notEqual((await capture(join(tempDir(t), '沒有這個程式'), [])).code, 0);
  assert.notEqual((await capture(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 200 })).code, 0);
});

test('看兩邊的那一次出錯：小程式不能跟著結束，後面的動作照樣回答', async () => {
  const input = new PassThrough();
  const lines: string[] = [];
  let looks = 0;
  const done = serve({ input, everyMs: 5, write: (line: string) => { lines.push(line); }, create: () => ({ load: async () => {}, tick: async () => { looks++; throw new Error('讀不到'); }, run: async () => ({ ok: true, result: looks }) }) });
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  input.end('{"id":1,"cmd":"look"}\n');
  await done;
  assert.deepEqual([lines.length, JSON.parse(lines[0]!).ok, looks > 1], [1, true, true]);
});

test('帳務的指令：鑰匙只從標準輸入給；沒印、印到一半的說得出來；要使用者自己貼的那一行帶完整的路徑', async () => {
  const asked: { args: string[]; input: string | undefined; signal: AbortSignal | undefined }[] = [];
  let stdout = '';
  const vault = createMemoryVault();
  const local = createLocal({ service: 'istock', folder: '.', env: { ProgramData: 'X:' }, vault: async () => vault, run: async (_: string, args: string[], more: { input?: string; signal?: AbortSignal }) => { asked.push({ args, input: more.input, signal: more.signal }); return { code: 1, stdout }; } });
  assert.equal((await local.backupKey()).code, 'no-key');
  const { result } = await local.backupKey(true);
  assert.deepEqual((await local.backupKey(true)).result, result, '已經有的不換');
  assert.match(result.code, /^(?:[0-9A-Z]{7}-){7}[0-9A-Z]{7}$/);
  for (const [text, code] of [['', 'interrupted'], ['{"ok":', 'interrupted'], ['{"ok":false,"code":"damaged","error":"壞了"}\r\n', 'damaged'], ['{"ok":true,"result":{"fetches":3}}\n', undefined]] as const) {
    stdout = text;
    assert.equal((await local.mergeBooks('file', result.key, ['sinopac-S1', 'sinopac-F1'])).code, code);
  }
  assert.ok(asked.every(({ args, input }) => input === `${result.key}\n` && !args.join(' ').includes(result.key) && args.join(' ').includes('--same sinopac-S1,sinopac-F1')));
  const { signal } = new AbortController();
  await local.sealBooks('x', result.key, signal);
  await local.checkBooks('x', result.key, undefined, signal);
  await local.mergeBooks('x', result.key, [], signal);
  assert.ok(asked.slice(-3).every((one) => one.signal === signal));
  assert.match(local.adminLine('accounting-confirm'), /^& '.+' '.+admin-cli\.ts' accounting-confirm --data-dir 'X:.+istock'$/);
  await vault.set('accounting.backup-key', '看不懂');
  assert.equal((await local.backupKey()).code, 'key');
});

test('停下來的：等那個程式真的結束才回答（它開著的檔才刪得掉），說為什麼停；早就停的不開', async (t) => {
  const file = join(tempDir(t), 'open');
  const stop = new AbortController();
  const asked = capture(process.execPath, ['-e', `const fs = require('fs'); fs.writeSync(fs.openSync(process.argv[1], 'w'), String(process.pid)); setInterval(() => {}, 1000);`, file], { signal: stop.signal });
  assert.ok(await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== ''));
  const pid = Number(fs.readFileSync(file, 'utf8'));
  stop.abort();
  await asked;
  assert.throws(() => process.kill(pid, 0));
  fs.rmSync(file);

  const cut = new AbortController();
  const halfway = createLocal({ service: 'istock', folder: '.', env: { ProgramData: 'X:' }, run: async () => { cut.abort({ ok: false, code: 'stopped', error: '太久了' }); return { code: 1, stdout: '' }; } });
  assert.equal((await halfway.mergeBooks('x', 'k', [], cut.signal)).code, 'stopped');

  let ran = 0;
  const local = createLocal({ service: 'istock', folder: '.', env: { ProgramData: 'X:' }, run: async () => { ran++; return { code: 1, stdout: '' }; } });
  const late = new AbortController();
  late.abort({ ok: false, code: 'stopped', error: '太久了' });
  assert.deepEqual([await local.sealBooks('x', 'k', late.signal), await local.checkBooks('x', 'k', undefined, AbortSignal.abort()), ran], [{ ok: false, code: 'stopped', error: '太久了' }, { ok: false, code: 'stopped', error: '做到一半先停下來了' }, 0]);
});

test('Windows：備份的鑰匙存在這個帳號、檔裡看不到；istock-admin 用的是同一把', windows, async (t) => {
  const dir = tempDir(t);
  const { APPDATA } = process.env;
  t.after(() => { process.env.APPDATA = APPDATA; });
  process.env.APPDATA = dir;
  const local = createLocal({ service: 'istock', folder: dir });
  assert.equal((await local.backupKey()).code, 'no-key');
  const { result } = await local.backupKey(true);
  assert.equal((await local.backupKey()).result.id, result.id);
  assert.ok(!fs.readFileSync(join(dir, 'iStock', 'accounting-backup.json'), 'utf8').includes(result.key));
  const cli = await capture(process.execPath, [fileURLToPath(new URL('../src/admin-cli.ts', import.meta.url)), 'accounting-backup-key', '--json', '--data-dir', join(dir, 'data')]);
  assert.deepEqual(JSON.parse(cli.stdout).result, { code: result.code, fresh: false });
});
