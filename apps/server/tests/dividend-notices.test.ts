// 每天存除權息公告（docs/tasks/trade-analysis.md 第 1 段）：只增不改、重抓不多存、欄位不對不收、一張表失敗不影響另一張、
// 漏了哪幾天看得出來、log 與狀態沒有代號、舊的 market.sqlite 開得起來。
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSiteClient } from '@istock/adapter-twse-tpex';
import { localToMicros } from '@istock/sdk';
import { dividendCommands } from '../src/sources/dividends.ts';
import type { DividendStatus } from '../src/sources/dividends.ts';
import type { CommandHost } from '../src/server.ts';
import { initMarket } from '../src/storage/market-db.ts';
import { noticeSummary, saveNotices } from '../src/storage/notices-db.ts';
import { openTestStorage, tempDir } from './harness.ts';

const roc = (day: string) => `${Number(day.slice(0, 4)) - 1911}${day.slice(5, 7)}${day.slice(8, 10)}`;
const row = (day: string, code: string, payDay = '115/04/15') => ({ 發言日期: roc(day), 發言時間: '153000', 公司代號: code, SecuritiesCompanyCode: code, '主旨 ': '公告除息基準日', 符合條款: '第14款', 說明: `4.除權（息）交易日:115/03/16\n12.普通股現金股利發放日期:${payDay}` });

async function setup(t: TestContext, options: { holidays?: string[]; timeoutMs?: number; storage?: Awaited<ReturnType<typeof openTestStorage>>; dir?: string } = {}) {
  const dir = options.dir ?? tempDir(t);
  const storage = options.storage ?? await openTestStorage({ dir });
  const stops: (() => Promise<void> | void)[] = [];
  const log: string[] = [];
  const write = (...args: unknown[]) => { log.push(JSON.stringify(args)); };
  const host = { dataDir: dir, storage, log: { info: write, warn: write }, onStop(fn: () => Promise<void> | void) { stops.push(fn); } } as unknown as CommandHost;
  const clock = { now: localToMicros('TWSE', '2026-03-03', 7, 0) };
  const site = { twse: [] as unknown, tpex: [] as unknown, urls: [] as string[], hold: undefined as Promise<void> | undefined };
  const client = createSiteClient({
    now: () => clock.now / 1000, sleep: async () => {},
    fetch: async (url) => {
      site.urls.push(url);
      await site.hold;
      const body = url.includes('twse') ? site.twse : site.tpex;
      return body === 'down' ? { status: 525, text: async () => '' } : { status: 200, text: async () => (body === 'html' ? '<html>' : JSON.stringify(body)) };
    },
  });
  let fire = () => {};
  const commands = dividendCommands(host, { client, busy: async () => true /* 股利的表另外測：share-tables.test.ts */, systemNow: () => clock.now, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), setTimer: (fn, ms) => { assert.ok(ms <= 60_000, '開機後很快就看第一次'); fire = fn; return 1; }, clearTimer: () => {}, isTradingDay: (day) => (day >= '2027' ? undefined : ![0, 6].includes(new Date(day).getUTCDay()) && !options.holidays?.includes(day)) });
  const status = async () => await commands['dividend-status']!({}) as DividendStatus;
  const settle = async () => { await new Promise((r) => setTimeout(r, 30)); for (let i = 0; i < 200 && (await status()).running; i++) await new Promise((r) => setTimeout(r, 5)); return status(); };
  /** 時間到了自己看一次；回這次送了幾個請求。 */
  const tick = async (at?: number) => { if (at !== undefined) clock.now = at; const before = site.urls.length; fire(); await settle(); return site.urls.length - before; };
  const saved = () => { const db = new DatabaseSync(join(dir, 'market.sqlite'), { readOnly: true }); try { return db.prepare('SELECT venue, code, said_day, body FROM dividend_notice ORDER BY venue, code, said_day, body').all() as { venue: string; code: string; said_day: string; body: string }[]; } finally { db.close(); } };
  return { dir, storage, commands, site, clock, log, status, settle, tick, saved, stop: async () => { for (const s of stops) await s(); } };
}

