// 除權息公告跟著 K 棒資料模組搬（docs/tasks/trade-analysis.md 第 1 段）：來源只給前一天的，換機器、行情資料庫重建之後都要還在。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, copyFileSync, existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listedFiles } from '../src/sources/kbars-mirror.ts';
import { exportNotices, importNotices, initNotices, saveNotices } from '../src/storage/notices-db.ts';
import { sharedFiles } from '../src/platform/linux/manager/shared-files.ts';
import { tempDir } from './harness.ts';
import { A, daily, machine, published, REPO } from './support/kbars-machine.ts';

const FILE = 'kbars-dividends.sqlite';
const HOUR = 3_600_000_000;
type Machine = Awaited<ReturnType<typeof machine>>;
const collect = (m: Machine, day: string, code = '0000') => m.storage.saveNotices('TWSE', [{ venue: 'TWSE', code, day, time: '070102', subject: '公告除息基準日', clause: '第14款', text: `發放日 ${day}` }], [day]);
const days = async (m: Machine) => (await m.storage.noticeSummary()).days.TWSE ?? [];
const inFile = (dir: string) => { const db = new DatabaseSync(join(dir, FILE), { readOnly: true }); try { return db.prepare('SELECT day FROM dividend_notice_day ORDER BY day').all().map((r) => r.day); } finally { db.close(); } };
/** 行情資料庫重建了：這兩張表是空的。 */
const wipe = (m: Machine) => { const db = new DatabaseSync(join(m.dir, 'market.sqlite')); try { db.exec('DELETE FROM dividend_notice; DELETE FROM dividend_notice_day'); } finally { db.close(); } };
const status = async (m: Machine) => (await m.settle() as unknown as { dividends: Record<string, unknown> }).dividends;
/** 原本那一台收了兩天，都放上去了。 */
async function seeded(t: Parameters<typeof published>[0]) {
  const p = await published(t);
  await collect(p.old, '2026-12-17');
  await collect(p.old, '2026-12-18');
  const s = await p.old.tick();
  assert.deepEqual([s.job!.what, s.job.result.dividends, s.job.result.published.uploaded], ['update', { notices: 2, restored: 0 }, 1]);
  return p;
}

test('收盤後自己出檔、上傳；沒有新的不重傳，盤中不出；狀態看得出還有沒有沒傳的', async (t) => {
  const { clock, hub, old } = await seeded(t);
  assert.ok(hub.files()[FILE]);
  assert.deepEqual(await status(old), { notices: 2, days: 2, through: '2026-12-18', exported: true, uploaded: true });
  const manifest = JSON.parse(readFileSync(join(old.dir, 'kbars', 'manifest.json'), 'utf8'));
  assert.deepEqual([manifest.formatVersion, manifest.dividends.formatVersion, manifest.dividends.files.map((f: { name: string }) => f.name)], [1, 1, [FILE]]);
  hub.calls.length = 0;
  const before = (await old.settle()).job;
  clock.now += 10 * 60_000_000;
  assert.deepEqual([(await old.tick()).job, hub.calls], [before, []], '一樣的不出、不傳');

  await collect(old, '2026-12-21');
  clock.now += 14 * HOUR; // 隔天 10:10
  assert.deepEqual([(await old.tick()).job, (await status(old)).exported, (await status(old)).uploaded], [before, false, false], '盤中不出，但看得出還沒傳');
  clock.now += 5 * HOUR;
  assert.equal((await old.tick()).job.result.dividends.notices, 3);
  assert.equal((await status(old)).uploaded, true);
  await collect(old, '2026-12-22');
  const s = await old.run('kbars-publish');
  assert.deepEqual([s.job.result.dividends.notices, s.job.result.published.uploaded], [4, 1], '手動上傳之前先出');
  await old.storage.saveNotices('TWSE', [], ['2026-12-23']);
  assert.equal((await status(old)).exported, false, '沒有公告的那天也算收過，要記進檔裡');
});

test('還沒有完整檔、還沒有公告：不出，也不影響 K 棒', async (t) => {
  const { old } = await published(t);
  assert.equal((await old.run('kbars-publish')).job.result.dividends, undefined);
  assert.deepEqual(await status(old), { notices: 0, days: 0, through: '', exported: true, uploaded: true });
  const { clock, hub } = await published(t);
  const fresh = await machine(t, clock, hub);
  await collect(fresh, '2026-12-17');
  await fresh.storage.setSetting('kbars.repo', REPO);
  assert.equal((await fresh.run('kbars-publish')).job.result.dividends, undefined);
  assert.equal((await status(fresh)).exported, false);
});

