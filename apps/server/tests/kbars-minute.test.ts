// K 棒資料模組的 1 分 K 與同步到使用者的資料夾（docs/tasks/minute-kbars.md 3.7、3.8）。
// - 一個月一個檔，沒有來源欄；只收對得上官方日 K 的天；沒成交的分鐘、伺服器自己合成的不收；官方還沒公布的最近幾天留著下次出。
// - 內容沒變不換檔、不重傳；內容變了同一個檔名重傳。
// - 匯入到另一個伺服器是 kbars（只補洞）。
// - 同步：先寫暫存檔、雜湊對了才改名；manifest 一樣；我們出的舊檔刪掉，別的檔不碰；git 的工作樹裡拒絕。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { Bar, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { createKbars, sha256File } from '../src/sources/kbars.ts';
import type { PublishFetch } from '../src/sources/kbars-publish.ts';
import { matchesDaily } from '../src/sources/kbars-minute.ts';
import { checkMirrorDir } from '../src/sources/kbars-mirror.ts';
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

async function server(t: TestContext, clock: { now: number }, publishFetch?: PublishFetch) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const secrets: Record<string, string> = publishFetch ? { 'github.kbars-token': '0000-token' } : {}; // leak-ok: 測試用的假金鑰
  const host = { dataDir: dir, storage, core: { instrumentList: () => [inst] }, log: { info() {}, warn() {} }, onStop() {}, vault: () => ({ get: (n: string) => secrets[n] }) } as unknown as CommandHost;
  const minuteBusy = { v: false };
  const kb = createKbars(host, { systemNow: () => clock.now, autoStart: false, exchangeBusy: async () => false, minuteBusy: () => minuteBusy.v, ...(publishFetch ? { publishFetch } : {}) });
  const commands = kb.commands;
  const settle = async (): Promise<Record<string, unknown>> => {
    for (let i = 0; i < 400; i++) {
      const s = await commands['kbars-status']!({}) as { running: boolean };
      if (!s.running) return s as unknown as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  return { dir, storage, commands, settle, minuteBusy };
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

test('同步到使用者的資料夾：先同步再上傳；兩邊檔名、雜湊、manifest 一樣；我們出的舊檔刪掉、別的檔不碰；內容變了的 1 分 K 同一個檔名重傳', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const uploads: string[] = [];
  /** 上傳的那一刻，同步的資料夾裡已經有那個檔（先同步再上傳）。 */
  let mirrorDir = '';
  const notMirroredFirst: string[] = [];
  const assets: Record<string, { id: number; name: string; state: string; size: number }[]> = {};
  const bodies: Record<string, string> = {};
  let nextId = 1;
  const fake: PublishFetch = async (url, init) => {
    const u = new URL(url);
    const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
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
  assert.equal(checkMirrorDir(join(repo, 'data'))?.includes(repo), false, '原因裡沒有路徑');
  assert.deepEqual(await a.commands['kbars-mirror']!({ dir: mirror }), { result: 'ok', sync: 'nothingExported' });

  await a.commands['kbars-export']!({ full: true });
  await a.settle();
  await a.commands['kbars-minute-export']!({ month: '2026-12' });
  const s = await a.settle() as unknown as Status;
  assert.equal(s.job.error, undefined);
  const local = JSON.parse(readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8')) as { full: { name: string; sha256: string }; minute: { files: MinuteEntry[] } };
  assert.equal(readFileSync(join(mirror, 'manifest.json'), 'utf8'), readFileSync(join(a.dir, 'kbars', 'manifest.json'), 'utf8'), 'manifest 一樣');
  for (const f of [local.full, local.minute.files[0]!]) assert.equal(await sha256File(join(mirror, f.name)), f.sha256, f.name);
  assert.equal(existsSync(join(mirror, 'kbars-full-2020-01-01.sqlite')), false, '我們出的舊檔刪掉');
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
  assert.deepEqual(uploads.filter((x) => x.endsWith('.sqlite')), ['kbars-1m-2026-12.sqlite'], '只重傳變了的那個月');
  assert.equal(await sha256File(join(mirror, changed.name)), changed.sha256);
  assert.deepEqual(assets['kbars-1m-2026-12']!.map((x) => x.name), ['kbars-1m-2026-12.sqlite'], '舊的附件換掉');
  // 沒變：不重傳。
  uploads.length = 0;
  await a.commands['kbars-publish']!({});
  await a.settle();
  assert.deepEqual(uploads.filter((x) => x.endsWith('.sqlite')), []);
});