test('打開之後自己抓兩張表；重抓一樣的不多存；內容改了多存一則、舊的還在', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-03-02', '0000')];
  s.site.tpex = [row('2026-03-02', '0001'), { ...row('2026-03-02', '0002'), '主旨 ': '公告新任發言人', 符合條款: '第8款', 說明: '說明' }];
  assert.equal(await s.tick(), 2);
  assert.deepEqual(s.saved().map((r) => [r.venue, r.code, r.said_day]), [['TPEX', '0001', '2026-03-02'], ['TWSE', '0000', '2026-03-02']]);
  await s.commands['dividend-sync']!({});
  await s.settle();
  assert.equal(s.saved().length, 2);
  s.site.twse = [row('2026-03-02', '0000', '115/04/20')];
  await s.commands['dividend-sync']!({});
  const status = await s.settle();
  assert.deepEqual(s.saved().filter((r) => r.venue === 'TWSE').map((r) => r.body.slice(-9)), ['115/04/15', '115/04/20']);
  assert.equal(status.total, 3);
  assert.deepEqual(status.feeds.map((f) => [f.venue, f.result, f.from, f.to, f.counts?.rows, f.counts?.payDays, f.counts?.added]), [['TWSE', 'ok', '2026-03-02', '2026-03-02', 1, 1, 1], ['TPEX', 'ok', '2026-03-02', '2026-03-02', 2, 1, 0]]);
});

const at = (h: number, m = 0, day = '2026-03-03') => localToMicros('TWSE', day, h, m);

test('多久抓一次：成功後 3 小時、失敗後 1 小時；盤中只有前一個交易日的還沒收到才抓', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-02-27', '0000')];
  s.site.tpex = [row('2026-02-27', '0001')];
  assert.equal(await s.tick(at(5, 0)), 2);
  assert.equal(await s.tick(at(7, 59)), 0);
  assert.equal(await s.tick(at(8, 0)), 2);
  assert.equal(await s.tick(at(11, 0)), 2, '盤中，昨天的還沒收到（來源還沒換）');
  s.site.twse = [row('2026-03-02', '0000')];
  s.site.tpex = [row('2026-03-02', '0001')];
  assert.equal(await s.tick(at(13, 44)), 0);
  assert.equal(await s.tick(at(14, 0)), 2);
  s.site.tpex = 'html';
  assert.equal(await s.tick(at(17, 0)), 2);
  assert.equal(await s.tick(at(17, 59)), 0);
  s.site.tpex = 'down';
  assert.equal(await s.tick(at(18, 0)), 1, '只有失敗的那一張');
  assert.equal(await s.tick(at(18, 9)), 0);
  assert.equal(await s.tick(at(18, 10)), 1, '連不上的 10 分鐘後就再試');
  s.site.twse = [row('2026-03-03', '0000')];
  assert.equal(await s.tick(at(8, 0, '2026-03-04')), 2);
  assert.equal(await s.tick(at(12, 0, '2026-03-04')), 1, '上市的昨天收到了，盤中不再抓；上櫃的還沒');
});

test('空的表不算成功：1 小時後再試，之後收得到', async (t) => {
  const s = await setup(t);
  s.site.tpex = [row('2026-03-02', '0001')];
  assert.equal(await s.tick(at(9, 0)), 2);
  assert.deepEqual((await s.status()).feeds.map((f) => [f.result, f.lastOkAt]), [['empty', undefined], ['ok', at(9, 0)]]);
  s.site.twse = [row('2026-03-02', '0000')];
  assert.equal(await s.tick(at(10, 0)), 1);
  assert.equal((await s.status()).feeds[0]!.to, '2026-03-02');
});

test('來源給過的最後一天：一張表有兩天取後面的，退回舊的也不倒退', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-03-02', '0000'), row('2026-02-27', '0001')];
  await s.tick();
  assert.deepEqual([(await s.status()).feeds[0]!.through, (await s.status()).feeds[0]!.days], ['2026-03-02', 2]);
  s.site.twse = [row('2026-02-27', '0001')];
  await s.commands['dividend-sync']!({});
  assert.equal((await s.settle()).feeds[0]!.through, '2026-03-02');
});

test('有一列的日期寫到未來：公告照存，不算收過那一天，盤中照樣等昨天的', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-02-27', '0000'), row('2026-05-01', '0001')];
  s.site.tpex = [row('2026-03-02', '0002')];
  await s.tick(at(7, 0));
  assert.deepEqual([s.saved().length, (await s.status()).feeds[0]!.to, (await s.status()).feeds[0]!.through], [3, '2026-02-27', '2026-02-27']);
  assert.equal(await s.tick(at(10, 0)), 1);
});