test('換機器：剛拿回來、沒有多的，不用再出、不用再傳', async (t) => {
  const { clock, hub } = await seeded(t);
  const next = await machine(t, clock, hub);
  await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual(await status(next), { notices: 2, days: 2, through: '2026-12-18', exported: true, uploaded: true });
  const s = await next.run('kbars-publish');
  assert.deepEqual([s.job.result.dividends, s.job.result.published.uploaded], [undefined, 0]);
});

test('換機器：拿回來的都在；新的那一台自己先收了幾天的，兩邊合在一起再傳上去', async (t) => {
  const { clock, hub, old } = await seeded(t);
  clock.now += 2 * 24 * HOUR;
  const next = await machine(t, clock, hub);
  await collect(next, '2026-12-18');
  await collect(next, '2026-12-21');
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual([s.job.error, s.job.result.files, s.job.result.notices], [undefined, 4, 1]);
  const all = ['2026-12-17', '2026-12-18', '2026-12-21'];
  assert.deepEqual([await days(next), inFile(join(next.dir, 'kbars')), (await status(next)).uploaded], [all, all, false], '拿完就是合在一起的，不等下一次出檔');
  assert.equal((await next.tick()).job.result.published.uploaded, 1);
  assert.equal((await status(next)).uploaded, true);

  // 原本那一台多收了一天、出了檔還沒傳上去，再接回來：不會不見。
  await collect(old, '2026-12-22');
  assert.match((await old.run('kbars-publish')).job.result.published.failed, /別台放的/);
  wipe(old);
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  assert.deepEqual(await days(old), ['2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22']);
  assert.equal((await old.run('kbars-publish')).job.result.published.uploaded, 1);
  assert.equal((await status(old)).notices, 4);
});

test('repo 上還沒有這一段：拿回來之後，自己有的補上去；檔已經在的也不會不見', async (t) => {
  const { clock, hub } = await published(t);
  const next = await machine(t, clock, hub);
  assert.equal((await next.run('kbars-restore', { repo: REPO })).job.error, undefined);
  await collect(next, '2026-12-18');
  await next.tick();
  const text = JSON.parse(readFileSync(join(next.dir, 'kbars', 'manifest.json'), 'utf8'));
  delete text.dividends;
  // 舊版的伺服器出過完整檔：manifest 少了這一段，資料庫也重建過，檔還在。
  writeFileSync(join(next.dir, 'kbars', 'manifest.json'), JSON.stringify(text, null, 2));
  wipe(next);
  await collect(next, '2026-12-21');
  assert.equal((await next.tick()).job.result.dividends.notices, 2);
  assert.deepEqual(inFile(join(next.dir, 'kbars')), ['2026-12-18', '2026-12-21']);
});

test('行情資料庫重建之後：從檔補回來，盤中也馬上補；檔不會變短', async (t) => {
  const { clock, hub, old } = await seeded(t);
  wipe(old);
  clock.now += 14 * HOUR;
  hub.calls.length = 0;
  assert.deepEqual((await old.tick()).job.result.dividends, { restored: 2 });
  assert.deepEqual([await days(old), hub.calls, (await old.settle()).job.what], [['2026-12-17', '2026-12-18'], [], 'dividends'], '盤中只補資料庫，不同步、不上傳');
  // 重建之後又收到新的一天。
  wipe(old);
  await collect(old, '2026-12-21');
  assert.deepEqual((await old.run('kbars-publish')).job.result.dividends, { notices: 3, restored: 2 });
  assert.deepEqual(inFile(join(old.dir, 'kbars')), ['2026-12-17', '2026-12-18', '2026-12-21']);
});

