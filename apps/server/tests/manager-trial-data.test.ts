// 主機從模擬行情試跑換成真的行情（docs/tasks/linux-host.md 第 5 段，manager/trial-data.ts）：確定全是試跑的才自己清，有一項不是就不清、不開；清到一半斷電接著清。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import type { Bar, Instrument } from '@istock/sdk';
import { createDiary } from '../src/platform/linux/manager/diary.ts';
import { layoutArgs } from '../src/platform/linux/manager/layout.ts';
import { settleSource, TRIAL_SUMMARY } from '../src/platform/linux/manager/trial-data.ts';
import type { SettleOptions, Source } from '../src/platform/linux/manager/trial-data.ts';
import { openUserdata, userdataStore } from '../src/storage/userdata-db.ts';
import { openTestStorage, tempDir } from './harness.ts';
import { linux, wired } from './manager-harness.ts';
import { startServer, waitUntil } from './server-harness.ts';

const DAY = '2026-12-01';
const bar = (instrument: string) => ({ type: 'bar', v: 0, instrument, source: 'sinopac', interval: '1m', tradingDay: DAY, start: 60_000_000, ts: 120_000_000, open: 1, high: 1, low: 1, close: 1, volume: 1, final: true }) as unknown as Bar;
const instrument = (id: string) => ({ type: 'instrument', v: 0, ts: 0, instrument: id, venue: id.split(':')[0], symbol: id.split(':')[1], name: '甲', kind: 'stock', currency: 'TWD', priceDecimals: 2, lotSize: 1000 }) as unknown as Instrument;

/** 一台主機：行情檔裡有這些商品，自選股也是。 */
async function host(t: TestContext, ids: string[] = ['SIM:A001', 'SIM:A002'], mine = ids) {
  const [app, data] = [tempDir(t), tempDir(t)];
  if (ids.length) {
    const storage = await openTestStorage({ dir: data });
    await storage.importMinuteBars(ids.map(bar));
    await storage.saveInstruments(DAY, { instruments: ids.map(instrument), days: [] });
    await storage.close();
  }
  const { db } = await openUserdata(join(data, 'userdata.sqlite'), { now: () => 1000 });
  userdataStore(db).apply({ opId: 'a', deviceId: 'd', command: { op: 'createGroup', groupId: 'g', name: '試跑的' } }, 1000);
  for (const [i, id] of mine.entries()) userdataStore(db).apply({ opId: `b${i}`, deviceId: 'd', command: { op: 'add', groupId: 'g', instrument: id } }, 1000);
  db.close();
  for (const folder of ['backups', 'update-backups/old', 'update-backups/now', 'logs']) { fs.mkdirSync(join(data, folder), { recursive: true }); fs.writeFileSync(join(data, folder, 'x'), 'x'); }
  fs.writeFileSync(join(data, 'vault.json'), '{}');
  fs.writeFileSync(join(app, 'panels.json'), '[]');
  const diaryFile = join(app, 'diary.ndjson');
  const log: string[] = [];
  const settle = (source: Source, more: Partial<SettleOptions> = {}) => settleSource({ app, data, source, backup: undefined, diary: createDiary(diaryFile), log: (text) => { log.push(text); }, ...more });
  const marker = () => { try { return JSON.parse(fs.readFileSync(join(app, 'data-source.json'), 'utf8')) as unknown; } catch { return undefined; } };
  return { app, data, log, settle, marker, files: () => fs.readdirSync(data).sort(), main: () => fs.readdirSync(data).filter((name) => !/-(wal|shm)$/.test(name)).sort() };
}
const CLEARED = ['logs', 'update-backups', 'vault.json'];

