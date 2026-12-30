// K 棒資料模組的 1 分 K 與同步到使用者的資料夾（docs/tasks/minute-kbars.md 3.7、3.8）。
// - 一個月一個檔，沒有來源欄；只收對得上官方日 K 的天；沒成交的分鐘、伺服器自己合成的不收；官方還沒公布的最近幾天留著下次出。
// - 內容沒變不換檔、不重傳；內容變了同一個檔名重傳。
// - 匯入到另一個伺服器是 kbars（只補洞）。
// - 同步：先寫暫存檔、雜湊對了才改名；manifest 一樣；我們出的舊檔刪掉，別的檔不碰；git 的工作樹裡拒絕。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Bar, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { createKbars, sha256File } from '../src/sources/kbars.ts';
import type { PublishFetch } from '../src/sources/kbars-publish.ts';
import { matchesDaily } from '../src/sources/kbars-minute.ts';
import { checkMirrorDir, mirrorFiles } from '../src/sources/kbars-mirror.ts';
import { markMinuteDirty, minuteDirty } from '../src/sources/minute-dirty.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const ID = 'TWSE:000077';
const inst = { type: 'instrument', v: 0, ts: 0, instrument: ID, symbol: '000077', venue: 'TWSE', name: '甲', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' } as Instrument;
const daily = (day: string, high: number, low: number, close: number): Bar => ({
  type: 'bar', v: 0, instrument: ID, source: 'exchange', interval: '1d', ts: localToMicros('TWSE', day, 13, 30), start: localToMicros('TWSE', day),
  tradingDay: day, open: close, high, low, close, volume: 3000, final: true,
});
const minute = (day: string, h: number, m: number, o: number, hi: number, lo: number, c: number, volume = 1000, source = 'sinopac'): Bar => {
  const start = localToMicros('TWSE', day, h, m);
  return { type: 'bar', v: 0, instrument: ID, source, interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open: o, high: hi, low: lo, close: c, volume, final: true };
};
/** 一天：09:00、10:00（量 0、價格在範圍外：沒成交的分鐘不算也不放）、13:29。 */
const dayOf = (day: string, source = 'sinopac') => [
  minute(day, 9, 0, 1000, 1010, 995, 1005, 1000, source),
  minute(day, 10, 0, 2000, 2000, 2000, 2000, 0, source),
  minute(day, 13, 29, 1005, 1008, 1000, 1002, 1000, source),
];

async function server(t: TestContext, clock: { now: number }, publishFetch?: PublishFetch, auto?: { tick?: () => Promise<void> }, extra: Instrument[] = []) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const secrets: Record<string, string> = publishFetch ? { 'github.kbars-token': '0000-token' } : {}; // leak-ok: 測試用的假金鑰
  const list: Instrument[] = [inst, ...extra];
  const host = { dataDir: dir, storage, core: { instrumentList: () => list }, log: { info() {}, warn() {} }, onStop() {}, vault: () => ({ get: (n: string) => secrets[n] }) } as unknown as CommandHost;
  const minuteBusy = { v: false };
  const kb = createKbars(host, {
    systemNow: () => clock.now, autoStart: auto !== undefined, exchangeBusy: async () => false, minuteBusy: () => minuteBusy.v, ...(publishFetch ? { publishFetch } : {}),
    setTimer: (fn) => { if (auto) auto.tick = fn; return 1; }, clearTimer: () => {},
  });
  const commands = kb.commands;
  const settle = async (): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 400; i++) {
      const s = await commands['kbars-status']!({}) as { running: boolean };
      if (!s.running) return s as unknown as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  return { dir, storage, commands, settle, minuteBusy, list, busy: kb.busy };
}

interface MinuteEntry { name: string; month: string; sha256: string; bars: number; instruments: number; excludedDays: number; through: string }
type Status = { job: { result: { minute: { exported: number; unchanged: number; pending: number }; mirror: unknown; published: { uploaded: number } }; error?: string }; manifest: { minute?: { files: MinuteEntry[] } }; mirror: { set: boolean; files: number; last: { copied?: number; removed?: number; error?: string } } };

