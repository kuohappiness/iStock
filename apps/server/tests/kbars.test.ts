// P7（docs/tasks/twse-tpex-adapter.md 3.9、3.10）：K 棒資料模組。
// - selectForPack：日 K 只收官方的；別的來源的事件要前一根官方日 K 的收盤等於前收、參考價低於前收。
// - 匯出的檔沒有來源欄、manifest 記雜湊；更新檔只有上次之後的日 K；另一個伺服器匯入後是 kbars、和交易所一樣優先。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Bar, CorporateAction, Instrument } from '@istock/sdk';
import { localToMicros } from '@istock/sdk';
import { kbarsCommands, selectForPack, sha256File } from '../src/sources/kbars.ts';
import type { PublishFetch } from '../src/sources/kbars-publish.ts';
import { markMinuteDirty } from '../src/sources/minute-dirty.ts';
import type { CommandHost } from '../src/server.ts';
import { openTestStorage, tempDir } from './harness.ts';

const ID = 'TWSE:000077';
const inst = { type: 'instrument', v: 0, ts: 0, instrument: ID, symbol: '000077', venue: 'TWSE', name: '甲', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'TW' } as Instrument;
const bar = (day: string, close: number, source: string): Bar => ({
  type: 'bar', v: 0, instrument: ID, source, interval: '1d', ts: localToMicros('TWSE', day, 13, 30), start: localToMicros('TWSE', day),
  tradingDay: day, open: close, high: close, low: close, close, volume: 1000, final: true,
});
const action = (day: string, prevClose: number, referencePrice: number, source: string, kind?: CorporateAction['kind']): CorporateAction => ({
  type: 'corporateAction', v: 0, instrument: ID, source, ts: 1, tradingDay: day, prevClose, referencePrice, ...(kind ? { kind } : {}),
});

test('selectForPack：日 K 只收官方的；別的來源的事件要對得上前一根官方日 K、參考價低於前收', () => {
  const bars = [bar('2020-01-02', 10_000, 'exchange'), bar('2020-01-03', 9_000, 'finlab'), bar('2020-01-06', 9_500, 'exchange')];
  const actions = [
    action('2019-12-31', 10_000, 9_000, 'finlab', 'dividend'), // 官方日 K 開始之前
    action('2020-01-06', 10_000, 9_500, 'finlab', 'dividend'), // 前一根官方是 01-02 的 10_000，對得上
    action('2020-01-07', 9_000, 9_500, 'finlab'), // 參考價比前收高
    action('2020-01-08', 9_400, 9_000, 'finlab'), // 前一根官方是 9_500，對不上
    action('2020-01-09', 9_500, 9_000, 'exchange', 'dividend'),
    action('2020-01-10', 9_500, 9_000, 'core'),
  ];
  const r = selectForPack(bars, actions);
  assert.deepEqual(r.bars.map((b) => b.tradingDay), ['2020-01-02', '2020-01-06']);
  assert.deepEqual(r.actions.map((a) => a.tradingDay), ['2020-01-06', '2020-01-09']);
});