test('檔不見了、壞了、被換成比較短的：放在 repo 的先不重出，說怎麼拿回來；K 棒照出；沒放 repo 的用資料庫重出', async (t) => {
  const { clock, hub, old } = await seeded(t);
  const file = join(old.dir, 'kbars', FILE);
  const good = join(tempDir(t), 'good.sqlite');
  copyFileSync(file, good);
  const edit = (sql: string) => { const db = new DatabaseSync(file); try { db.exec(sql); } finally { db.close(); } };
  let day = 20;
  // 讀得懂、但比清單寫的少的檔（別台的、舊的）。
  const short = join(tempDir(t), 'short.sqlite');
  const other = await machine(t, clock, hub);
  await collect(other, '2026-12-18');
  await other.storage.exportNotices(short);
  for (const spoil of [() => { unlinkSync(file); }, () => { writeFileSync(file, 'x'.repeat(5000)); }, () => { edit("UPDATE dividend_notice SET body = 'x' WHERE said_day = '2026-12-17'"); }, () => { edit("DELETE FROM dividend_notice_day WHERE day = '2026-12-17'"); }, () => { edit('DROP TABLE dividend_notice_day'); }, () => { copyFileSync(short, file); }]) {
    spoil();
    wipe(old);
    day++;
    await collect(old, '2026-12-21');
    await old.storage.importDailyBars([daily(A, `2026-12-${day}`)]);
    clock.now += 2 * HOUR;
    await old.synced(clock.now);
    const before = hub.files()[FILE];
    clock.now = Math.max(clock.now, Date.parse(`2026-12-${day}T20:00:00+08:00`) * 1000);
    const s = await old.tick();
    assert.match(s.job.result.dividends.failed, /不見了或壞了.*kbars-restore/, String(spoil));
    assert.deepEqual([s.job.result.published.uploaded, hub.files()[FILE]], [1, before], 'K 棒照出，repo 上的那一份沒動');
    copyFileSync(good, file);
  }
  // 這時候重出完整檔：清單裡的這一段留著，拿得回來。
  unlinkSync(file);
  const full = await old.run('kbars-export', { full: true });
  assert.ok(full.job.result.dividends.failed && (full.manifest as unknown as { dividends?: unknown }).dividends);
  copyFileSync(good, file);
  // 失敗之後 1 小時內不自己重試。
  const failed = (await old.settle()).job;
  clock.now += 30 * 60_000_000;
  assert.deepEqual((await old.tick()).job, failed);
  clock.now += 31 * 60_000_000;
  assert.equal((await old.tick()).job.result.dividends.restored, 1, '比較短的那個檔裡有的已經補過');
  assert.deepEqual(await days(old), ['2026-12-17', '2026-12-18', '2026-12-21']);

  unlinkSync(file);
  await collect(old, '2026-12-22');
  await old.run('kbars-publish');
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  await old.tick();
  assert.deepEqual(inFile(join(old.dir, 'kbars')), ['2026-12-17', '2026-12-18', '2026-12-21', '2026-12-22']);
  await old.storage.setSetting('kbars.repo', undefined);
  writeFileSync(file, 'x');
  await collect(old, '2026-12-23');
  assert.equal((await old.run('kbars-export')).job.result.dividends.notices, 5);
});

test('重出完整檔、同步的資料夾：這一段都在；manifest 沒有這一段時，資料夾裡的檔不刪', async (t) => {
  const { old } = await seeded(t);
  const mirror = tempDir(t);
  await old.run('kbars-mirror', { dir: mirror });
  assert.ok(existsSync(join(mirror, FILE)));
  await old.storage.importDailyBars([daily(A, '2026-12-03')]);
  const s = await old.run('kbars-export', { full: true });
  assert.equal((s.manifest as unknown as { dividends: { files: unknown[] } }).dividends.files.length, 1);
  assert.equal(readFileSync(join(mirror, 'manifest.json'), 'utf8'), readFileSync(join(old.dir, 'kbars', 'manifest.json'), 'utf8'));
  // 面板拿得到這個檔。
  const shared = sharedFiles(old.dir);
  const sent = shared.kbar(FILE);
  closeSync(sent.fd);
  const manifest = JSON.parse(readFileSync(join(old.dir, 'kbars', 'manifest.json'), 'utf8'));
  delete manifest.dividends;
  writeFileSync(join(old.dir, 'kbars', 'manifest.json'), JSON.stringify(manifest, null, 2));
  wipe(old);
  unlinkSync(join(old.dir, 'kbars', FILE));
  await old.run('kbars-publish');
  assert.ok(existsSync(join(mirror, FILE)));
});

test('清單裡這一段不對的不拿：檔名、比較新的格式；匯入別的檔、壞的檔整個不收', async (t) => {
  const { clock, hub, old } = await seeded(t);
  const next = await machine(t, clock, hub);
  const manifest = hub.releases.find((r) => r.tag === 'manifest')!.assets[0]!;
  const good = manifest.data;
  for (const [change, says] of [
    [(m: any) => { m.dividends.files[0].name = 'kbars-other.sqlite'; }, /不對的日期/],
    [(m: any) => { m.dividends.files = 'x'; }, /看不懂/],
    [(m: any) => { m.dividends.formatVersion = 2; }, /比這版伺服器新/],
  ] as const) {
    const m = JSON.parse(good.toString());
    change(m);
    manifest.data = Buffer.from(JSON.stringify(m));
    assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, says);
  }
  assert.deepEqual(readdirSync(next.dir).includes('kbars') ? next.kbars() : [], []);
  assert.equal(listedFiles(good.toString())!.files.filter((f) => f.name === FILE).length, 1);

  const path = join(tempDir(t), 'seed.sqlite');
  copyFileSync(join(old.dir, 'kbars', FILE), path);
  assert.deepEqual((await next.run('kbars-import', { path })).job.result.notices, 2);
  assert.deepEqual((await next.run('kbars-import', { path })).job.result.notices, 0, '再匯一次不多存');
  for (const [sql, says] of [["UPDATE meta SET value = '2' WHERE key = 'formatVersion'", /比這版伺服器新/], ["UPDATE meta SET value = '1' WHERE key = 'formatVersion'; UPDATE dividend_notice SET code = '9999'", /格式不對/], [`UPDATE dividend_notice SET code = '0000'; DELETE FROM dividend_notice_day`, /格式不對/]] as const) {
    const db = new DatabaseSync(path);
    db.exec(sql);
    db.close();
    assert.match((await next.run('kbars-import', { path })).job.error!, says);
  }
  assert.deepEqual(await days(next), ['2026-12-17', '2026-12-18']);
});