test('matchesDaily：只看有成交的那幾根，最高、最低、最後一根的收盤要一樣', () => {
  assert.equal(matchesDaily(dayOf('2026-12-01'), { high: 1010, low: 995, close: 1002 }), true);
  assert.equal(matchesDaily(dayOf('2026-12-01'), { high: 1011, low: 995, close: 1002 }), false);
  assert.equal(matchesDaily([minute('2026-12-01', 9, 0, 1, 1, 1, 1, 0)], { high: 1, low: 1, close: 1 }), false, '整天沒成交');
});

test('1 分 K 一個月一個檔：只收對得上官方日 K 的天；沒有來源欄；官方還沒公布的留著；內容沒變不換檔；匯入到另一個伺服器是 kbars', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002), daily('2026-12-02', 1099, 995, 1002)]);
  // 12-01 對得上；12-02 最高對不上；12-03 官方沒有（超過 5 天：不收、算進 excludedDays）；12-18 官方還沒公布（5 天內：留著）。
  // 12-04 只有伺服器自己合成的：不收。
  await a.storage.importMinuteBars([...dayOf('2026-12-01'), ...dayOf('2026-12-02'), ...dayOf('2026-12-03'), ...dayOf('2026-12-18')]);
  a.storage.enqueueBars(dayOf('2026-12-04', 'core').map((bar) => ({ table: 'bar', bar })));
  await a.storage.flush();
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await markMinuteDirty(a.storage, ['2026-12']);
  await a.commands['kbars-minute-export']!({});
  const s = await a.settle() as unknown as Status;
  assert.equal(s.job.error, undefined);
  const f = s.manifest.minute!.files[0]!;
  assert.deepEqual([f.name, f.month, f.bars, f.instruments, f.excludedDays, f.through], ['kbars-1m-2026-12.sqlite', '2026-12', 2, 1, 2, '2026-12-01']);
  assert.deepEqual(s.job.result.minute, { months: 1, exported: 1, unchanged: 0, pending: 1 });
  assert.deepEqual(await minuteDirty(a.storage), ['2026-12'], '有官方還沒公布的天：留著下次再出');
  const file = join(a.dir, 'kbars', f.name);
  assert.equal(await sha256File(file), f.sha256);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.doesNotMatch((db.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('bar_1m')").get() as { c: string }).c, /source/);
  assert.deepEqual((db.prepare('SELECT trading_day, minute, volume FROM bar_1m ORDER BY minute').all() as { trading_day: string; minute: number }[]).map((r) => [r.trading_day, r.minute]), [['2026-12-01', 540], ['2026-12-01', 809]]);
  assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, 'istock-kbars-1m');
  db.close();

  // 再出一次：內容一樣，不換檔。
  await a.commands['kbars-minute-export']!({});
  const again = await a.settle() as unknown as Status;
  assert.deepEqual(again.job.result.minute, { months: 1, exported: 0, unchanged: 1, pending: 1 });
  assert.equal(again.manifest.minute!.files[0]!.sha256, f.sha256);

  // 官方公布了 12-18：這次收進去、不再留著。
  await a.storage.importDailyBars([daily('2026-12-18', 1010, 995, 1002)]);
  await a.commands['kbars-minute-export']!({});
  const third = await a.settle() as unknown as Status;
  assert.deepEqual([third.manifest.minute!.files[0]!.bars, third.manifest.minute!.files[0]!.through], [4, '2026-12-18']);
  assert.notEqual(third.manifest.minute!.files[0]!.sha256, f.sha256);
  assert.deepEqual(await minuteDirty(a.storage), []);

  const b = await server(t, clock);
  await b.commands['kbars-import']!({ path: join(a.dir, 'kbars', f.name), sha256: third.manifest.minute!.files[0]!.sha256 });
  const imported = await b.settle() as { job: { result: { bars: number }; error?: string } };
  assert.equal(imported.job.error, undefined);
  assert.equal(imported.job.result.bars, 4);
  const got = await b.storage.readBars({ instrument: ID, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(got.bars.map((x) => [x.tradingDay, x.start === localToMicros('TWSE', x.tradingDay, 13, 29) ? '13:29' : '09:00', x.source]),
    [['2026-12-01', '09:00', 'kbars'], ['2026-12-01', '13:29', 'kbars'], ['2026-12-18', '09:00', 'kbars'], ['2026-12-18', '13:29', 'kbars']]);
  // 只補洞：來源的歷史 K 蓋不掉 kbars。
  await b.storage.importMinuteBars([minute('2026-12-01', 9, 0, 1, 1, 1, 1)]);
  assert.equal((await b.storage.readBars({ instrument: ID, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER })).bars[0]!.close, 1005);
});

test('指數（沒有官方日 K）不讀、不算進排除的天數', async (t) => {
  const IDX = 'TWSE:000078';
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock, undefined, undefined, [{ ...inst, instrument: IDX, symbol: '000078', kind: 'index' } as Instrument]);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars([...dayOf('2026-12-01'), ...['2026-12-01', '2026-12-02'].flatMap((d) => dayOf(d).map((b) => ({ ...b, instrument: IDX })))]);
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await markMinuteDirty(a.storage, ['2026-12']);
  await a.commands['kbars-minute-export']!({});
  const s = await a.settle() as unknown as Status;
  const f = s.manifest.minute!.files[0]!;
  assert.deepEqual([f.bars, f.instruments, f.excludedDays], [2, 1, 0]);
});