async function server(t: TestContext, clock: { now: number }, list: Instrument[] = [inst], busy = { v: false }, publishFetch?: PublishFetch, secrets: Record<string, string> = {}) {
  const dir = tempDir(t);
  const storage = await openTestStorage({ dir });
  const host = { dataDir: dir, storage, core: { instrumentList: () => list }, log: { info() {}, warn() {} }, onStop() {}, vault: () => ({ get: (n: string) => secrets[n] }) } as unknown as CommandHost;
  let tick: (() => Promise<void>) | undefined;
  const commands = kbarsCommands(host, { systemNow: () => clock.now, setTimer: (fn) => { tick = fn; return 1; }, clearTimer: () => {}, exchangeBusy: async () => busy.v, ...(publishFetch ? { publishFetch } : {}) });
  const settle = async (): Promise<unknown> => {
    for (let i = 0; i < 400; i++) {
      const s = await commands['kbars-status']!({}) as { running: boolean };
      if (!s.running) return s;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('沒跑完');
  };
  return { dir, storage, commands, settle, tick: () => tick?.() };
}

test('匯出：檔裡沒有來源欄、manifest 的雜湊對；更新檔只有上次之後的；匯入到另一個伺服器是 kbars、FinLab 蓋不掉', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 20, 0) };
  const a = await server(t, clock);
  await a.storage.importDailyBars([bar('2026-12-01', 10_000, 'exchange'), bar('2026-12-02', 9_000, 'finlab'), bar('2026-12-03', 9_500, 'exchange')]);
  await a.storage.importCorporateActions([action('2026-12-03', 10_000, 9_500, 'exchange', 'dividend')]);
  assert.deepEqual(await a.commands['kbars-export']!({}), { result: 'started' });
  const failed = await a.settle() as { job: { error?: string } };
  assert.match(String(failed.job.error ?? ''), /還沒有完整檔/);
  await a.commands['kbars-export']!({ full: true });
  const s = await a.settle() as { manifest: { full: { name: string; sha256: string; bars: number; actions: number; through: string } } };
  const full = s.manifest.full;
  assert.deepEqual([full.bars, full.actions, full.through], [2, 1, '2026-12-03']);
  const file = join(a.dir, 'kbars', full.name);
  assert.equal(await sha256File(file), full.sha256);
  const db = new DatabaseSync(file, { readOnly: true });
  const columns = (db.prepare("SELECT group_concat(name) AS c FROM pragma_table_info('bar_1d')").get() as { c: string }).c;
  db.close();
  assert.doesNotMatch(columns, /source/, '沒有來源欄');

  // 交易所補完一次 → 自動出更新檔，只有 12-04 那根。
  await a.storage.importDailyBars([bar('2026-12-04', 9_600, 'exchange')]);
  await a.storage.setSetting('exchange.status', JSON.stringify({ lastResult: 'ok', lastSuccessAt: clock.now }));
  // 等檢查看完（要先讀磁碟上的設定）再看有沒有在跑。
  await a.tick();
  const u = await a.settle() as { manifest: { updates: { name: string; after: string; through: string; bars: number }[] } };
  assert.deepEqual(u.manifest.updates.map((x) => [x.after, x.through, x.bars]), [['2026-12-03', '2026-12-04', 1]]);
  await a.tick();
  assert.equal(((await a.settle()) as { manifest: { updates: unknown[] } }).manifest.updates.length, 1, '同一次補完不再出');

  const b = await server(t, clock);
  await b.commands['kbars-import']!({ path: file, sha256: full.sha256 });
  assert.equal(((await b.settle()) as { job: { error?: string } }).job.error, undefined);
  await b.commands['kbars-import']!({ path: join(a.dir, 'kbars', u.manifest.updates[0]!.name) });
  await b.settle();
  await b.storage.importDailyBars([bar('2026-12-03', 1, 'finlab')]);
  const got = await b.storage.readBars({ instrument: ID, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(got.bars.map((x) => [x.tradingDay, x.close, x.source]), [['2026-12-01', 10_000, 'kbars'], ['2026-12-03', 9_500, 'kbars'], ['2026-12-04', 9_600, 'kbars']]);
  assert.deepEqual((await b.storage.loadCorporateActions(ID)).map((x) => [x.tradingDay, x.source, x.kind]), [['2026-12-03', 'kbars', 'dividend']]);

  await b.commands['kbars-import']!({ path: file, sha256: '0'.repeat(64) });
  assert.match(String(((await b.settle()) as { job: { error?: string } }).job.error), /雜湊不對/);
});

test('兩個市場各自接：上櫃晚公布的那天，下一個更新檔照樣有；交易所的資料正在補時不匯出', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 20, 0) };
  const OTC = 'TPEX:000088';
  const otc = { ...inst, instrument: OTC, symbol: '000088', venue: 'TPEX' } as Instrument;
  const busy = { v: false };
  const a = await server(t, clock, [inst, otc], busy);
  const otcBar = (day: string, close: number): Bar => ({ ...bar(day, close, 'exchange'), instrument: OTC, ts: localToMicros('TPEX', day, 13, 30), start: localToMicros('TPEX', day) });
  await a.storage.importDailyBars([bar('2026-12-03', 10_000, 'exchange'), otcBar('2026-12-02', 5_000)]);
  await a.commands['kbars-export']!({ full: true });
  const f = await a.settle() as { manifest: { full: { throughByVenue: Record<string, string> } } };
  assert.deepEqual(f.manifest.full.throughByVenue, { TWSE: '2026-12-03', TPEX: '2026-12-02' });
  await a.storage.importDailyBars([otcBar('2026-12-03', 5_100)]);
  busy.v = true;
  await a.commands['kbars-export']!({});
  assert.match(String(((await a.settle()) as { job: { error?: string } }).job.error), /正在補/);
  busy.v = false;
  await a.commands['kbars-export']!({});
  const u = await a.settle() as { manifest: { updates: { bars: number; throughByVenue: Record<string, string> }[] } };
  assert.deepEqual(u.manifest.updates.map((x) => [x.bars, x.throughByVenue.TPEX]), [[1, '2026-12-03']]);
});

