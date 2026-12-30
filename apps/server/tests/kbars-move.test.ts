// K 棒資料模組換機器（docs/tasks/linux-host.md 3.5、第 5 段）：
// - 主機的備援不匯出、不同步、不上傳；沒連接過主機的照舊。
// - repo 上的清單不是這一台放的就不上傳，一個檔都不碰。
// - kbars-restore：拿回來的和原本那一台一樣，接著出更新檔；停在哪裡都能再跑一次接著做；做完之前不匯出、不上傳；內容不對的不收。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Bar, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import type { CommandHost } from '../src/server.ts';
import { createKbars } from '../src/sources/kbars.ts';
import { fetchFile } from '../src/sources/kbars-restore.ts';
import { markMinuteDirty, minuteDirty } from '../src/sources/minute-dirty.ts';
import { sha256File } from '../src/sources/kbars-mirror.ts';
import { markStandby } from '../src/storage/standby.ts';
import { openTestStorage, tempDir } from './harness.ts';
import { fakeGitHub } from './support/fake-github.ts';

const REPO = 'owner0000/kbar-module';
const instrument = (venue: string, symbol: string) => ({ type: 'instrument', v: 0, ts: 0, instrument: `${venue}:${symbol}`, symbol, venue, name: '甲', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' }) as unknown as Instrument;
const [A, B] = [instrument('TWSE', '000077'), instrument('TPEX', '000088')];
const daily = (inst: Instrument, day: string): Bar => ({
  type: 'bar', v: 0, instrument: inst.instrument, source: 'exchange', interval: '1d', ts: localToMicros(inst.venue, day, 13, 30), start: localToMicros(inst.venue, day),
  tradingDay: day, open: 1002, high: 1010, low: 995, close: 1002, volume: 3000, final: true,
});
const minutes = (day: string) => [[9, 0, 1000, 1010, 995, 1005], [13, 29, 1005, 1008, 1000, 1002]].map(([h, m, open, high, low, close]): Bar => {
  const start = localToMicros('TWSE', day, h!, m!);
  return { type: 'bar', v: 0, instrument: A.instrument, source: 'sinopac', interval: '1m', start, ts: start + 60_000_000, tradingDay: day, open: open!, high: high!, low: low!, close: close!, volume: 1000, final: true };
});

type Status = { running: boolean; standby: boolean; restore: { state: string; files?: number }; job: { what: string; file?: string; error?: string; result: any }; manifest: { full: { name: string }; updates: { name: string }[]; minute?: { files: { month: string }[] } } | null };

async function machine(t: TestContext, clock: { now: number }, hub: ReturnType<typeof fakeGitHub>, list = [A, B], minuteBusy = () => false) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const instruments = [...list];
  const auto: { tick?: () => Promise<void> } = {};
  const host = { dataDir: dir, storage, core: { instrumentList: () => instruments }, log: { info() {}, warn() {} }, onStop() {}, vault: () => ({ get: () => '0000-token' }) } as unknown as CommandHost; // leak-ok: 測試用的假金鑰
  const { commands } = createKbars(host, { systemNow: () => clock.now, exchangeBusy: async () => false, minuteBusy, publishFetch: hub.fetch, setTimer: (fn) => { auto.tick = fn; return 1; }, clearTimer: () => {} });
  const settle = async () => {
    for (let i = 0; i < 1000; i++) {
      const s = await commands['kbars-status']!({}) as Status;
      if (!s.running) return s;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  const run = async (name: string, args = {}) => { await commands[name]!(args); return settle(); };
  const days = async (inst: Instrument) => (await storage.readBars({ instrument: inst.instrument, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.map((b) => b.tradingDay);
  const synced = (at: number) => storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastSuccessAt: at }));
  return { dir, storage, commands, settle, run, days, instruments, synced, tick: async () => { await auto.tick!(); return settle(); }, kbars: () => readdirSync(join(dir, 'kbars')).sort() };
}
/** 原本那一台：一個完整檔、一個更新檔、一個月的 1 分 K，都傳上去了。 */
async function published(t: TestContext) {
  const clock = { now: localToMicros('TWSE', '2026-12-20', 20, 0) };
  const hub = fakeGitHub('0000-token');
  const old = await machine(t, clock, hub);
  await old.storage.importDailyBars([daily(A, '2026-12-01'), daily(B, '2026-12-01')]);
  await old.storage.importMinuteBars(minutes('2026-12-01'));
  await old.storage.setSetting('kbars.repo', REPO);
  await old.run('kbars-export', { full: true });
  await old.storage.importDailyBars([daily(A, '2026-12-02'), daily(B, '2026-12-02')]);
  await old.run('kbars-export');
  await markMinuteDirty(old.storage, ['2026-12']);
  const s = await old.run('kbars-minute-export');
  assert.equal(s.job.result.published.uploaded, 1);
  return { clock, hub, old };
}

test('主機的備援不匯出、不同步、不上傳；改回自己用就照舊', async (t) => {
  const { clock, hub, old } = await published(t);
  const mirror = tempDir(t);
  await old.run('kbars-mirror', { dir: mirror });
  const [before, folder] = [hub.files(), readdirSync(mirror).sort()];
  assert.deepEqual(await old.commands['kbars-standby']!({}), { standby: false });
  await old.commands['kbars-standby']!({ on: true });
  await old.storage.importDailyBars([daily(A, '2026-12-03'), daily(B, '2026-12-03')]);
  await markMinuteDirty(old.storage, ['2026-12']);
  await old.synced(clock.now);
  hub.calls.length = 0;
  const kept = old.kbars();
  assert.equal((await old.tick()).job.what, 'mirror', '自動的那一輪沒有開始');
  clock.now += 9 * 3_600_000_000;
  await old.tick();
  for (const [name, args] of [['kbars-export', {}], ['kbars-export', { full: true }], ['kbars-publish', {}], ['kbars-publish', { repo: 'owner0000/other' }], ['kbars-minute-export', {}], ['kbars-mirror', { dir: mirror }], ['kbars-restore', {}]] as const)
    await assert.rejects(async () => old.commands[name]!(args), /主機的備援/, name);
  assert.deepEqual([hub.calls, hub.files(), old.kbars(), readdirSync(mirror).sort()], [[], before, kept, folder]);
  assert.equal((await old.settle()).standby, true);

  await old.commands['kbars-standby']!({ on: false });
  const s = await old.tick();
  assert.deepEqual([s.job.what, s.job.result.published.uploaded, s.job.result.mirror.copied], ['update', 1, 1]);
});

test('還沒有資料的電腦：沒有東西要記，也不會因此多出一個空的資料庫', async (t) => {
  const dir = tempDir(t);
  assert.equal(await markStandby(dir, Date.now()), false);
  assert.deepEqual(readdirSync(dir), []);
});

test('repo 上的清單是別台放的：不上傳，一個檔都不碰；自己放好、還沒記下來就停掉的認得', async (t) => {
  const { clock, hub, old } = await published(t);
  const other = await machine(t, clock, hub);
  await other.storage.importDailyBars([daily(A, '2026-12-01'), daily(B, '2026-12-01')]);
  await other.storage.setSetting('kbars.repo', REPO);
  const before = hub.files();
  const s = await other.run('kbars-export', { full: true });
  assert.match(s.job.result.published.failed, /別台放的.*kbars-restore/);
  assert.match((await other.run('kbars-publish')).job.result.published.failed, /別台放的/);
  assert.deepEqual(hub.files(), before);

  // 換一個空的 repo 就放得上去。
  const empty = fakeGitHub('0000-token');
  const fresh = await machine(t, clock, empty);
  await fresh.storage.importDailyBars([daily(A, '2026-12-01')]);
  await fresh.storage.setSetting('kbars.repo', REPO);
  assert.equal((await fresh.run('kbars-export', { full: true })).job.result.published.uploaded, 1);

  // 放好 manifest、還沒記下來就停掉，之後又出了新的。
  await old.storage.importDailyBars([daily(A, '2026-12-03')]);
  await old.run('kbars-export');
  await old.storage.setSetting('kbars.publishedManifest', undefined);
  await old.storage.importDailyBars([daily(A, '2026-12-04')]);
  assert.equal((await old.run('kbars-export')).job.result.published.uploaded, 1);
});

test('kbars-restore：拿回來的和原本那一台一樣，之後從那裡接著出，repo 上的舊檔都還在', async (t) => {
  const { clock, hub, old } = await published(t);
  const next = await machine(t, clock, hub);
  await assert.rejects(async () => next.commands['kbars-restore']!({}), /帳號\/名稱/);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.equal(s.job.error, undefined);
  assert.deepEqual(s.job.result, { files: 3, imported: 3, bars: 6, actions: 0, skippedInstruments: 0 });
  assert.deepEqual([s.restore, next.kbars(), s.manifest], [{ state: 'done', at: clock.now, files: 3 }, old.kbars(), (await old.settle()).manifest]);
  for (const name of next.kbars()) assert.equal(await sha256File(join(next.dir, 'kbars', name)), await sha256File(join(old.dir, 'kbars', name)), name);
  assert.deepEqual([await next.days(A), await next.days(B)], [['2026-12-01', '2026-12-02'], ['2026-12-01', '2026-12-02']]);
  assert.equal((await next.storage.readBars({ instrument: A.instrument, interval: '1m', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.length, 2);
  assert.deepEqual(await minuteDirty(next.storage), [], '剛拿回來的月份不用重出');

  // 沒有新的：不重傳。
  hub.calls.length = 0;
  assert.equal((await next.run('kbars-publish')).job.result.published.uploaded, 0);
  assert.ok(hub.calls.every((call) => call.startsWith('GET')), hub.calls.join('\n'));
  // 新的一天：只多一個更新檔。
  const before = Object.keys(hub.files());
  await next.storage.importDailyBars([daily(A, '2026-12-03')]);
  await next.synced(clock.now);
  const after = await next.tick();
  assert.deepEqual([after.job.result.published.uploaded, after.manifest!.updates.length], [1, 2]);
  assert.deepEqual(Object.keys(hub.files()).filter((name) => !before.includes(name)), ['kbars-update-2026-12-03-0002.sqlite']);
  // 原本那一台忘了關：它的比較舊，不會蓋掉。
  await old.storage.importDailyBars([daily(A, '2026-12-04')]);
  assert.match((await old.run('kbars-export')).job.result.published.failed, /別台放的/);
  // 它要接回來也用同一個指令。
  const back = await old.run('kbars-restore');
  assert.deepEqual([back.job.error, back.manifest], [undefined, after.manifest]);
  assert.deepEqual(await old.days(A), ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
});

test('kbars-restore 停在一半：做完之前不匯出、不上傳，再跑一次接著做，抓過的不重抓', async (t) => {
  const { clock, hub } = await published(t);
  const next = await machine(t, clock, hub);
  let broken = 'kbars-update-2026-12-02-0001.sqlite';
  hub.hooks.download = (name, data) => (name === broken ? (async function* cut() { yield data.subarray(0, 100); throw new TypeError('terminated at https://example.invalid/'); })() : undefined);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.equal(s.job.error, `抓 ${broken} 時斷線了`);
  assert.deepEqual([s.restore.state, s.manifest, s.job.file], ['unfinished', null, `2/3 ${broken}`]);
  for (const [name, args] of [['kbars-export', { full: true }], ['kbars-publish', {}], ['kbars-publish', { repo: REPO }], ['kbars-minute-export', {}], ['kbars-mirror', { dir: next.dir }]] as const)
    await assert.rejects(async () => next.commands[name]!(args), /還沒做完/, name);
  await next.tick();

  // 內容被換過的不收。
  hub.hooks.download = (name, data) => (name === broken ? (async function* bad() { yield Buffer.alloc(data.length); })() : undefined);
  assert.match((await next.run('kbars-restore')).job.error!, /對不上/);
  hub.hooks.download = (name, data) => (name === broken ? (async function* long() { yield data; yield data; })() : undefined);
  assert.match((await next.run('kbars-restore')).job.error!, /比清單寫的大/);

  broken = '';
  hub.calls.length = 0;
  const done = await next.run('kbars-restore');
  assert.deepEqual([done.job.error, done.job.result.imported, done.restore.state], [undefined, 2, 'done']);
  assert.ok(!hub.calls.some((call) => call.includes('kbars-full')), '第一個檔不重抓');
  assert.ok(!existsSync(join(next.dir, 'kbars', 'restore')));
  assert.equal(readFileSync(join(next.dir, 'kbars', 'manifest.json'), 'utf8'), Buffer.from(hub.manifest()!, 'base64').toString());
});

test('kbars-restore：股票清單還沒拿到、repo 是空的、清單看不懂都不開始；不等了就換一個 repo', async (t) => {
  const { clock, hub } = await published(t);
  const next = await machine(t, clock, hub, [A]);
  assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, /股票清單還沒拿到/);
  assert.equal((await next.settle()).restore.state, 'never');
  const empty = await machine(t, clock, fakeGitHub('0000-token'));
  assert.match((await empty.run('kbars-restore', { repo: REPO })).job.error!, /還沒有 K 棒的清單/);

  next.instruments.push(B);
  const manifest = hub.releases.find((r) => r.tag === 'manifest')!.assets[0]!;
  const good = manifest.data;
  for (const [text, says] of [['{', /看不懂/], [good.toString().replaceAll('kbars-full-', '../kbars-full-'), /看不懂/], [good.toString().replace('"formatVersion": 1', '"formatVersion": 2'), /比這版伺服器新/],
    [good.toString().replace(/("TWSE": )"[^"]+"/, '$1"9999-12-31"'), /不對的日期/], [good.toString().replace(/("TWSE": )"[^"]+"/, '$1"2026-02-30"'), /不對的日期/], [good.toString().replace('"month": "2026-12"', '"month": "2026-11"'), /不對的日期/]] as const) {
    manifest.data = Buffer.from(text);
    assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, says);
  }
  assert.equal((await next.settle()).restore.state, 'never');
  manifest.data = good;
  hub.hooks.download = (name) => (name.startsWith('kbars-') ? (async function* cut() { throw new Error('x'); })() : undefined);
  await next.run('kbars-restore', { repo: REPO });
  assert.equal((await next.settle()).restore.state, 'unfinished');
  hub.hooks.download = (name) => (name.startsWith('kbars-') ? (async function* full() { throw Object.assign(new Error('x'), { code: 'ENOSPC' }); })() : undefined);
  assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, /空間滿了/);
  // 寫資料庫時滿了：用 SQLite 自己說的話。
  const full = () => { const db = new DatabaseSync(':memory:'); try { db.exec('PRAGMA max_page_count = 2; CREATE TABLE a (b); INSERT INTO a VALUES (zeroblob(100000))'); } finally { db.close(); } };
  delete hub.hooks.download;
  const write = next.storage.importDailyBars;
  next.storage.importDailyBars = async () => { full(); throw new Error('沒有滿'); };
  assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, /空間滿了/);
  next.storage.importDailyBars = write;
  // 是備援的時候不換 repo，也不能把「還沒拿完」弄丟。
  await next.commands['kbars-standby']!({ on: true });
  await assert.rejects(async () => next.commands['kbars-publish']!({ repo: 'owner0000/other' }), /主機的備援/);
  assert.equal((await next.settle()).restore.state, 'unfinished');
  await next.commands['kbars-standby']!({ on: false });
  await next.commands['kbars-publish']!({ repo: 'owner0000/other' });
  assert.equal((await next.settle()).restore.state, 'never');
});

test('kbars-restore：這一台自己出過的換成 repo 上的；只有這裡有的月份、還有沒出過的改動的月份，接上之後重出', async (t) => {
  const { clock, hub, old } = await published(t);
  const busy = { on: false };
  const next = await machine(t, clock, hub, [A, B], () => busy.on);
  await next.storage.importDailyBars([daily(A, '2026-11-30')]);
  await next.storage.importMinuteBars(minutes('2026-11-30'));
  await next.run('kbars-export', { full: true });
  await markMinuteDirty(next.storage, ['2026-11']);
  await next.run('kbars-minute-export');
  assert.deepEqual(next.kbars().filter((name) => name.includes('1m')).length, 1);
  busy.on = true;
  await assert.rejects(async () => next.commands['kbars-restore']!({ repo: REPO }), /正在收集/);
  busy.on = false;
  await markMinuteDirty(next.storage, ['2026-12']);
  // 資料夾裡同名、一樣大，內容卻不對的不能拿來用。
  const name = (await old.settle()).manifest!.full.name;
  writeFileSync(join(next.dir, 'kbars', name), Buffer.alloc(statSync(join(old.dir, 'kbars', name)).size));
  assert.equal((await next.run('kbars-restore', { repo: REPO })).job.error, undefined);
  assert.deepEqual(next.kbars(), old.kbars());
  assert.equal(await sha256File(join(next.dir, 'kbars', name)), await sha256File(join(old.dir, 'kbars', name)));
  assert.deepEqual((await minuteDirty(next.storage)).toSorted(), ['2026-11', '2026-12']);
});

test('kbars-restore 之後重出：檔裡有、商品清單沒有的（下市的）照舊在；這裡比較完整、還沒傳上去的月份重出', async (t) => {
  const { clock, hub, old } = await published(t);
  // 原本那一台：B 也有 1 分 K，傳上去了。
  await old.storage.importMinuteBars(minutes('2026-12-01').map((b) => ({ ...b, instrument: B.instrument })));
  await old.run('kbars-minute-export', { month: '2026-12' });
  const symbols = (dir: string) => { const db = new DatabaseSync(join(dir, 'kbars', 'kbars-1m-2026-12.sqlite'), { readOnly: true }); try { return db.prepare('SELECT instrument, trading_day AS day, count(*) AS n, sum(volume) AS v FROM bar_1m GROUP BY 1, 2 ORDER BY 1, 2').all().map((r) => Object.values(r).join(' ')); } finally { db.close(); } };
  // 上櫃的清單裡還有別檔，B 下市了。
  const next = await machine(t, clock, hub, [A, instrument('TPEX', '000066')]);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual([s.job.error, s.job.result.skippedInstruments], [undefined, 1]);
  await next.storage.importMinuteBars(minutes('2026-12-02'));
  const again = await next.run('kbars-minute-export', { month: '2026-12' });
  assert.equal(again.job.result.published.uploaded, 1);
  assert.deepEqual(symbols(next.dir), ['TPEX:000088 2026-12-01 2 2000', 'TWSE:000077 2026-12-01 2 2000', 'TWSE:000077 2026-12-02 2 2000']);
  // 內容沒變就不換檔。
  assert.equal((await next.run('kbars-minute-export', { month: '2026-12' })).job.result.minute.unchanged, 1);

  // 原本那一台多一天、還沒傳上去就換成 repo 上的：那個月會再出。
  await old.storage.importDailyBars([daily(A, '2026-12-03')]);
  await old.storage.importMinuteBars(minutes('2026-12-03'));
  await old.run('kbars-minute-export', { month: '2026-12' });
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  assert.deepEqual(await minuteDirty(old.storage), ['2026-12']);
  await old.run('kbars-minute-export');
  assert.deepEqual(symbols(old.dir), ['TPEX:000088 2026-12-01 2 2000', ...['01', '02', '03'].map((day) => `TWSE:000077 2026-12-${day} 2 2000`)]);
  // 原本那一台資料庫裡也有它：下市之後重出，內容不變，不會重複。
  old.instruments.pop();
  const kept = symbols(old.dir);
  const same = await old.run('kbars-minute-export', { month: '2026-12' });
  assert.deepEqual([same.job.result.minute.unchanged, same.job.result.minute.failed, symbols(old.dir)], [1, undefined, kept]);

  // 舊檔不見了、是垃圾、只有 K 的表壞了：放在 repo 的先不重出，說怎麼拿回來；別的月份照出。拿回來就好了。
  const file = join(next.dir, 'kbars', 'kbars-1m-2026-12.sqlite');
  await next.storage.importDailyBars([daily(A, '2026-11-30')]);
  await next.storage.importMinuteBars(minutes('2026-11-30'));
  // 上面原本那一台又傳過：先接上它的。
  assert.equal((await next.run('kbars-restore')).job.error, undefined);
  const want = symbols(next.dir);
  for (const spoil of [() => { unlinkSync(file); }, () => { writeFileSync(file, 'x'.repeat(5000)); }, () => { const db = new DatabaseSync(file); db.exec('DROP TABLE bar_1m'); db.close(); }]) {
    spoil();
    await markMinuteDirty(next.storage, ['2026-11']);
    const before = hub.files()['kbars-1m-2026-12.sqlite'];
    const bad = await next.run('kbars-minute-export', { month: '2026-12' });
    assert.match(bad.job.result.minute.failed, /2026-12 的 1 分 K 檔不見了或壞了.*kbars-restore/);
    assert.deepEqual(bad.manifest!.minute!.files.map((f) => f.month), ['2026-11', '2026-12']);
    assert.deepEqual([hub.files()['kbars-1m-2026-12.sqlite'], await minuteDirty(next.storage)], [before, ['2026-12']]);
    assert.equal((await next.run('kbars-restore')).job.error, undefined);
    assert.deepEqual(symbols(next.dir), want);
  }
  // 沒有放在 repo 的：照舊用資料庫重出。
  await next.storage.setSetting('kbars.repo', undefined);
  writeFileSync(file, 'x');
  assert.equal((await next.run('kbars-minute-export', { month: '2026-12' })).job.result.minute.failed, undefined);
});

test('repo 上的清單：傳到一半的不算，換名換到一半的認得', async (t) => {
  const { clock, hub, old } = await published(t);
  const release = hub.releases.find((r) => r.tag === 'manifest')!;
  release.assets[0]!.name = 'manifest.json.new';
  release.assets.unshift({ id: 9000, name: 'manifest.json', state: 'starter', size: 0, data: Buffer.from('{') });
  const next = await machine(t, clock, hub);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual([s.job.error, s.manifest], [undefined, (await old.settle()).manifest]);
});

test('下載時伺服器要關了：停下來；一開始就沒有回應也會停', async (t) => {
  const folder = tempDir(t);
  const file = { name: 'kbars-x.sqlite', sha256: '0'.repeat(64), bytes: 9 };
  await assert.rejects(fetchFile({ file, folder, already: folder, open: async () => (async function* one() { yield Buffer.from('a'); })(), stopping: () => true }), /要關了/);
  const silent = (_name: string, signal: AbortSignal) => new Promise<never>((_, reject) => { signal.addEventListener('abort', () => { reject(new Error('aborted')); }); });
  await assert.rejects(fetchFile({ file, folder, already: folder, open: silent, stopping: () => false, stallMs: 30 }), /斷線/);
});

test('下載到一半沒有東西來了：停掉、說斷線，不會一直等', async (t) => {
  const folder = tempDir(t);
  const source = async (_name: string, signal: AbortSignal) => (async function* stuck() {
    yield Buffer.from('a');
    await new Promise((_, reject) => { signal.addEventListener('abort', () => { reject(new Error('aborted')); }); });
  })();
  await assert.rejects(fetchFile({ file: { name: 'kbars-x.sqlite', sha256: '0'.repeat(64), bytes: 9 }, folder, already: folder, open: source, stopping: () => false, stallMs: 30 }), /斷線/);
  assert.deepEqual(readdirSync(folder), ['kbars-x.sqlite.part']);
});