test('1 分 K 正在收集時不出；檔裡的分鐘不在一天之內就整個檔不收', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars(dayOf('2026-12-01'));
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  a.minuteBusy.v = true;
  await assert.rejects(async () => a.commands['kbars-minute-export']!({ month: '2026-12' }), /正在收集/);
  a.minuteBusy.v = false;
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  const s = await a.settle() as unknown as Status;
  const file = join(a.dir, 'kbars', s.manifest.minute!.files[0]!.name);
  const broken = join(tempDir(t), 'broken.sqlite');
  writeFileSync(broken, readFileSync(file));
  const db = new DatabaseSync(broken);
  db.exec('UPDATE bar_1m SET minute = 1440 WHERE minute = 540');
  db.close();
  const b = await server(t, clock);
  await b.commands['kbars-import']!({ path: broken });
  assert.match(String(((await b.settle()) as { job: { error?: string } }).job.error), /格式不對/);
  assert.equal((await b.storage.readBars({ instrument: ID, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.length, 0);
});

test('同步到使用者的資料夾：先同步再上傳；兩邊檔名、雜湊、manifest 一樣；只刪自己上次放的舊檔、別的檔不碰；內容變了的 1 分 K 先傳新的再換掉', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const uploads: string[] = [];
  /** 上傳的那一刻，同步的資料夾裡已經有那個檔（先同步再上傳）。 */
  let mirrorDir = '';
  const notMirroredFirst: string[] = [];
  const assets: Record<string, { id: number; name: string; state: string; size: number }[]> = {};
  const bodies: Record<string, string> = {};
  let nextId = 1;
  let manifestText = '';
  const fake: PublishFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
    if (init.method === 'GET' && u.pathname.includes('/releases/assets/')) return { ...reply(200), text: async () => manifestText };
    if (u.pathname.endsWith('/commits')) return reply(200, []);
    const tag = /\/releases\/tags\/(.+)$/.exec(u.pathname)?.[1];
    if (tag) return assets[tag] ? reply(200, { id: Object.keys(assets).indexOf(tag) + 1, body: bodies[tag], assets: assets[tag] }) : reply(404);
    if (init.method === 'POST' && u.pathname.endsWith('/releases')) {
      const req = JSON.parse(String(init.body)) as { tag_name: string; body: string };
      assets[req.tag_name] = [];
      bodies[req.tag_name] = req.body;
      return reply(201, { id: Object.keys(assets).indexOf(req.tag_name) + 1, body: req.body, assets: [] });
    }
    if (init.method === 'PATCH' && /\/releases\/\d+$/.test(u.pathname)) {
      const id = Number(u.pathname.split('/').at(-1));
      bodies[Object.keys(assets)[id - 1]!] = (JSON.parse(String(init.body)) as { body: string }).body;
      return reply(200);
    }
    if (u.hostname === 'uploads.github.com') {
      const id = Number(/releases\/(\d+)\/assets/.exec(u.pathname)?.[1]);
      const name = u.searchParams.get('name')!;
      uploads.push(name);
      if (Buffer.isBuffer(init.body)) manifestText = init.body.toString();
      if (name.endsWith('.sqlite') && mirrorDir && !existsSync(join(mirrorDir, name))) notMirroredFirst.push(name);
      assets[Object.keys(assets)[id - 1]!]!.push({ id: nextId++, name, state: 'uploaded', size: Number(init.headers['Content-Length']) });
      return reply(201);
    }
    if (init.method === 'PATCH') {
      const id = Number(u.pathname.split('/').at(-1));
      for (const k of Object.keys(assets)) for (const x of assets[k]!) if (x.id === id) x.name = (JSON.parse(String(init.body)) as { name: string }).name;
      return reply(200);
    }
    if (init.method === 'DELETE') {
      const id = Number(u.pathname.split('/').at(-1));
      for (const k of Object.keys(assets)) assets[k] = assets[k]!.filter((x) => x.id !== id);
      return reply(204);
    }
    return reply(500);
  };
  const a = await server(t, clock, fake);
  await a.storage.setSetting('kbars.repo', 'owner0000/kbar-module'); // leak-ok: 測試用的假 repo
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002), daily('2026-12-02', 1010, 995, 1002)]);
  await a.storage.importMinuteBars(dayOf('2026-12-01'));
  const mirror = tempDir(t);
  mirrorDir = mirror;
  writeFileSync(join(mirror, 'kbars-full-2020-01-01.sqlite'), 'old');
  writeFileSync(join(mirror, 'notes.txt'), 'keep');
  await assert.rejects(async () => a.commands['kbars-mirror']!({ dir: 'relative/dir' }), /完整的路徑/);
  await assert.rejects(async () => a.commands['kbars-mirror']!({ dir: join(mirror, 'missing') }), /不存在/);
  const repo = tempDir(t);
  mkdirSync(join(repo, '.git'));
  mkdirSync(join(repo, 'data'));
  await assert.rejects(async () => a.commands['kbars-mirror']!({ dir: join(repo, 'data') }), /git 的工作樹/);
  const refused = checkMirrorDir(join(repo, 'data'));
  assert.equal(!refused.ok && !refused.reason.includes(repo), true, '原因裡沒有路徑');
  // 連結放在工作樹外面、指到工作樹裡面：照真正的位置判斷。
  const outside = tempDir(t);
  symlinkSync(join(repo, 'data'), join(outside, 'link'), 'dir');
  await assert.rejects(async () => a.commands['kbars-mirror']!({ dir: join(outside, 'link') }), /git 的工作樹/);
  assert.deepEqual(await a.commands['kbars-mirror']!({ dir: mirror }), { result: 'ok', sync: 'nothingExported' });

  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  const s = await a.settle() as unknown as Status;
  assert.equal(s.job.error, undefined);
  const local = JSON.parse(readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8')) as { full: { name: string; sha256: string }; minute: { files: MinuteEntry[] } };
  assert.equal(readFileSync(join(mirror, 'manifest.json'), 'utf8'), readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8'), 'manifest 一樣');
  for (const f of [local.full, local.minute.files[0]!]) assert.equal(await sha256File(join(mirror, f.name)), f.sha256, f.name);
  assert.equal(existsSync(join(mirror, 'kbars-full-2020-01-01.sqlite')), true, '第一次同步到這個資料夾：原本就在裡面的不刪（重裝、換資料夾時不會被當成多的）');
  assert.equal(readFileSync(join(mirror, 'notes.txt'), 'utf8'), 'keep', '別的檔不碰');
  assert.deepEqual([s.mirror.set, s.mirror.files], [true, 2]);
  assert.ok(uploads.includes('kbars-1m-2026-12.sqlite'));
  assert.deepEqual(notMirroredFirst, [], '先同步再上傳');

  // 內容變了：同一個檔名重傳，同步過去的也換掉。
  uploads.length = 0;
  await a.storage.importMinuteBars(dayOf('2026-12-02'));
  await markMinuteDirty(a.storage, ['2026-12']);
  await a.commands['kbars-minute-export']!({});
  const s2 = await a.settle() as unknown as Status;
  const changed = s2.manifest.minute!.files[0]!;
  assert.equal(changed.bars, 4);
  assert.deepEqual(uploads.filter((x) => x.startsWith('kbars-')), ['kbars-1m-2026-12.sqlite.new'], '只重傳變了的那個月（先用另一個名字傳新的，傳好了才換）');
  assert.equal(await sha256File(join(mirror, changed.name)), changed.sha256);
  assert.deepEqual(assets['kbars-1m-2026-12']!.map((x) => x.name), ['kbars-1m-2026-12.sqlite'], '舊的附件換掉');
  // 沒變：不重傳。
  uploads.length = 0;
  await a.commands['kbars-publish']!({});
  await a.settle();
  assert.deepEqual(uploads, [], '檔與 manifest 都沒變：都不重傳');

  // 新的完整檔：上次自己放的舊完整檔刪掉，原本就在的不碰。
  const oldFull = local.full.name;
  await a.storage.importDailyBars([daily('2026-12-03', 1010, 995, 1002)]);
  await a.commands['kbars-export']!({ full: true });
  const s3 = await a.settle() as unknown as Status;
  assert.equal(s3.job.error, undefined);
  assert.equal(existsSync(join(mirror, oldFull)), false, '自己上次放的、不在 manifest 裡了：刪掉');
  assert.equal(existsSync(join(mirror, 'kbars-full-2020-01-01.sqlite')), true);
  assert.equal(existsSync(join(mirror, changed.name)), true, '1 分 K 照舊');
  assert.equal(readFileSync(join(mirror, 'notes.txt'), 'utf8'), 'keep');
});