test('時鐘曾經跑到未來：調回來之後照樣抓', async (t) => {
  const s = await setup(t);
  s.site.twse = s.site.tpex = [row('2026-03-02', '0000')];
  await s.tick(at(7, 0, '2036-01-02'));
  assert.equal(await s.tick(at(7, 0)), 2);
  assert.equal(await s.tick(at(7, 30)), 0);
});

test('還沒有下一年的休市日表：每天都當成要有的，盤中照抓、漏了也列得出來', async (t) => {
  const s = await setup(t);
  s.site.twse = s.site.tpex = [row('2026-12-31', '0000')];
  await s.tick(at(7, 0, '2027-01-04'));
  assert.equal(await s.tick(at(10, 0, '2027-01-04')), 2);
  assert.deepEqual((await s.status()).feeds[0]!.missing, ['2027-01-01', '2027-01-02', '2027-01-03']);
});

test('進度跟著 market.sqlite：重開接著算；內容壞掉當成沒抓過；存不進去也不會每次都重抓', async (t) => {
  const s = await setup(t);
  s.site.twse = s.site.tpex = [row('2026-03-02', '0000')];
  await s.tick(at(7, 0));
  const again = await setup(t, { storage: s.storage, dir: s.dir });
  assert.equal(await again.tick(at(8, 0)), 0);
  for (const bad of ['null', '{', '3']) {
    await s.storage.setMarketMeta('dividend.notices', bad);
    const broken = await setup(t, { storage: s.storage, dir: s.dir });
    broken.site.twse = broken.site.tpex = [row('2026-03-02', '0000')];
    assert.equal((await broken.status()).total, 2, bad);
    assert.equal(await broken.tick(at(8, 0)), 2, bad);
  }
  const full = await setup(t, { dir: s.dir, storage: { ...s.storage, getMarketMeta: async () => undefined, setMarketMeta: async () => { throw new Error('disk'); } } });
  full.site.twse = full.site.tpex = [row('2026-03-02', '0000')];
  assert.equal(await full.tick(at(7, 0)), 2);
  assert.equal(await full.tick(at(7, 1)), 0);
});

test('一張表格式不對、被擋、連不上：那一張不收、寫出原因，另一張照收，原本存的不變', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-03-02', '0000')];
  s.site.tpex = [row('2026-03-02', '0001')];
  await s.tick();
  const { 說明: _, ...short } = row('2026-03-03', '0002');
  for (const [body, result] of [[[short], 'format'], ['html', 'blocked'], ['down', 'network']] as const) {
    s.clock.now += 24 * 3_600_000_000;
    s.site.twse = body;
    s.site.tpex = [row('2026-03-03', '0004')];
    await s.tick();
    const [twse, tpex] = (await s.status()).feeds;
    assert.deepEqual([twse!.result, twse!.to, tpex!.result, tpex!.to], [result, '2026-03-02', 'ok', '2026-03-03']);
    assert.ok(twse!.lastOkAt! < twse!.lastTryAt!);
  }
  assert.deepEqual(s.saved().map((r) => r.code), ['0001', '0004', '0000']);
});

test('漏掉的交易日列得出來；週末與休市日不算，沒有除權息公告的那天也算收過', async (t) => {
  const s = await setup(t, { holidays: ['2026-03-05'] });
  for (const day of ['2026-03-02', '2026-03-03', '2026-03-06', '2026-03-10']) {
    s.site.twse = [{ ...row(day, '0000'), '主旨 ': '公告新任發言人', 符合條款: '第8款', 說明: '說明' }];
    s.site.tpex = [row('2026-03-02', '0001')];
    await s.tick(localToMicros('TWSE', day, 23, 0));
  }
  const [twse, tpex] = (await s.status()).feeds;
  assert.deepEqual([twse!.days, twse!.missing], [4, ['2026-03-04', '2026-03-09']]);
  assert.deepEqual([tpex!.days, tpex!.missing], [1, ['2026-03-03', '2026-03-04', '2026-03-06', '2026-03-09']], '一直停在舊的那一天也看得出來');
  s.clock.now = localToMicros('TWSE', '2026-03-13', 6, 0);
  assert.deepEqual((await s.status()).feeds[0]!.missing, ['2026-03-04', '2026-03-09', '2026-03-11'], '到來源現在應該有的那一天為止；07:00 以前不算昨天的');
});