test('上傳：空的 repo 先放 README；每個檔一個 release、上傳過的不再傳；manifest 換掉舊的；金鑰只放在 Authorization', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 20, 0) };
  const calls: string[] = [];
  let empty = true;
  const assets: Record<string, { id: number; name: string; state: string; size: number }[]> = {};
  const bodies: Record<string, string> = {};
  let nextId = 1;
  let manifestText = '';
  const fakeGitHub: PublishFetch = async (url, init) => {
    const u = new URL(url);
    calls.push(`${init.method} ${u.pathname}${u.search}`);
    assert.equal(init.headers.Authorization, 'Bearer 0000-token');
    assert.doesNotMatch(url, /0000-token/);
    const reply = (status: number, body: unknown = {}) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
    if (init.method === 'GET' && u.pathname.includes('/releases/assets/')) return { ...reply(200), text: async () => manifestText };
    if (u.pathname.endsWith('/commits')) return reply(empty ? 409 : 200, []);
    if (u.pathname.endsWith('/contents/README.md')) { empty = false; return reply(201); }
    const tag = /\/releases\/tags\/(.+)$/.exec(u.pathname)?.[1];
    if (tag) return assets[tag] ? reply(200, { id: Number(Object.keys(assets).indexOf(tag) + 1), body: bodies[tag], assets: assets[tag] }) : reply(404);
    if (init.method === 'POST' && u.pathname.endsWith('/releases')) {
      const req = JSON.parse(String(init.body)) as { tag_name: string; body: string };
      const name = req.tag_name;
      assets[name] = [];
      bodies[name] = req.body;
      return reply(201, { id: Object.keys(assets).indexOf(name) + 1, body: req.body, assets: [] });
    }
    if (u.hostname === 'uploads.github.com') {
      const id = Number(/releases\/(\d+)\/assets/.exec(u.pathname)?.[1]);
      const tagOf = Object.keys(assets)[id - 1]!;
      if (Buffer.isBuffer(init.body)) manifestText = init.body.toString();
      assets[tagOf]!.push({ id: nextId++, name: u.searchParams.get('name')!, state: 'uploaded', size: Number(init.headers['Content-Length']) });
      return reply(201);
    }
    if (init.method === 'PATCH' && u.pathname.includes('/releases/assets/')) {
      const id = Number(u.pathname.split('/').at(-1));
      for (const k of Object.keys(assets)) for (const x of assets[k]!) if (x.id === id) x.name = (JSON.parse(String(init.body)) as { name: string }).name;
      return reply(200);
    }
    if (init.method === 'DELETE') {
      const id = Number(u.pathname.split('/').at(-1));
      for (const k of Object.keys(assets)) assets[k] = assets[k]!.filter((a) => a.id !== id);
      return reply(204);
    }
    return reply(500);
  };
  const a = await server(t, clock, [inst], { v: false }, fakeGitHub, { 'github.kbars-token': '0000-token' }); // leak-ok: 測試用的假金鑰
  await a.storage.importDailyBars([bar('2026-12-03', 10_000, 'exchange')]);
  await assert.rejects(async () => a.commands['kbars-publish']!({ repo: 'not a repo' }), /帳號\/名稱/);
  await a.storage.setSetting('kbars.repo', 'owner0000/kbar-module');
  await a.commands['kbars-export']!({ full: true });
  const s1 = await a.settle() as { job: { result: { published: { uploaded: number } } } };
  assert.equal(s1.job.result.published.uploaded, 1);
  assert.ok(calls.includes('PUT /repos/owner0000/kbar-module/contents/README.md'), '空的 repo 先放 README'); // leak-ok: 測試用的假 repo 路徑
  assert.deepEqual(Object.keys(assets), ['kbars-full-2026-12-03', 'manifest']);
  calls.length = 0;
  await a.commands['kbars-publish']!({});
  const s2 = await a.settle() as { job: { result: { published: { uploaded: number } } }; publish: { files: number } };
  assert.deepEqual([s2.job.result.published.uploaded, s2.publish.files], [0, 1], '上傳過的不再傳');
  assert.ok(!calls.some((c) => c.startsWith('DELETE')), 'manifest 沒變：不重傳');
  assert.deepEqual(assets.manifest!.map((x) => x.name), ['manifest.json']);
  // 傳到一半斷掉的附件：刪掉重傳。
  assets['kbars-full-2026-12-03']![0]!.state = 'starter';
  await a.storage.setSetting('kbars.published', undefined);
  await a.commands['kbars-publish']!({});
  calls.length = 0;
  const s3 = await a.settle() as { job: { result: { published: { uploaded: number } } } };
  assert.equal(s3.job.result.published.uploaded, 1);
  assert.deepEqual(assets['kbars-full-2026-12-03']!.map((x) => x.state), ['uploaded']);
  assert.deepEqual(assets.manifest!.map((x) => x.name), ['manifest.json'], '有檔重傳：manifest 換掉舊的');
});