test('公告的檔與資料庫：重複的留比較早看到的時間；沒有和行情混在一起的欄位', async (t) => {
  const { clock, old } = await seeded(t);
  const seen = () => { const db = new DatabaseSync(join(old.dir, 'market.sqlite'), { readOnly: true }); try { return db.prepare('SELECT seen_at AS s FROM dividend_notice ORDER BY s').all().map((r) => Number(r.s)); } finally { db.close(); } };
  const first = seen();
  wipe(old);
  await new Promise((r) => setTimeout(r, 5));
  await collect(old, '2026-12-17');
  clock.now += 14 * HOUR;
  await old.tick();
  assert.deepEqual(seen(), first);
  // 反過來：檔裡的比較晚，留資料庫的。
  const path = join(tempDir(t), 'late.sqlite');
  const late = new DatabaseSync(':memory:');
  initNotices(late);
  const [db, row] = [new DatabaseSync(':memory:'), { venue: 'TWSE', code: '0000', day: '2026-12-17', time: '1', subject: '2', clause: '3', text: '4' }];
  initNotices(db);
  saveNotices(late, 'TWSE', [row], ['2026-12-17'], 9);
  saveNotices(db, 'TWSE', [row], ['2026-12-17'], 5);
  exportNotices(late, path);
  assert.deepEqual(importNotices(db, path), { ok: true, notices: 1, days: 1, through: '2026-12-17', added: 0 });
  assert.deepEqual(db.prepare('SELECT seen_at AS s FROM dividend_notice UNION ALL SELECT seen_at FROM dividend_notice_day').all().map((r) => r.s), [5, 5]);
  late.close();
  for (const name of ['dividend_notice', 'dividend_notice_day']) assert.ok(!db.prepare(`PRAGMA table_info(${name})`).all().some((c) => c.name === 'instrument'));
  db.close();
});

const manifestOf = (hub: Awaited<ReturnType<typeof published>>['hub']) => JSON.parse(Buffer.from(hub.manifest()!, 'base64').toString()) as { dividends?: { files: { notices: number }[] }; full: unknown };
/** 上傳到一半斷掉：網址符合的那一個要求丟錯。 */
const cutAt = (hub: Awaited<ReturnType<typeof published>>['hub'], match: (method: string, url: string) => boolean) => { hub.hooks.cut = match; };