test('模擬換成真的：全是試跑的就自己清掉，試跑的摘要另外留著；保管處、面板的配對、log 不動；之後照常開', linux, async (t) => {
  // 舊版沒有記過的，與記過的。
  for (const remembered of [false, true]) {
    const h = await host(t);
    if (remembered) { assert.equal(h.settle('sim'), undefined); assert.deepEqual(h.marker(), { source: 'sim' }); }
    const before = h.files();
    assert.equal(h.settle('sinopac', { backup: 'now' }), undefined);
    assert.deepEqual([h.marker(), h.files(), fs.readdirSync(join(h.data, 'update-backups'))], [{ source: 'sinopac' }, CLEARED, ['now']], '換回上一版要用的備份留著');
    assert.ok(before.includes('market.sqlite') && before.includes('userdata.sqlite') && before.includes('backups'));
    assert.match(fs.readFileSync(join(h.app, TRIAL_SUMMARY), 'utf8'), /容器開過 \d+ 次\n$/);
    assert.ok(fs.existsSync(join(h.app, 'panels.json')));
    assert.match(h.log.join('\n'), /清好了/);

    // 之後是真的資料了：再開幾次都不動。
    const storage = await openTestStorage({ dir: h.data });
    await storage.importMinuteBars([bar('TWSE:000077')]);
    await storage.close();
    const kept = h.files();
    h.log.length = 0;
    assert.equal(h.settle('sinopac'), undefined);
    assert.deepEqual([h.files(), h.log], [kept, []]);
  }
});

test('存著的清單是空的，只有 K 棒看得出是試跑的，一樣清', linux, async (t) => {
  const h = await host(t);
  sql(h.data, 'market.sqlite', 'DELETE FROM instrument_cache');
  assert.equal(h.settle('sinopac'), undefined);
  assert.deepEqual(h.files(), CLEARED);
});

test('換來源之後新版沒開好、換回上一版：還原的是試跑的自選股就再清一次，行情與真的自選股不動', linux, async (t) => {
  const h = await host(t, ['TWSE:000077'], ['SIM:A001']);
  fs.writeFileSync(join(h.app, 'data-source.json'), '{"source":"sinopac"}');
  const files = h.main();
  assert.equal(h.settle('sinopac'), undefined);
  assert.deepEqual(h.main(), files, '沒有換回過就不看');
  assert.equal(h.settle('sinopac', { rolledBack: true }), undefined);
  assert.deepEqual(h.main(), files.filter((name) => !name.startsWith('userdata.sqlite')));
  assert.match(h.log.join('\n'), /試跑的自選股/);
  assert.equal(h.settle('sinopac', { rolledBack: true }), undefined, '沒有自選股也開得了');
  for (const mine of [['TWSE:000077'], ['SIM:A001', 'TWSE:000077'], []]) {
    const real = await host(t, ['TWSE:000077'], mine);
    fs.writeFileSync(join(real.app, 'data-source.json'), '{"source":"sinopac"}');
    const kept = real.main();
    assert.equal(real.settle('sinopac', { rolledBack: true }), undefined);
    assert.deepEqual(real.main(), kept);
  }
});

test('記號與行情檔都不在、只剩試跑的自選股：一樣清；行情是真的就不清', linux, async (t) => {
  const h = await host(t, [], ['SIM:A001']);
  assert.equal(h.settle('sinopac'), undefined);
  assert.deepEqual([h.main(), h.marker()], [CLEARED, { source: 'sinopac' }]);
  const real = await host(t, ['TWSE:000077'], ['SIM:A001']);
  const kept = real.main();
  assert.equal(real.settle('sinopac'), undefined);
  assert.deepEqual([real.main(), real.marker()], [kept, { source: 'sinopac' }]);
});

test('清掉之後每天的摘要從頭記：手上的那一份也清掉，不會又寫回去', linux, async (t) => {
  const h = await host(t);
  const file = join(h.app, 'diary.ndjson');
  let at = Date.parse('2026-03-02T10:00:00+08:00');
  const diary = createDiary(file, () => at, () => at);
  at += 24 * 3_600_000;
  diary.idle(2);
  assert.equal(diary.summary().length, 2);
  assert.equal(h.settle('sinopac', { diary }), undefined);
  assert.equal(fs.readFileSync(join(h.app, TRIAL_SUMMARY), 'utf8').trim().split('\n').length, 2);
  diary.close(2);
  assert.deepEqual(diary.summary(), ['2026-03-03（二）（到現在）：伺服器沒有在跑；自己結束 0 次、容器開過 1 次']);
  assert.equal(createDiary(file, () => at).summary().length, 1);
});