test('manifest 壞了或不見了：不當成空的（不出少了 1 分 K 的 manifest、不刪資料夾裡的檔）', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars(dayOf('2026-12-01'));
  const mirror = tempDir(t);
  await a.commands['kbars-mirror']!({ dir: mirror });
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  await a.settle();
  const before = readdirSync(mirror).sort();
  assert.ok(before.includes('kbars-1m-2026-12.sqlite'));
  writeFileSync(join(a.dir, 'kbars', 'manifest.json'), '{ 壞掉');
  await a.commands['kbars-export']!({ full: true });
  const s = await a.settle() as unknown as Status;
  assert.match(String(s.job.error), /manifest\.json 壞了/);
  assert.deepEqual(readdirSync(mirror).sort(), before, '資料夾沒動');
  assert.equal(readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8'), '{ 壞掉', '不自己覆蓋');
  await assert.rejects(async () => a.commands['kbars-minute-export']!({}), /壞了/);
  assert.match(JSON.stringify((s as unknown as { manifest: unknown }).manifest), /壞了/);
  rmSync(join(a.dir, 'kbars', 'manifest.json'));
  await a.commands['kbars-export']!({ full: true });
  assert.match(String(((await a.settle()) as unknown as Status).job.error), /不見了/);
  assert.deepEqual(readdirSync(mirror).sort(), before, '資料夾沒動');
});

test('整個 kbars/ 被刪掉再出完整檔：資料夾裡的 1 分 K 檔留著，之後重出別的月份也不刪', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-11-30', 1010, 995, 1002), daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars([...dayOf('2026-11-30'), ...dayOf('2026-12-01')]);
  const mirror = tempDir(t);
  await a.commands['kbars-mirror']!({ dir: mirror });
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await markMinuteDirty(a.storage, ['2026-11', '2026-12']);
  await a.commands['kbars-minute-export']!({});
  await a.settle();
  assert.ok(existsSync(join(mirror, 'kbars-1m-2026-11.sqlite')) && existsSync(join(mirror, 'kbars-1m-2026-12.sqlite')));
  rmSync(join(a.dir, 'kbars'), { recursive: true });
  await a.commands['kbars-export']!({ full: true });
  assert.equal(((await a.settle()) as unknown as Status).job.error, undefined);
  assert.ok(existsSync(join(mirror, 'kbars-1m-2026-11.sqlite')), 'manifest 沒有 1 分 K 那一段：不刪');
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  await a.settle();
  assert.ok(existsSync(join(mirror, 'kbars-1m-2026-11.sqlite')), '只重出 12 月之後，11 月的照樣留著');
  assert.ok(existsSync(join(mirror, 'kbars-1m-2026-12.sqlite')));
});