test('AC-T-3c 一次問整張表：網址固定、不帶代號；log 與狀態裡沒有代號與公告的內容', async (t) => {
  const s = await setup(t);
  s.site.twse = [row('2026-03-02', '0000')];
  s.site.tpex = [row('2026-03-02', '0001')];
  await s.commands['dividend-sync']!({});
  assert.deepEqual((await s.settle()).feeds.map((f) => f.result), ['ok', 'ok']);
  s.site.tpex = 'html';
  s.site.urls.length = 0;
  s.storage.saveNotices = async () => { throw new Error('0000 除息'); };
  await s.commands['dividend-sync']!({});
  await s.settle();
  assert.deepEqual([...s.site.urls].sort(), ['https://openapi.twse.com.tw/v1/opendata/t187ap04_L', 'https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap04_O']);
  const seen = s.log.join('\n') + JSON.stringify(await s.status());
  assert.ok(s.log.length >= 4);
  assert.doesNotMatch(seen, /"000[01]"|除息|115\/04\/15/);
});

test('關機與沒回應的網站：不等網站，之後不再開始；平常逾時就當連不上', async (t) => {
  const s = await setup(t);
  s.site.hold = new Promise(() => {});
  assert.deepEqual(await s.commands['dividend-sync']!({}), { result: 'started' });
  assert.deepEqual(await s.commands['dividend-sync']!({}), { result: 'busy' });
  await s.stop();
  assert.deepEqual(await s.commands['dividend-sync']!({}), { result: 'stopping' });
  assert.deepEqual((await s.status()).feeds.map((f) => f.result), [undefined, undefined], '被關機打斷的不算失敗');
  const slow = await setup(t, { timeoutMs: 20 });
  slow.site.hold = new Promise(() => {});
  await slow.tick();
  assert.deepEqual((await slow.status()).feeds.map((f) => f.result), ['network', 'network']);
});

test('關機：已經收到、正在存的那一批存完才停', async (t) => {
  const s = await setup(t);
  s.site.twse = s.site.tpex = [row('2026-03-02', '0000')];
  const save = s.storage.saveNotices;
  let saving = 0;
  s.storage.saveNotices = async (...args) => { saving++; await new Promise((r) => setTimeout(r, 40)); return save(...args); };
  await s.commands['dividend-sync']!({});
  while (saving < 2) await new Promise((r) => setTimeout(r, 1));
  await s.stop();
  assert.equal(s.saved().length, 2);
});

test('存的時候一半失敗就整批沒存；只要有一格不一樣就是另一則', () => {
  const db = new DatabaseSync(':memory:');
  initMarket(db);
  const n = { venue: 'TWSE', code: '0000', day: '2026-03-02', time: '070102', subject: '主旨', clause: '第14款', text: '說明' };
  assert.throws(() => saveNotices(db, 'TWSE', [n, { ...n, code: null as unknown as string }], ['2026-03-02'], 5));
  assert.throws(() => saveNotices(db, 'TWSE', [n], ['2026-03-02', null as unknown as string], 5));
  assert.deepEqual(noticeSummary(db), { total: 0, days: {} });
  const others = Object.keys(n).map((key) => ({ ...n, [key]: 'x' }));
  assert.equal(saveNotices(db, 'TWSE', [n, ...others, n], ['2026-03-02'], 5), 8);
  assert.equal(saveNotices(db, 'TWSE', [n], ['2026-03-02'], 9), 0);
  assert.deepEqual(db.prepare('SELECT DISTINCT seen_at FROM dividend_notice UNION ALL SELECT seen_at FROM dividend_notice_day').all().map((r) => r.seen_at), [5, 5], '第一次看到的時間不變');
  db.close();
});

test('舊的 market.sqlite 打開就有這兩張表，格式版本不變（退回舊版照樣開得起來）', () => {
  const db = new DatabaseSync(':memory:');
  initMarket(db);
  db.exec('DROP TABLE dividend_notice; DROP TABLE dividend_notice_day');
  initMarket(db);
  assert.equal((db.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '2');
  assert.equal((db.prepare('SELECT count(*) AS n FROM dividend_notice').get() as { n: number }).n, 0);
  db.close();
});