test('有一項不是試跑的就不清、不開，說原因與下一步；什麼都沒動', linux, async (t) => {
  const cases: [string, RegExp, (h: Awaited<ReturnType<typeof host>>) => void][] = [
    ['行情檔裡有真的', /行情檔裡有不是模擬的/, (h) => { sql(h.data, 'market.sqlite', "UPDATE bar SET instrument = 'TWSE:000077' WHERE instrument = 'SIM:A002'"); }],
    ['排在 SIM 前面的市場', /行情檔裡有不是模擬的/, (h) => { sql(h.data, 'market.sqlite', "UPDATE bar SET instrument = 'NYSE:X' WHERE instrument = 'SIM:A002'"); }],
    ['只有存著的清單裡有', /行情檔裡有不是模擬的/, (h) => { sql(h.data, 'market.sqlite', "UPDATE instrument_cache SET value = replace(value, 'SIM:A002', 'TPEX:000088')"); }],
    ['行情檔壞了', /行情檔看不懂/, (h) => { fs.writeFileSync(join(h.data, 'market.sqlite'), 'x'.repeat(5000)); }],
    ['自選股', /自選股、備註/, (h) => { sql(h.data, 'userdata.sqlite', "INSERT INTO watchlist_item VALUES ('g', 'TWSE:000077', 9)"); }],
    ['備註', /自選股、備註/, (h) => { sql(h.data, 'userdata.sqlite', "INSERT INTO watchlist_note VALUES ('TWSE:000077', 'x', 1)"); }],
    ['畫線', /自選股、備註/, (h) => { sql(h.data, 'userdata.sqlite', "INSERT INTO drawing VALUES ('l', 'TWSE:000077', '{}', 1, 1, 1, NULL)"); }],
    ['提醒', /自選股、備註/, (h) => { sql(h.data, 'userdata.sqlite', "INSERT INTO alert (id, instrument, condition, value, enabled, daily, side, revision, created_at, updated_at) VALUES ('a', 'TWSE:000077', 'price.gte', 1, 1, 0, 'pending', 1, 1, 1)"); }],
    ['使用者的資料壞了', /使用者的資料看不懂/, (h) => { fs.writeFileSync(join(h.data, 'userdata.sqlite'), 'x'.repeat(5000)); }],
    ['帳務', /裡面有帳務/, (h) => { fs.mkdirSync(join(h.data, 'accounting')); fs.writeFileSync(join(h.data, 'accounting', 'accounting.sqlite'), 'x'); }],
  ];
  for (const [name, why, change] of cases) for (const remembered of [false, true]) {
    const h = await host(t);
    if (remembered) h.settle('sim');
    change(h);
    const files = () => h.files().filter((file) => !/-(?:wal|shm)$/.test(file)); // 唯讀打開看過會留下空的
    const before = [files(), h.marker()];
    const said = h.settle('sinopac');
    assert.match(said ?? '', why, name);
    assert.match(said!, /先不要刪任何東西/, name);
    assert.ok(!said!.includes(h.data), name);
    assert.deepEqual([files(), h.marker(), fs.existsSync(join(h.app, TRIAL_SUMMARY))], [...before, false], name);
  }
});

test('真的換成模擬：不開、不動；本來就是真的、或還沒有資料的照常開', linux, async (t) => {
  const real = await host(t, ['TWSE:000077', 'TPEX:000088']);
  assert.match(real.settle('sim')!, /不能拿來跑模擬行情.*改回 sinopac/);
  assert.equal(real.marker(), undefined);
  assert.equal(real.settle('sinopac'), undefined);
  assert.deepEqual(real.marker(), { source: 'sinopac' });
  const kept = real.files();
  // 記過是真的：行情檔剛好不見了也一樣。
  fs.rmSync(join(real.data, 'market.sqlite'));
  assert.match(real.settle('sim')!, /改回 sinopac/);
  assert.deepEqual(real.files(), kept.filter((name) => name !== 'market.sqlite'));
  for (const source of ['sim', 'sinopac'] as const) {
    const fresh = await host(t, []);
    assert.equal(fresh.settle(source), undefined);
    assert.deepEqual([fresh.marker(), fresh.files().includes('userdata.sqlite')], [{ source }, true], source);
  }
});