test('下市的（今天的清單沒有）：重出那個月時照舊放進去', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002), daily('2026-12-02', 1010, 995, 1002)]);
  await a.storage.importMinuteBars(dayOf('2026-12-01'));
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  await a.settle();
  a.list.length = 0;
  await a.storage.importMinuteBars(dayOf('2026-12-02'));
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  const s = await a.settle() as unknown as Status;
  const f = s.manifest.minute!.files[0]!;
  assert.deepEqual([f.instruments, f.bars], [1, 4], '還在，也收了新的那一天');
});

test('同步時一個檔失敗：其他的照做，manifest 與舊檔先不動、下一次再補', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars(dayOf('2026-12-01'));
  const mirror = tempDir(t);
  await a.commands['kbars-mirror']!({ dir: mirror });
  // 1 分 K 的檔名在資料夾裡是一個資料夾：改名過去會失敗。
  mkdirSync(join(mirror, 'kbars-1m-2026-12.sqlite'));
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  const s = await a.settle() as unknown as Status;
  assert.match(String(s.mirror.last.error), /1 個檔沒有同步成功/);
  assert.equal((JSON.parse(readFileSync(join(mirror, 'manifest.json'), 'utf8')) as { minute?: unknown }).minute, undefined, 'manifest 先不換（還是只有日 K 的那一份）');
  assert.ok(readdirSync(mirror).some((n) => n.startsWith('kbars-full-')), '其他的檔照做');
  assert.equal(readdirSync(mirror).filter((n) => n.endsWith('.tmp')).length, 0, '暫存檔清掉');
});