test('公告的檔傳了、清單還沒傳就斷線：狀態說還沒傳好；這時換機器照樣拿得到，清單沒寫也找得到', async (t) => {
  const { clock, hub, old } = await published(t);
  await collect(old, '2026-12-17');
  cutAt(hub, (_m, url) => url.includes('manifest.json.new'));
  assert.ok((await old.run('kbars-publish')).job.result.published.failed);
  assert.deepEqual([(await status(old)).exported, (await status(old)).uploaded, manifestOf(hub).dividends], [true, false, undefined]);
  const next = await machine(t, clock, hub);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual([s.job.error, s.job.result.notices, await days(next), (await status(next)).uploaded], [undefined, 1, ['2026-12-17'], false]);
  delete hub.hooks.cut;
  await old.run('kbars-publish');
  assert.equal((await status(old)).uploaded, true);
  // 之後的一天：清單是舊的、檔是新的。
  await collect(old, '2026-12-18');
  cutAt(hub, (_m, url) => url.includes('manifest.json.new'));
  await old.run('kbars-publish');
  const third = await machine(t, clock, hub);
  assert.equal((await third.run('kbars-restore', { repo: REPO })).job.error, undefined);
  assert.deepEqual(await days(third), ['2026-12-17', '2026-12-18']);
  // 換附件換到一半：舊的刪了，新的還沒改名。
  delete hub.hooks.cut;
  await collect(old, '2026-12-19');
  cutAt(hub, (method, url) => method === 'PATCH' && url.includes('/assets/'));
  await old.run('kbars-publish');
  assert.deepEqual(Object.keys(hub.files()).filter((n) => n.startsWith(FILE)), [`${FILE}.new`]);
  const fourth = await machine(t, clock, hub);
  assert.equal((await fourth.run('kbars-restore', { repo: REPO })).job.error, undefined);
  assert.deepEqual(await days(fourth), ['2026-12-17', '2026-12-18', '2026-12-19']);
  // 原本那一台這時候接回來也不會卡住。
  delete hub.hooks.cut;
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  await old.run('kbars-publish');
  assert.deepEqual([(await status(old)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [true, 3]);
});

test('repo 上的公告壞了、不見了：K 棒照拿、結果寫出來；之後這一台有的放得上去。斷線就再跑一次', async (t) => {
  const { clock, hub } = await seeded(t);
  const asset = () => hub.releases.flatMap((r) => r.assets).find((a) => a.name === FILE)!;
  const next = await machine(t, clock, hub);
  hub.hooks.download = (name) => (name === FILE ? (async function* cut() { throw new Error('x'); })() : undefined);
  assert.match((await next.run('kbars-restore', { repo: REPO })).job.error!, /斷線/);
  assert.equal((await next.days(A)).length, 2, '公告一直抓不到，K 棒也已經寫進去了');
  delete hub.hooks.download;
  asset().data = Buffer.from('x'.repeat(4096));
  asset().size = 4096;
  await collect(next, '2026-12-19');
  const s = await next.run('kbars-restore');
  assert.deepEqual([s.job.error, s.restore.state, (await next.days(A)).length], [undefined, 'done', 2]);
  assert.match(s.job.result.dividends, /讀不懂.*damaged/);
  // 這一台的檔接著也不見了、資料庫重建過：repo 上沒有能拿的，直接出新的，不叫人再去拿。
  unlinkSync(join(next.dir, 'kbars', FILE));
  wipe(next);
  await collect(next, '2026-12-20');
  assert.equal((await next.run('kbars-publish')).job.result.published.uploaded, 1);
  assert.deepEqual([(await status(next)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [true, 1]);

  // 資料庫裡和清單一樣的那一台接回來：重出的檔一模一樣，也要再傳一次。
  // 大小沒變的壞掉（GitHub 上看不出來）。
  asset().data = Buffer.alloc(asset().data.length, 'x');
  clock.now += 60_000_000;
  await next.run('kbars-restore');
  assert.equal((await status(next)).uploaded, false);
  assert.equal(next.kbars().filter((n) => n.includes('damaged')).length, 2, '拿到的壞檔留著，再接一次也不刪');
  await next.run('kbars-publish');
  assert.equal(hub.files()[FILE], readFileSync(join(next.dir, 'kbars', FILE)).toString('base64'));

  for (const r of hub.releases) r.assets = r.assets.filter((a) => a.name !== FILE);
  const empty = await machine(t, clock, hub);
  const gone = await empty.run('kbars-restore', { repo: REPO });
  assert.match(gone.job.result.dividends, /找不到/);
  assert.equal((await empty.run('kbars-publish')).job.result.published.failed, undefined);
  assert.equal(manifestOf(hub).dividends, undefined, '一則都沒有的，清單不寫');
});

test('舊版重出完整檔，把 repo 清單上的這一段丟掉了：檔還在 repo 上，一樣不蓋掉；再拿一次就合在一起', async (t) => {
  const { clock, hub, old } = await seeded(t);
  const manifestFile = join(old.dir, 'kbars', 'manifest.json');
  const { dividends: _, ...rest } = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const text = JSON.stringify(rest, null, 2);
  const asset = hub.releases.flatMap((r) => r.assets).find((a) => a.name === 'manifest.json')!;
  [asset.data, asset.size] = [Buffer.from(text), Buffer.byteLength(text)];
  // 舊版傳完的樣子：清單、記錄都沒有公告這一段。
  writeFileSync(manifestFile, text);
  unlinkSync(join(old.dir, 'kbars', FILE));
  wipe(old);
  const done = JSON.parse((await old.storage.getSetting('kbars.published'))!) as string[];
  await old.storage.setSetting('kbars.published', JSON.stringify(done.filter((key) => !key.startsWith(FILE))));
  await old.storage.setSetting('kbars.publishedManifest', createHash('sha256').update(text).digest('hex'));
  const before = hub.files()[FILE];
  await collect(old, '2026-12-19');
  assert.match((await old.run('kbars-publish')).job.result.published.failed, /先不蓋掉.*kbars-restore/);
  assert.deepEqual([hub.files()[FILE], (await status(old)).uploaded], [before, false]);
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  assert.equal((await old.run('kbars-publish')).job.result.published.failed, undefined);
  assert.deepEqual([await days(old), manifestOf(hub).dividends!.files[0]!.notices, (await status(old)).uploaded], [['2026-12-17', '2026-12-18', '2026-12-19'], 3, true]);
  assert.equal((await machine(t, clock, hub).then((m) => m.run('kbars-restore', { repo: REPO }))).job.error, undefined);
});

test('第一次放公告，傳完還沒記好就停掉：下一次認得是自己放的，接著傳', async (t) => {
  const { hub, old } = await published(t);
  await collect(old, '2026-12-17');
  const set = old.storage.setSetting.bind(old.storage);
  old.storage.setSetting = async (key, value) => { if (key === 'kbars.published' && /dividends\.sqlite#[0-9a-f]{64}/.test(value ?? '')) throw new Error('停電'); return set(key, value); };
  await old.run('kbars-publish');
  assert.ok(hub.files()[FILE]);
  old.storage.setSetting = set;
  await collect(old, '2026-12-18');
  assert.equal((await old.run('kbars-publish')).job.result.published.failed, undefined);
  assert.deepEqual([(await status(old)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [true, 2]);
});

test('用不認得公告的舊版接回來、換成新版再收：不拿比較短的蓋掉 repo 上的，說要怎麼做；再拿一次就合在一起', async (t) => {
  const { clock, hub } = await seeded(t);
  const next = await machine(t, clock, hub);
  await next.run('kbars-restore', { repo: REPO });
  // 舊版拿回來的樣子：清單有這一段，沒有抓檔，也沒記它拿過。
  const forget = async () => {
    unlinkSync(join(next.dir, 'kbars', FILE));
    const done = JSON.parse((await next.storage.getSetting('kbars.published'))!) as string[];
    await next.storage.setSetting('kbars.published', JSON.stringify(done.filter((key) => !key.startsWith(FILE))));
    wipe(next);
  };
  await forget();
  const before = hub.files()[FILE];
  await collect(next, '2026-12-19');
  for (const more of [[], ['2026-12-20', '2026-12-21']]) {
    // 這一台收的比 repo 上的多也一樣：不是同樣的那幾天。
    for (const day of more) await collect(next, day);
    await next.storage.importDailyBars([daily(A, more.length ? '2026-12-04' : '2026-12-03')]);
    const s = await next.run('kbars-export');
    assert.match(s.job.result.published.failed, /先不蓋掉.*kbars-restore.*K 棒傳好了/);
    assert.deepEqual([hub.files()[FILE], manifestOf(hub).dividends!.files[0]!.notices, (await status(next)).uploaded], [before, 2, false]);
  }
  assert.ok(Object.keys(hub.files()).some((n) => n.includes('2026-12-04')), 'K 棒照傳');
  assert.equal((await next.run('kbars-restore')).job.error, undefined);
  await next.run('kbars-publish');
  assert.deepEqual([await days(next), manifestOf(hub).dividends!.files[0]!.notices, (await status(next)).uploaded], [['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21'], 5, true]);
});

test('本機的檔壞了、不見了，資料庫裡都還在：直接重出，不會把壞的傳上去；換一個空的 repo 也放得上去', async (t) => {
  const { hub, old } = await seeded(t);
  const file = join(old.dir, 'kbars', FILE);
  hub.hooks.cut = () => true;
  await collect(old, '2026-12-19');
  await old.run('kbars-publish');
  delete hub.hooks.cut;
  writeFileSync(file, readFileSync(file).subarray(0, 4096));
  assert.equal((await old.run('kbars-publish')).job.result.published.uploaded, 1);
  assert.deepEqual([(await status(old)).uploaded, inFile(join(old.dir, 'kbars')).length], [true, 3]);
  assert.equal(hub.files()[FILE], readFileSync(file).toString('base64'));
  unlinkSync(file);
  hub.releases.length = 0;
  await old.run('kbars-publish', { repo: 'owner0000/other' });
  assert.deepEqual([(await status(old)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [true, 3]);
});

test('還沒傳的檔壞了、資料庫也重建過：不傳它，repo 的清單留著原本那一段，K 棒照傳', async (t) => {
  const { hub, old } = await seeded(t);
  const file = join(old.dir, 'kbars', FILE);
  hub.hooks.cut = () => true;
  await collect(old, '2026-12-19');
  await old.run('kbars-publish');
  delete hub.hooks.cut;
  writeFileSync(file, 'x');
  wipe(old);
  const before = hub.files()[FILE];
  await old.storage.importDailyBars([daily(A, '2026-12-03')]);
  const s = await old.run('kbars-export');
  assert.match(s.job.result.dividends.failed, /kbars-restore/);
  assert.match(s.job.result.published.failed, /沒有傳上去.*K 棒傳好了/);
  assert.deepEqual([hub.files()[FILE], manifestOf(hub).dividends!.files[0]!.notices, Object.keys(hub.files()).some((n) => n.includes('2026-12-03'))], [before, 2, true]);
  assert.equal((await old.run('kbars-restore')).job.error, undefined);
  assert.deepEqual([await days(old), (await status(old)).uploaded], [['2026-12-17', '2026-12-18'], true]);
});

test('repo 上有沒有公告的檔：有的話，本機壞了、清單又少了這一段也不出短的；從來沒有的就用資料庫重出', async (t) => {
  const { old } = await seeded(t);
  const manifestFile = join(old.dir, 'kbars', 'manifest.json');
  const { dividends: _, ...rest } = JSON.parse(readFileSync(manifestFile, 'utf8'));
  writeFileSync(manifestFile, JSON.stringify(rest, null, 2));
  writeFileSync(join(old.dir, 'kbars', FILE), 'x');
  wipe(old);
  await collect(old, '2026-12-19');
  assert.match((await old.run('kbars-publish')).job.result.dividends.failed, /kbars-restore/);

  const { hub, old: never } = await published(t);
  hub.hooks.cut = () => true;
  await collect(never, '2026-12-17');
  await never.run('kbars-publish');
  delete hub.hooks.cut;
  writeFileSync(join(never.dir, 'kbars', FILE), 'x');
  wipe(never);
  await collect(never, '2026-12-18');
  await never.run('kbars-publish');
  assert.deepEqual([(await status(never)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [true, 1]);
});

test('同步的資料夾裡那一份比較多：先合進來再換；壞的改名留著', async (t) => {
  const { clock, hub, old } = await seeded(t);
  const mirror = tempDir(t);
  await old.run('kbars-mirror', { dir: mirror });
  // 重裝：同一個資料夾，沒有 repo。
  const fresh = await machine(t, clock, hub);
  await collect(fresh, '2026-12-19');
  await fresh.storage.importDailyBars([daily(A, '2026-12-01')]);
  await fresh.storage.setSetting('kbars.mirror', mirror);
  await fresh.run('kbars-export', { full: true });
  assert.deepEqual([inFile(mirror), await days(fresh)], [['2026-12-17', '2026-12-18', '2026-12-19'], ['2026-12-17', '2026-12-18', '2026-12-19']]);
  // 本機的壞了、資料庫也重建過：從資料夾補回來。
  writeFileSync(join(fresh.dir, 'kbars', FILE), 'x');
  wipe(fresh);
  await collect(fresh, '2026-12-20');
  await fresh.run('kbars-mirror', { dir: mirror });
  assert.deepEqual([inFile(mirror).length, (await days(fresh)).length], [4, 4]);
  assert.equal(fresh.kbars().filter((n) => n.includes('damaged')).length, 1);

  // 換到另一個資料夾，那裡有別的日子。
  const second = tempDir(t);
  const source = await machine(t, clock, hub);
  await collect(source, '2026-12-16');
  await source.storage.exportNotices(join(second, FILE));
  await fresh.run('kbars-mirror', { dir: second });
  assert.deepEqual([inFile(second).length, (await days(fresh))[0]], [5, '2026-12-16']);
  // 比這版程式新的：不碰它，K 棒照樣同步。
  const newer = new DatabaseSync(join(second, FILE));
  newer.exec("UPDATE meta SET value = '2' WHERE key = 'formatVersion'");
  newer.close();
  const untouched = readFileSync(join(second, FILE)).toString('base64');
  await collect(fresh, '2026-12-21');
  await fresh.storage.importDailyBars([daily(A, '2026-12-02')]);
  await fresh.storage.setSetting('kbars.mirrorState', undefined);
  await fresh.storage.setSetting('kbars.repo', 'owner0000/other');
  hub.releases.length = 0;
  for (const [name, args] of [['kbars-export', {}], ['kbars-mirror', { dir: second }]] as const) {
    const s = await fresh.run(name, args) as unknown as { mirror: { last: { error?: string } } };
    assert.match(s.mirror.last.error!, /先更新伺服器/, name);
    assert.equal(inFile(join(fresh.dir, 'kbars')).at(-1), '2026-12-21', '資料夾那邊有問題，這裡照出');
    assert.equal(readFileSync(join(second, FILE)).toString('base64'), untouched, name);
  }
  assert.ok(readdirSync(second).some((n) => n.includes('2026-12-02')));
  assert.equal((await status(fresh)).uploaded, true, '也照樣上傳');

  const other = await machine(t, clock, hub);
  await collect(other, '2026-12-19');
  await other.storage.importDailyBars([daily(A, '2026-12-01')]);
  writeFileSync(join(mirror, FILE), 'y');
  await other.storage.setSetting('kbars.mirror', mirror);
  await other.run('kbars-export', { full: true });
  const kept = readdirSync(mirror).filter((n) => n.includes('damaged'));
  assert.deepEqual([kept.length, readFileSync(join(mirror, kept[0]!), 'utf8'), inFile(mirror)], [1, 'y', ['2026-12-19']]);
});

test('同步的資料夾裡的檔被別台換成比較多的、這一台退回比較早的備份：看檔本身，不看記得放過什麼', async (t) => {
  const { clock, hub } = await published(t);
  const mirror = tempDir(t);
  const m = await machine(t, clock, hub);
  await m.storage.importDailyBars([daily(A, '2026-12-01')]);
  await collect(m, '2026-12-16');
  await m.storage.setSetting('kbars.mirror', mirror);
  await m.run('kbars-export', { full: true });
  const source = await machine(t, clock, hub);
  for (const day of ['16', '17', '18']) await collect(source, `2026-12-${day}`);
  const longer = join(tempDir(t), FILE);
  await source.storage.exportNotices(longer);
  copyFileSync(longer, join(mirror, FILE));
  await collect(m, '2026-12-19');
  await m.run('kbars-mirror', { dir: mirror });
  assert.deepEqual([inFile(mirror), (await days(m)).length], [['2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'], 4]);
});

test('只有公告傳不上去：K 棒的清單照換；重試又斷線，repo 上也一直有一份', async (t) => {
  const { hub, old } = await seeded(t);
  await collect(old, '2026-12-19');
  await old.storage.importDailyBars([daily(A, '2026-12-03')]);
  cutAt(hub, (_m, url) => url.includes(`name=${FILE}`));
  const s = await old.run('kbars-export');
  assert.match(s.job.result.published.failed, /沒有傳上去.*K 棒傳好了/);
  const listed = JSON.stringify(manifestOf(hub));
  assert.deepEqual([listed.includes('2026-12-03'), manifestOf(hub).dividends!.files[0]!.notices, (await status(old)).uploaded], [true, 2, false]);
  // 換附件停在改名之前，重試又斷線。
  cutAt(hub, (method, url) => method === 'PATCH' && url.includes('/assets/'));
  await old.run('kbars-publish');
  const there = () => Object.keys(hub.files()).filter((n) => n.startsWith(FILE));
  assert.deepEqual(there(), [`${FILE}.new`]);
  cutAt(hub, (_m, url) => url.includes(`name=${FILE}`));
  await old.run('kbars-publish');
  assert.deepEqual(there(), [FILE]);
  delete hub.hooks.cut;
  await old.run('kbars-publish');
  assert.deepEqual([there(), (await status(old)).uploaded, manifestOf(hub).dividends!.files[0]!.notices], [[FILE], true, 3]);
});

test('檔不見了、資料庫也空了、沒放 repo：說出來、隔一小時才再試，K 棒照樣同步', async (t) => {
  const { clock, hub } = await published(t);
  const mirror = tempDir(t);
  const m = await machine(t, clock, hub);
  await m.storage.importDailyBars([daily(A, '2026-12-01')]);
  await collect(m, '2026-12-16');
  await m.storage.setSetting('kbars.mirror', mirror);
  await m.run('kbars-export', { full: true });
  for (const dir of [mirror, join(m.dir, 'kbars')]) unlinkSync(join(dir, FILE));
  wipe(m);
  await m.storage.importDailyBars([daily(A, '2026-12-02')]);
  const s = await m.run('kbars-export');
  assert.match(s.job.result.dividends.failed, /等收到新的再出/);
  assert.ok(readFileSync(join(mirror, 'manifest.json'), 'utf8').includes('2026-12-02'));
  clock.now += 10 * 60_000_000;
  assert.deepEqual((await m.tick()).job, s.job);
  await collect(m, '2026-12-17');
  await m.run('kbars-mirror', { dir: mirror });
  assert.deepEqual(inFile(mirror), ['2026-12-17']);
});

test('公告裡有半個字、日期寫到未來的：照樣出得去、拿得回來', async (t) => {
  const { clock, hub, old } = await published(t);
  const row = { venue: 'TWSE', code: '0000', day: '2026-12-17', time: '1', subject: '除息\ud842', clause: '3', text: '發放日\udfb7' };
  assert.equal(await old.storage.saveNotices('TWSE', [row], ['2026-12-17', '2999-01-01']), 1);
  assert.equal(await old.storage.saveNotices('TWSE', [row], ['2026-12-17']), 0);
  // 以前存的：主鍵是照沒換過的算的。
  const db = new DatabaseSync(join(old.dir, 'market.sqlite'));
  db.prepare("UPDATE dividend_notice SET id = 'old'").run();
  db.close();
  assert.equal((await old.run('kbars-publish')).job.result.dividends.notices, 1);
  assert.equal(await old.storage.saveNotices('TWSE', [row], ['2026-12-17']), 0, '換過主鍵之後重抓，一樣不多存');
  const next = await machine(t, clock, hub);
  const s = await next.run('kbars-restore', { repo: REPO });
  assert.deepEqual([s.job.error, s.job.result.notices, (await status(next)).uploaded, (await status(old)).uploaded], [undefined, 1, true, true]);
});