test('清到一半斷電：重開接著清完才開，用不到清了一半的資料；記不下來就不開', linux, async (t) => {
  // 停在每一步：記好「正在清」、刪了一個、刪了兩個、全刪了還沒改記號。
  for (const gone of [[], ['market.sqlite'], ['market.sqlite', 'userdata.sqlite'], ['market.sqlite', 'userdata.sqlite', 'backups', 'update-backups']]) {
    for (const source of ['sinopac', 'sim'] as const) {
      const h = await host(t);
      fs.writeFileSync(join(h.app, 'data-source.json'), JSON.stringify({ source: 'sim', clearing: true }));
      fs.writeFileSync(join(h.app, TRIAL_SUMMARY), '先存好的\n');
      for (const name of gone) fs.rmSync(join(h.data, name), { recursive: true });
      assert.equal(h.settle(source), undefined);
      assert.deepEqual([h.marker(), h.files().filter((name) => name !== 'update-backups')], [{ source }, ['logs', 'vault.json']], `${gone.join()} ${source}`);
      assert.equal(fs.readFileSync(join(h.app, TRIAL_SUMMARY), 'utf8'), '先存好的\n', '不拿清掉之後的蓋掉');
    }
  }
  // 最後一步做不成：記號還是「正在清」，下次接著做完。
  const stuck = await host(t);
  assert.match(stuck.settle('sinopac', { diary: { summary: () => [], clear() { throw new Error('x'); } } })!, /會接著做/);
  assert.deepEqual(stuck.marker(), { source: 'sim', clearing: true });
  assert.equal(stuck.settle('sinopac'), undefined);
  // 記號讀不到（不是沒有）：不猜。
  const blind = await host(t);
  fs.mkdirSync(join(blind.app, 'data-source.json'));
  assert.match(blind.settle('sinopac')!, /讀不到這裡放的是哪一種/);
  assert.ok(blind.files().includes('market.sqlite'));
  const h = await host(t);
  fs.mkdirSync(join(h.app, 'data-source.json.tmp'));
  assert.match(h.settle('sinopac')!, /會接著做/);
  assert.ok(h.files().includes('market.sqlite'), '記號記不下來就還沒開始清');
});

test('真的伺服器跑過模擬行情的資料夾認得出全是試跑的', linux, async (t) => {
  const s = await startServer(t);
  await waitUntil(async () => fs.existsSync(join(s.dir, 'market.sqlite')) && tables(s.dir).instrument_cache! > 0, '存好商品清單', 20_000);
  await s.stop('test');
  assert.equal(settleSource({ app: tempDir(t), data: s.dir, source: 'sinopac', backup: undefined, diary: createDiary(join(tempDir(t), 'd')), log() {} }), undefined);
  assert.ok(!fs.existsSync(join(s.dir, 'market.sqlite')) && !fs.existsSync(join(s.dir, 'userdata.sqlite')));
});

test('對不上時：狀態與面板看得到原因，按開始、收資料都不做', linux, async (t) => {
  const w = await wired(t);
  const mismatch = '這裡放的是真的行情與你的資料';
  w.wires.state = () => ({ ready: true, usable: false, problem: mismatch, mismatch, launch: undefined });
  const { wire } = await import('../src/platform/linux/manager/wiring.ts');
  const wiring = wire(w.wires);
  assert.equal((await wiring.control.status!('') as { problem: string }).problem, mismatch);
  await assert.rejects(async () => wiring.control['use-this-data']!(''), new RegExp(mismatch));
});

test('./istock summary --trial 印試跑時的摘要；還沒換的說沒有', linux, async (t) => {
  const h = await host(t);
  const cli = fileURLToPath(new URL('../src/platform/linux/manager/cli.ts', import.meta.url));
  const layout = { app: h.app, data: h.data, keys: '/none', sockets: '/none', serveStatus: '/none', ask: '/none', build: '/none', version: 'a'.repeat(40) };
  const run = () => { const { status, stdout } = spawnSync(process.execPath, [cli, ...layoutArgs(layout), '--', 'summary', '--trial'], { encoding: 'utf8' }); return { status, stdout }; };
  assert.deepEqual(run(), { status: 0, stdout: '沒有試跑的摘要：還沒從模擬行情換成真的行情\n' });
  fs.writeFileSync(join(h.app, TRIAL_SUMMARY), '第一天\n第二天\n');
  assert.deepEqual(run(), { status: 0, stdout: '第一天\n第二天\n' });
});

function sql(dir: string, name: string, text: string): void { const db = new DatabaseSync(join(dir, name)); try { db.exec(text); } finally { db.close(); } }
function tables(dir: string): Record<string, number> {
  const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true });
  try { return { instrument_cache: Number((db.prepare('SELECT count(*) AS n FROM instrument_cache').get() as { n: number }).n) }; } finally { db.close(); }
}