test('只補洞：kbars 不蓋已經有的交易所或 kbars（舊的資料包蓋不掉新的），交易所蓋得掉 kbars；事件也一樣', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const read = async () => (await storage.readBars({ instrument: ID, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.map((b) => [b.tradingDay, b.close, b.source]);
  await storage.importDailyBars([bar('2026-12-01', 10_000, 'exchange'), bar('2026-12-02', 9_000, 'finlab')]);
  assert.deepEqual(await storage.importDailyBars([bar('2026-12-01', 1, 'kbars'), bar('2026-12-02', 9_100, 'kbars'), bar('2026-12-03', 9_200, 'kbars')]), { written: 2, replaced: 1, kept: 1 });
  assert.deepEqual(await storage.importDailyBars([bar('2026-12-03', 2, 'kbars')]), { written: 0, replaced: 0, kept: 0 }, '一樣高的 kbars 不蓋');
  assert.deepEqual(await read(), [['2026-12-01', 10_000, 'exchange'], ['2026-12-02', 9_100, 'kbars'], ['2026-12-03', 9_200, 'kbars']]);
  assert.deepEqual(await storage.importDailyBars([bar('2026-12-03', 9_250, 'exchange')]), { written: 1, replaced: 1, kept: 0 }, '交易所的更正蓋得掉');
  assert.deepEqual(await read(), [['2026-12-01', 10_000, 'exchange'], ['2026-12-02', 9_100, 'kbars'], ['2026-12-03', 9_250, 'exchange']]);

  await storage.importCorporateActions([action('2026-12-01', 10_000, 9_500, 'exchange', 'dividend'), action('2026-12-02', 10_000, 9_400, 'finlab', 'dividend')]);
  await storage.importCorporateActions([action('2026-12-01', 10_000, 1, 'kbars', 'dividend'), action('2026-12-02', 10_000, 9_450, 'kbars', 'dividend'), action('2026-12-03', 9_100, 9_000, 'kbars')]);
  await storage.importCorporateActions([action('2026-12-03', 9_100, 2, 'kbars')]);
  assert.deepEqual((await storage.loadCorporateActions(ID)).map((a) => [a.tradingDay, a.referencePrice, a.source]),
    [['2026-12-01', 9_500, 'exchange'], ['2026-12-02', 9_450, 'kbars'], ['2026-12-03', 9_000, 'kbars']]);
  assert.deepEqual(await storage.importCorporateActions([action('2026-12-03', 9_100, 8_900, 'exchange', 'dividend')]), { saved: 1, mismatched: 0 }, '交易所的事件蓋得掉 kbars');
  assert.deepEqual((await storage.loadCorporateActions(ID)).at(-1)!.source, 'exchange');
});

/** 自己做一個資料包（照匯出的格式），測匯入時檔的檢查。 */
function pack(t: TestContext, edit: (db: DatabaseSync) => void): string {
  const file = join(tempDir(t), 'pack.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE instrument (instrument TEXT PRIMARY KEY, venue TEXT NOT NULL, symbol TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, price_decimals INTEGER NOT NULL);
    CREATE TABLE bar_1d (instrument TEXT NOT NULL, trading_day TEXT NOT NULL, open INTEGER NOT NULL, high INTEGER NOT NULL, low INTEGER NOT NULL, close INTEGER NOT NULL, volume INTEGER NOT NULL, turnover INTEGER, PRIMARY KEY (instrument, trading_day)) WITHOUT ROWID;
    CREATE TABLE corporate_action (instrument TEXT NOT NULL, trading_day TEXT NOT NULL, prev_close INTEGER NOT NULL, reference_price INTEGER NOT NULL, kind TEXT, PRIMARY KEY (instrument, trading_day)) WITHOUT ROWID;
    INSERT INTO meta VALUES ('format', 'istock-kbars'), ('formatVersion', '1'), ('through', '2026-12-02');
    INSERT INTO instrument VALUES ('${ID}', 'TWSE', '000077', '甲', 'stock', 2), ('TWSE:000099', 'TWSE', '000099', '乙', 'stock', 2);
    INSERT INTO bar_1d VALUES ('${ID}', '2026-12-01', 10000, 10000, 10000, 10000, 1000, NULL), ('${ID}', '2026-12-02', 9000, 9000, 9000, 9000, 1000, NULL),
      ('TWSE:000099', '2026-12-01', 500, 500, 500, 500, 1000, NULL);
    INSERT INTO corporate_action VALUES ('${ID}', '2026-12-02', 10000, 9000, 'dividend'), ('TWSE:000099', '2026-12-01', 600, 500, NULL);`);
  edit(db);
  db.close();
  return file;
}

test('日 K 的先後：交易所、kbars ＞ Tiingo ＞ 其他來源 ＞ 伺服器自己的；一樣高的後來的蓋掉先來的，kbars 只補洞', async (t) => {
  const storage = await openTestStorage({ dir: tempDir(t) });
  const ranks: Record<string, number> = { core: 1, sinopac: 2, finlab: 2, tiingo: 3, exchange: 4, kbars: 4 };
  let n = 0;
  for (const [first, a] of Object.entries(ranks)) for (const [second, b] of Object.entries(ranks)) {
    const day = `2020-${String(1 + Math.floor(n / 28)).padStart(2, '0')}-${String(1 + (n++ % 28)).padStart(2, '0')}`;
    await storage.importDailyBars([bar(day, 100, first)]);
    const { written } = await storage.importDailyBars([bar(day, 200, second)]);
    const wins = b > a || (b === a && second !== 'kbars');
    const { bars } = await storage.readBars({ instrument: ID, interval: '1d', from: localToMicros('TWSE', day), to: localToMicros('TWSE', day) + 1 });
    assert.deepEqual([written, bars[0]!.source, bars[0]!.close], wins ? [1, second, 200] : [0, first, 100], `${first} 之後寫 ${second}`);
  }
});

test('匯入的檢查：清單外的商品略過並回報筆數；日期、價格或小數位數不對的整個檔不收、什麼都沒寫', async (t) => {
  const clock = { now: localToMicros('TWSE', '2026-12-04', 20, 0) };
  const s = await server(t, clock);
  await s.commands['kbars-import']!({ path: pack(t, () => {}) });
  const ok = await s.settle() as { job: { result: { bars: number; actions: number; skippedInstruments: number; skippedBars: number; skippedActions: number } } };
  assert.deepEqual([ok.job.result.bars, ok.job.result.actions, ok.job.result.skippedInstruments, ok.job.result.skippedBars, ok.job.result.skippedActions], [2, 1, 1, 1, 1]);
  await s.commands['kbars-import']!({ path: pack(t, () => {}) });
  const again = await s.settle() as { job: { result: { bars: number; actions: number } } };
  assert.deepEqual([again.job.result.bars, again.job.result.actions], [0, 0], '同一個檔再匯入一次：真的寫進去的是 0');

  const bad: [string, (db: DatabaseSync) => void, RegExp][] = [
    ['日期的寫法', (db) => db.exec(`UPDATE bar_1d SET trading_day = '2026/12/03' WHERE trading_day = '2026-12-02'`), /格式不對/],
    ['價格不是整數', (db) => db.exec(`UPDATE bar_1d SET close = 90.5 WHERE trading_day = '2026-12-02'`), /格式不對/],
    ['事件的日期', (db) => db.exec(`INSERT INTO corporate_action VALUES ('${ID}', '20261202', 10000, 9000, NULL)`), /格式不對/],
    ['不存在的日子', (db) => db.exec(`UPDATE bar_1d SET trading_day = '2026-02-31' WHERE trading_day = '2026-12-02'`), /格式不對/],
    ['最高比收盤低', (db) => db.exec(`UPDATE bar_1d SET high = 8000 WHERE trading_day = '2026-12-02' AND instrument = '${ID}'`), /格式不對/],
    ['量是負的', (db) => db.exec(`UPDATE bar_1d SET volume = -1 WHERE trading_day = '2026-12-02' AND instrument = '${ID}'`), /格式不對/],
    ['前收是 0', (db) => db.exec(`UPDATE corporate_action SET prev_close = 0 WHERE instrument = '${ID}'`), /格式不對/],
    ['清單外的商品也要對', (db) => db.exec(`UPDATE bar_1d SET low = 900 WHERE instrument = 'TWSE:000099'`), /格式不對/],
    ['事件的商品不在檔的清單', (db) => db.exec(`INSERT INTO corporate_action VALUES ('TWSE:000066', '2026-12-01', 1, 1, NULL)`), /格式不對/],
    ['日 K 的商品不在檔的清單', (db) => db.exec(`INSERT INTO bar_1d VALUES ('TWSE:000066', '2026-12-01', 1, 1, 1, 1, 1, NULL)`), /格式不對/],
    ['小數位數不一樣', (db) => db.exec(`UPDATE instrument SET price_decimals = 3 WHERE instrument = '${ID}'`), /小數位數/],
    ['市場不一樣', (db) => db.exec(`UPDATE instrument SET venue = 'TPEX' WHERE instrument = '${ID}'`), /市場/],
  ];
  for (const [name, edit, error] of bad) {
    const c = await server(t, clock);
    await c.commands['kbars-import']!({ path: pack(t, edit) });
    assert.match(String(((await c.settle()) as { job: { error?: string } }).job.error), error, name);
    assert.equal((await c.storage.readBars({ instrument: ID, interval: '1d', from: 0, to: Number.MAX_SAFE_INTEGER })).bars.length, 0, `${name}：什麼都沒寫`);
  }
});

test('匯出擋住美股：資料庫裡有美股的日 K、1 分 K 與價格調整，日 K 與 1 分 K 的檔裡都沒有（Tiingo 的資料只准自己用）', async (t) => {
  const US = 'US:AAA';
  const us = { ...inst, instrument: US, symbol: 'AAA', venue: 'US', priceDecimals: 4 } as Instrument;
  const s = await server(t, { now: localToMicros('TWSE', '2026-12-08', 20, 0) }, [inst, us]);
  const minuteOf = (b: Bar, venue: 'TWSE' | 'US'): Bar => { const start = localToMicros(venue, b.tradingDay, 10); return { ...b, source: 'sinopac', interval: '1m', start, ts: start + 60_000_000 }; };
  const days = ['2026-12-01', '2026-12-02'];
  // 來源寫成官方的也一樣擋：看的是市場，不是來源
  for (const source of ['tiingo', 'sinopac', 'exchange']) await s.storage.importDailyBars(days.map((d) => ({ ...bar(d, 100, source), instrument: US, start: localToMicros('US', d) })));
  await s.storage.importMinuteBars(days.map((d) => minuteOf({ ...bar(d, 100, 'x'), instrument: US }, 'US')));
  await s.storage.importCorporateActions([{ ...action('2026-12-02', 100, 90, 'exchange', 'dividend'), instrument: US }]);
  await s.storage.importDailyBars(days.map((d) => bar(d, 1000, 'exchange')));
  await s.storage.importMinuteBars(days.map((d) => minuteOf(bar(d, 1000, 'x'), 'TWSE')));
  await markMinuteDirty(s.storage, ['2026-12']);
  await s.commands['kbars-export']!({ full: true });
  await s.settle();
  await s.commands['kbars-minute-export']!({});
  await s.settle();
  const files = readdirSync(join(s.dir, 'kbars')).filter((f) => f.endsWith('.sqlite')).sort();
  assert.equal(files.length, 2, files.join('、'));
  for (const f of files) {
    const db = new DatabaseSync(join(s.dir, 'kbars', f), { readOnly: true });
    try {
      assert.deepEqual((db.prepare('SELECT instrument FROM instrument').all() as { instrument: string }[]).map((r) => r.instrument), [ID], f);
      assert.deepEqual((db.prepare(`SELECT DISTINCT instrument FROM ${f.includes('1m') ? 'bar_1m' : 'bar_1d'}`).all() as { instrument: string }[]).map((r) => r.instrument), [ID], f);
    } finally { db.close(); }
  }
});