test('讀狀態的途中剛好跑完：不會說「跑完了」卻給跑完以前的同步結果', async (t) => {
  const a = await server(t, { now: localToMicros('TWSE', '2026-12-20', 20, 0) });
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.commands['kbars-mirror']!({ dir: tempDir(t) });
  const read = a.storage.getSetting.bind(a.storage);
  await a.commands['kbars-export']!({ full: true });
  // 讀到舊的同步結果之後，等到跑完才往下讀。
  let held = false;
  a.storage.getSetting = async (key: string) => {
    const value = await read(key);
    if (key === 'kbars.mirrorState' && !held) { held = true; for (let i = 0; a.busy() && i < 2000; i++) await new Promise((r) => setTimeout(r, 5)); }
    return value;
  };
  const s = await a.commands['kbars-status']!({}) as unknown as Status & { running: boolean };
  assert.ok(held && !a.busy());
  assert.ok(s.running || s.mirror.last?.copied, '還沒看到新的結果，就要說還在跑');
  const done = await a.settle() as unknown as Status;
  assert.equal(done.mirror.last.copied, 1);
});

test('官方日 K 還沒公布的月份：交易所又補完一次才再出，不每 10 分鐘整個月重出', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const auto: { tick?: () => Promise<void> } = {};
  const a = await server(t, clock, undefined, auto);
  await a.storage.importDailyBars([daily('2026-12-01', 1010, 995, 1002)]);
  await a.storage.importMinuteBars([...dayOf('2026-12-01'), ...dayOf('2026-12-18')]);
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastSuccessAt: 1 }));
  await markMinuteDirty(a.storage, ['2026-12']);
  // 等檢查看完（要先讀磁碟上的設定）再看有沒有在跑，不靠猜要等幾毫秒。
  const fire = async () => { await auto.tick!(); return await a.settle() as unknown as Status & { job: { startedAt: number } }; };
  const first = await fire();
  assert.equal(first.job.result.minute.pending, 1);
  clock.now += 10 * 60_000_000;
  const second = await fire();
  assert.equal(second.job.startedAt, first.job.startedAt, '交易所沒再補完：不重出');
  await a.storage.importDailyBars([daily('2026-12-18', 1010, 995, 1002)]);
  await a.storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastSuccessAt: 2 }));
  clock.now += 10 * 60_000_000;
  const third = await fire();
  assert.notEqual(third.job.startedAt, first.job.startedAt);
  assert.equal(third.job.result.minute.pending, 0);
  assert.deepEqual(await minuteDirty(a.storage), []);
});

test('中文路徑的資料夾：同步、換掉舊檔、清暫存檔與沒刪成的測試檔都不會讓程式當掉（Node 24 在 Windows 上用 rmSync 刪中文路徑會整個當掉）', async (t) => {
  const base = tempDir(t);
  const src = join(base, 'src');
  const dest = join(base, '中文資料夾', 'K棒');
  mkdirSync(src);
  mkdirSync(dest, { recursive: true });
  const name = 'kbars-1m-2026-11.sqlite';
  writeFileSync(join(src, name), 'new');
  const sha = await sha256File(join(src, name));
  writeFileSync(join(dest, 'kbars-1m-2026-10.sqlite'), 'old');
  writeFileSync(join(dest, `.${name}.tmp`), 'half');
  writeFileSync(join(dest, '.istock-write-test-123'), '');
  writeFileSync(join(dest, '筆記.txt'), 'keep');
  try {
    assert.equal(checkMirrorDir(dest).ok, true);
    assert.equal(existsSync(join(dest, '.istock-write-test-123')), false, '之前沒刪成的測試檔清掉了');
    const r = await mirrorFiles({
      src, dest, files: [{ name, sha256: sha, bytes: 3 }], manifestJson: '{}', known: { 'kbars-1m-2026-10.sqlite': 'x' },
    });
    assert.deepEqual({ copied: r.copied, removed: r.removed, failed: r.failed }, { copied: 1, removed: 1, failed: [] });
    assert.deepEqual(readdirSync(dest).sort(), [name, 'manifest.json', '筆記.txt'].sort());
    assert.equal(readFileSync(join(dest, name), 'utf8'), 'new');
  } finally {
    // 測試工具最後用 rmSync 整個刪掉暫存資料夾：中文的部分先自己用 unlink、rmdir 刪。
    for (const entry of readdirSync(dest)) unlinkSync(join(dest, entry));
    rmdirSync(dest);
    rmdirSync(dirname(dest));
  }
});

test('K 棒的程式不用 rmSync 刪檔（Node 24 在 Windows 上刪中文路徑會整個當掉，nodejs/node#56049）', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const file of ['kbars.ts', 'kbars-minute.ts', 'kbars-mirror.ts', 'kbars-restore.ts']) {
    const code = readFileSync(join(here, '..', 'src', 'sources', file), 'utf8').split('\n').filter((line) => !line.trimStart().startsWith('//') && !line.includes('/**'));
    assert.equal(code.some((line) => /\brmSync\s*\(/.test(line)), false, `${file} 用了 rmSync`);
  }
});

test('3.9 只留最近一年：更早的月份從 manifest 拿掉、刪掉檔，同步的資料夾跟著刪；太舊的月份不再出', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-11-20', 20, 0) };
  const a = await server(t, clock);
  const days = ['2025-11-28', '2025-12-01', '2026-11-02'];
  await a.storage.importDailyBars(days.map((d) => daily(d, 1010, 995, 1002)));
  await a.storage.importMinuteBars(days.flatMap((d) => dayOf(d)));
  const mirror = tempDir(t);
  await a.commands['kbars-mirror']!({ dir: mirror });
  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await markMinuteDirty(a.storage, ['2025-11', '2025-12', '2026-11']);
  await a.commands['kbars-minute-export']!({});
  await a.settle();
  assert.ok(existsSync(join(mirror, 'kbars-1m-2025-11.sqlite')), '2026-11-20 時 2025 年 11 月還在一年裡');
  // 一個月後：2025 年 11 月超過一年。
  clock.now = localToMicros('TWSE', '2026-12-20', 20, 0);
  await markMinuteDirty(a.storage, ['2025-10', '2026-11']);
  await a.commands['kbars-minute-export']!({});
  await a.settle();
  const manifest = JSON.parse(readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8')) as { minute: { files: MinuteEntry[] } };
  assert.deepEqual(manifest.minute.files.map((f) => f.month), ['2025-12', '2026-11']);
  assert.equal(existsSync(join(a.dir, 'kbars', 'kbars-1m-2025-11.sqlite')), false, '伺服器這邊的檔刪了');
  assert.equal(existsSync(join(mirror, 'kbars-1m-2025-11.sqlite')), false, '同步的資料夾跟著刪');
  assert.ok(existsSync(join(mirror, 'kbars-1m-2025-12.sqlite')));
  assert.equal(existsSync(join(a.dir, 'kbars', 'kbars-1m-2025-10.sqlite')), false, '太舊的月份不出');
  assert.deepEqual(await minuteDirty(a.storage), [], '太舊的月份也不再留在要重出的清單');
});
