// 帳務每天的收集（src/accounting/ 的 collector、collect、db；docs/tasks/accounting.md 第 2 段的 AC-2-1～2-9）：假時鐘、假的帳務 shioaji（虛構帳務），真的資料庫與子程序。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { confirmLines, statusLines } from '../src/accounting/collect-report.ts';
import { pastFacts } from '../src/accounting/past.ts';
import type { DelistedList } from '../src/sources/delisted.ts';
import type { CollectorServerOptions } from '../src/accounting/collector.ts';
import { alive, at, collectKit, plainKit } from './support/collect-kit.ts';
import { FAKE_PERSON } from './support/fake-accounting.ts';

const DATED = "SELECT trading_day, group_concat(query, ' ') FROM (SELECT DISTINCT trading_day, query FROM fetch WHERE account = 'sinopac-S1' AND status = 'ok' AND trading_day IS NOT NULL ORDER BY query) GROUP BY trading_day ORDER BY trading_day";
const LATE = 'SELECT DISTINCT trading_day, late FROM v_position_day ORDER BY trading_day';
const only = (type: string) => (a: Record<string, unknown>) => a.account_type === type;

test('AC-2-1 兩週：每個交易日一份，證券只在 20:00 查一次，有期貨帳戶的多跑 14:45，休市日沒有；晚上沒開的隔天早上補，開盤後才開的記成缺', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.clock.now = at('2026-12-14T14:40');
  const runs: string[] = [];
  const watch = async (from: string, to: string) => {
    s.clock.now = at(from);
    for (; s.clock.now < at(to); s.clock.now += 5 * 60_000) {
      const before = s.children.length;
      await s.tick();
      if (s.children.length > before) runs.push(new Date(s.clock.now + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' '));
    }
  };
  await watch('2026-12-14T14:40', '2026-12-17T14:00');
  // 17 日晚上沒開，隔天 08:00 打開：補得到庫存與已實現。21 日晚上沒開，隔天 10:00 才打開：庫存也沒有了。
  await watch('2026-12-18T08:00', '2026-12-21T16:00');
  await watch('2026-12-22T10:00', '2026-12-26T00:00');
  assert.deepEqual(runs, [
    '12-14 20:00', '12-15 14:45', '12-15 20:00', '12-16 14:45', '12-16 20:00', '12-18 08:00', '12-18 14:45', '12-18 20:00', '12-21 14:45',
    '12-22 14:45', '12-22 20:00', '12-23 14:45', '12-23 20:00', '12-24 14:45', '12-24 20:00',
  ], '第一天 14:45 還不知道有期貨帳戶；12-19、12-20 週末與 12-25 休市沒有');
  const all = ['balance', 'positions', 'settlements'].join(' ');
  assert.deepEqual(s.query(DATED), [`2026-12-14 ${all}`, `2026-12-15 ${all}`, `2026-12-16 ${all}`, '2026-12-17 positions', `2026-12-18 ${all}`, `2026-12-22 ${all}`, `2026-12-23 ${all}`, `2026-12-24 ${all}`]);
  assert.deepEqual(s.query(LATE).filter((r) => r.endsWith(' 1')), ['2026-12-17 1']);
  assert.deepEqual(s.query("SELECT DISTINCT trading_day FROM fetch WHERE account = 'sinopac-F1' AND query = 'positions' ORDER BY 1"), ['2026-12-15', '2026-12-16', '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']);
  assert.deepEqual(s.query("SELECT COUNT(*), MIN(day), MAX(day) FROM covered_day WHERE what = 'realized' AND state = 'ok' AND day >= '2026-12-14'"), ['11 2026-12-14 2026-12-24'], '已實現每一天都補齊了');
  const status = await s.status();
  const stock = status.accounts.find((a) => a.alias === 'sinopac-S1')!;
  const missed = ['balance', 'settlements'].map((kind) => ({ kind, reason: 'notRun' }));
  assert.deepEqual(stock.missing, [{ day: '2026-12-21', kinds: [...missed, { kind: 'positions', reason: 'notRun' }] }, { day: '2026-12-17', kinds: missed }]);
  assert.deepEqual(status.accounts.find((a) => a.type === 'F')!.missing.map((m) => m.day), ['2026-12-17']);
  assert.equal(status.next, at('2026-12-28T20:00'));
  assert.match(statusLines(status).join('\n'), /缺 2 天：\n {4}2026-12-21：餘額（沒有查（伺服器沒開，或開關關著））/);
});

test('AC-2-1 沒有期貨帳戶的只跑 20:00；已經有的那天，隔天早上再查不會被蓋掉', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-15T14:40');
  await s.until('2026-12-16T21:00');
  assert.equal(s.children.length, 2);
  await s.until('2026-12-17T08:44');
  assert.equal(s.children.length, 2, '都有了，早上不查');
  assert.deepEqual(s.query(LATE), ['2026-12-15 0', '2026-12-16 0']);
});

test('AC-2-2 往回補到一半結束，重開後接著補；補完再跑一次，整理層不變；明細齊的不重查', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-12-28T20:00');
  // 補到 2025-08 時 shioaji 不回了：這一次停下來。
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === '2025-08-01') { s.fake.hang.add(path); s.fake.drop(); } return undefined; };
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok');
  const first = (await s.status()).accounts[0]!;
  assert.deepEqual([first.realized?.from, first.backfill, (await s.status()).backfillError], ['2025-09-01', 'more', 'timeout']);
  s.fake.override = undefined;
  s.fake.hang.clear();
  await s.restart();
  const from = s.fake.requests.length;
  await s.tick();
  assert.equal(s.asked(from).length, 0, '剛失敗，等 20 分鐘');
  s.clock.now += 21 * 60_000;
  await s.tick();
  const asked = s.asked(from);
  assert.deepEqual([asked[0]!.what, asked[0]!.begin_date, asked[0]!.end_date], ['profit_loss', '2025-08-01', '2025-08-31']);
  assert.ok(asked.every((a) => !String(a.what).startsWith('position') && a.what !== 'account_balance'), '每天的已經有了，不重查');
  const done = (await s.status()).accounts[0]!;
  assert.deepEqual([done.realized?.from, done.backfill], ['2024-12-01', 'done']);
  const dump = () => s.query('SELECT * FROM realized ORDER BY 1').concat(s.query('SELECT * FROM trade ORDER BY 1'), s.query('SELECT * FROM closed_lot ORDER BY 1, 2'));
  const before = dump();
  assert.equal(before.length, 4 + 4 + s.query('SELECT 1 FROM trade').length);
  const next = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.deepEqual(dump(), before);
  assert.deepEqual(s.asked(next).map((a) => a.what).filter((w) => w.startsWith('profit')), ['profit_loss'], '只重查最近 10 個交易日的清單，齊的明細不查');
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'realized' AND purpose = 'backfill' AND day_from = '2025-08-01'")[0], '1');
});

test('AC-2-2 以前空了兩年就說補完的：更新後自己從停的地方往前補，隔好幾年的也找得到，不用下指令', async (t) => {
  const s = await collectKit(t, { backfillYears: undefined });
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  const old = s.fake.closed.at(-1)!;
  s.fake.closed = [...s.fake.closed, [{ ...old[0], date: '2013-03-04' }, old[1].map((lot) => ({ ...lot, date: '2013-03-02' }))]];
  await s.on();
  // 舊版停在 2022-12，記成補完了。
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.begin_date) < '2022-12-01') throw 500; return undefined; };
  await s.tick();
  const state = JSON.parse(readFileSync(s.stateFile, 'utf8')) as { tried: Record<string, unknown> };
  state.tried['2026-12-28/backfill'] = { n: 1, nextAt: s.clock.now, reason: 'done' };
  writeFileSync(s.stateFile, JSON.stringify(state));
  await s.restart();
  s.fake.override = undefined;
  let account = (await s.status()).accounts[0]!;
  assert.deepEqual([account.realized?.from, account.backfill, account.firstCloseYear], ['2022-12-01', 'more', '2024']);
  const from = s.fake.requests.length;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  const asked = s.asked(from);
  const months = asked.filter((a) => a.what === 'profit_loss' && String(a.begin_date) < '2026-01-01').map((a) => String(a.begin_date).slice(0, 7));
  assert.deepEqual([months[0], months.at(-1), months.length], ['2022-11', '2011-12', 132], '每個月一次，查過的不重查');
  assert.ok(asked.findIndex((a) => a.what === 'account_balance') < asked.findIndex((a) => a.begin_date === '2022-11-01'), '每天的先存完');
  account = (await s.status()).accounts[0]!;
  assert.deepEqual([account.realized?.from, account.backfill, account.firstCloseYear], ['2011-12-01', 'done', '2013']);
  assert.deepEqual(s.query("SELECT lots_complete FROM realized WHERE close_day = '2013-03-04'"), ['1']);
  const text = statusLines(await s.status()).join('\n');
  assert.match(text, /往回補：補完了（往前 15 年，到 2011 年）｜查得到的最早平倉在 2013 年\n/);
});

test('AC-2-3 給了別筆的明細：整輪作廢重來，不存；一直一樣地對不上就照存、列成對不上', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  let times = 0;
  // 第一輪的第一筆明細給成第二檔的。
  s.fake.override = (path, b) => (path.endsWith('/position_detail') && b.detail_id === 0 && ++times === 1 ? [{ date: '2026-11-03', code: '8802', quantity: 300, price: 123.5, dseq: 'X', direction: 'Buy', cond: 'Cash' }] : undefined);
  await s.tick();
  assert.equal(times, 3, '第 2 輪換第 4 檔對不上（沒有明細）、和第 1 輪不一樣，第 3 輪還是一樣才照存');
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'positions'"), ['1'], '作廢的那幾輪沒有存');
  assert.deepEqual(s.query("SELECT symbol, quantity FROM v_open_lot WHERE symbol = '8801' ORDER BY quantity"), ['8801 26000', '8801 31000']);
  assert.deepEqual(s.query("SELECT what, symbol, reason FROM v_check_item WHERE what = 'position_lots'"), ['position_lots 8803 quantity']);
  assert.deepEqual((await s.status()).accounts[0]!.kinds.find((k) => k.kind === 'positions'), { kind: 'positions', days: 1, last: '2026-12-28' }, '查到了、只是對不上：不再一直重試');
});

test('AC-2-3 清單逾時、途中 shioaji 結束：這一次停下來，重新登入後從清單重查，明細不會掛錯', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.hang.add('/api/v1/portfolio/position_unit');
  await s.tick();
  let status = await s.status();
  assert.equal(status.last?.reason, 'timeout');
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => `${k.kind} ${k.days}`), ['balance 1', 'settlements 1', 'positions 0'], '補不回來的先查，已經存好了');
  assert.equal(status.next, at('2026-12-28T20:05'));
  s.fake.hang.clear();
  s.fake.override = (path, b) => { if (path.endsWith('/position_detail') && b.detail_id === 1) { for (const c of s.children) c.kill('SIGKILL'); s.fake.hang.add(path); } return undefined; };
  s.clock.now = at('2026-12-28T20:05');
  await s.tick();
  status = await s.status();
  assert.ok(['ended', 'timeout'].includes(status.last!.reason), status.last!.reason);
  assert.equal(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'positions'")[0], '0', '查到一半的那一輪不存');
  s.fake.override = undefined;
  s.fake.hang.clear();
  const from = s.fake.requests.length;
  s.clock.now = at('2026-12-28T20:15');
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok');
  assert.deepEqual(s.asked(from).slice(0, 2).map((a) => a.what), ['position_unit', 'position_detail'], '餘額與交割款不重查');
  assert.equal(s.query('SELECT COUNT(*) FROM open_lot')[0], '5');
});

test('AC-2-4 不擠掉看盤：連線快滿了就等、不算失敗；和探針共用一把鎖；行情被券商限流時才跟著停', async (t) => {
  let limited = false;
  const s = await collectKit(t, { marketLimited: () => limited });
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.links.count = () => 4;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'connections']);
  s.links.count = () => 3;
  s.clock.now += 60_000;
  await s.tick();
  assert.equal(s.children.length, 0, '5 分鐘後才再看');
  s.clock.now += 5 * 60_000;
  s.gate.holder = 'probe';
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'probe']);
  delete s.gate.holder;
  limited = true;
  s.clock.now += 2 * 60_000;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'marketLimited']);
  limited = false;
  // 問不到連線數的時候照跑（回報的數字本來就可能少算）。
  s.links.count = () => undefined;
  s.clock.now += 6 * 60_000;
  await s.tick();
  const status = await s.status();
  assert.deepEqual([s.children.length, status.waiting, status.last?.reason], [1, undefined, 'ok']);
  assert.equal(s.gate.holder, undefined, '跑完放開');
});

test('AC-2-3 明細寫的是融資、清單寫的是現股：也算對不上，整輪重來；一直一樣才照存', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.closed = s.fake.closed.slice(0, 1);
  await s.on();
  const wrong = [{ ...s.fake.closed[0]![1][0], cond: 'MarginTrading' }];
  let times = 0;
  s.fake.override = (path) => (path.endsWith('/profit_loss_detail') && ++times === 1 ? wrong : undefined);
  await s.tick();
  assert.equal(times, 2);
  assert.deepEqual(s.query('SELECT lots_complete FROM realized'), ['1'], '第一輪的沒有存');
  assert.deepEqual((await s.status()).accounts[0]!.clues.filter((c) => c.what === 'realized_lots'), []);
});

test('AC-2-7 明細的價格看不懂：狀態寫是沒寫還是負的、有沒有寫成本，不印金額', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.closed = [[s.fake.closed[0]![0], [{ ...s.fake.closed[0]![1][0], price: -7654.5, cost: 1234 }]]];
  await s.on();
  await s.tick();
  const text = statusLines(await s.status()).join('\n');
  assert.match(text, /平倉的明細（看不懂 price）1：現股 1、明細的價格是負的 1、有寫成本 1、整份都是 1/);
  assert.doesNotMatch(text, /7654|1234/);
});

test('AC-2-3 明細一直是別種東西：補明細時再查一次；兩次都一樣就不再查，狀態寫是哪一種情況', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.closed = s.fake.closed.slice(0, 1);
  await s.on();
  const { closed } = s.fake;
  // 一直一樣地對不上：這一次就照存。
  s.fake.closed = [[closed[0]![0], [{ ...closed[0]![1][0], cond: 'MarginTrading' }]]];
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.begin_date) < '2026-12-01') throw 500; return undefined; };
  await s.tick();
  const details = () => s.asked().filter((a) => a.what === 'profit_loss_detail').length;
  const text = async () => statusLines(await s.status()).join('\n');
  assert.equal(details(), 4, '收集時兩輪，補明細時再兩輪');
  assert.match(await text(), /平倉的明細（明細是別種東西）1：清單寫現股、明細寫融資 1、整份都是 1、股數一樣 1、建立時有繳稅 1、查過兩次以上 1/);
  await s.until('2026-12-28T23:59');
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(details(), 4, '隔天重查最近 10 天的清單，也不再查這一筆的明細');
  assert.doesNotMatch(await text(), /8801|57,?000|550,?806/);
});

test('AC-2-4 收集途中看盤斷線：馬上停下來登出、狀態寫出來，至少 15 分鐘後再試，存好的不重查；登出之後才斷的只記下來', async (t) => {
  let after = 0;
  const s = await collectKit(t, { sleep: async (ms) => { if (ms === 30_000) s.links.drops += after; } });
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.links.drops = 3; // 收集以前斷過的不算
  await s.on();
  s.fake.override = (path) => { if (path.endsWith('/position_detail')) s.links.drops = 4; return undefined; };
  await s.tick();
  let status = await s.status();
  assert.deepEqual([s.asked().map((a) => a.what), status.last?.reason, status.last?.marketDrops], [['account_balance', 'settlements', 'position_unit', 'position_detail'], 'marketDropped', 1]);
  assert.equal(s.children.length, 1);
  assert.ok(!alive(s.children[0]!), '登出了');
  assert.equal(status.next, at('2026-12-28T20:15'));
  assert.match(statusLines(status).join('\n'), /看盤那邊斷線，先停下來登出.*看盤斷線 1 次/);
  s.fake.override = undefined;
  const from = s.asked().length;
  await s.until('2026-12-28T20:15');
  assert.equal(s.children.length, 1);
  after = 2;
  await s.tick();
  status = await s.status();
  assert.deepEqual([status.last?.reason, status.last?.marketDrops], ['ok', 2]);
  assert.deepEqual(s.asked().slice(from).slice(0, 2).map((a) => a.what), ['position_unit', 'position_detail'], '餘額與交割款不重查');
  assert.deepEqual(s.query(DATED), ['2026-12-28 balance positions settlements']);
});

test('AC-2-4 往回補的時候看盤斷線：每天的那一份算成功，往回補 20 分鐘後接著', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && b.begin_date === '2026-10-01') s.links.drops = 1; return undefined; };
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.last?.reason, status.last?.marketDrops, status.backfillError], ['ok', 1, 'marketDropped']);
  const from = s.asked().length;
  s.fake.override = undefined;
  await s.until('2026-12-28T20:20');
  assert.equal(s.asked().length, from);
  await s.tick();
  assert.equal(s.asked()[from]!.begin_date, '2026-10-01');
  assert.equal((await s.status()).accounts[0]!.backfill, 'done');
});

test('AC-2-4 每次登入都把看盤擠斷：每個帳戶的餘額、交割款先存好才停；同一晚 3 次就不再登入，隔天晚上才再試', async (t) => {
  const s = await collectKit(t);
  await s.on();
  s.onSpawn = () => { s.links.drops++; };
  const runs: string[] = [];
  const watch = async (to: string) => { for (; s.clock.now < at(to); s.clock.now += 30_000) { const n = s.children.length; await s.tick(); if (s.children.length > n) runs.push(new Date(s.clock.now + 8 * 3_600_000).toISOString().slice(11, 16)); } };
  await watch('2026-12-28T20:14');
  const { accounts } = await s.status();
  assert.deepEqual(accounts.filter((a) => a.type !== 'F').map((a) => a.kinds.filter((k) => k.kind !== 'positions').map((k) => k.days)), [[1, 1], [1, 1]]);
  assert.ok(s.asked().every((a) => ['account_balance', 'settlements'].includes(a.what)), '別種的還沒查就停了');
  assert.equal((await s.status()).next, at('2026-12-28T20:15'));
  await s.restart();
  await watch('2026-12-28T23:00');
  assert.equal(runs.length, 3);
  assert.equal(runs[0], '20:00');
  assert.ok(runs[1]! >= '20:15' && runs[2]! >= '20:30', runs.join());
  assert.equal((await s.status()).next, at('2026-12-29T20:00'));
  assert.match(statusLines(await s.status()).join('\n'), /收集時看盤一直斷線，這一晚不再查/);
  assert.deepEqual((await s.status()).accounts.filter((a) => a.type !== 'F').map((a) => a.kinds.find((k) => k.kind === 'positions')!.days), [1, 1], '第 2 次斷線時庫存也先存好：這一晚不會再查了');
  s.clock.now = at('2026-12-29T00:00');
  await watch('2026-12-29T00:05');
  s.clock.now = at('2026-12-29T07:00');
  await watch('2026-12-29T07:05');
  assert.equal(runs.length, 3, '隔天早上也算同一晚');
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'marketDropped');
  s.onSpawn = undefined;
  s.clock.now = at('2026-12-29T20:16');
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'ok', '新的一晚重新數');
});

test('AC-2-4 往回補沒補完的晚上看盤斷線：每天的、往回補、跨午夜，都要等 15 分鐘', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path, b) => { if (path.endsWith('/profit_loss') && String(b.begin_date) < '2026-12-01') throw 500; return undefined; };
  await s.tick();
  assert.equal((await s.status()).accounts[0]!.backfill, 'more');
  s.fake.override = undefined;
  s.clock.now = at('2026-12-29T23:58');
  const n = s.children.length;
  s.onSpawn = () => { s.links.drops++; };
  await s.tick();
  assert.equal(s.children.length, n + 1);
  for (; s.clock.now < at('2026-12-30T00:13'); s.clock.now += 30_000) await s.tick();
  assert.equal(s.children.length, n + 1);
  await s.tick();
  assert.equal(s.children.length, n + 2);
});

test('AC-2-4 看盤沒連上就先等，最晚等到 23:00：再等當天的就存不到了', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.links.connected = false;
  await s.on();
  await s.until('2026-12-28T22:55');
  await s.tick();
  const status = await s.status();
  assert.deepEqual([s.children.length, status.waiting], [0, 'market']);
  assert.match(statusLines(status).join('\n'), /看盤那邊還沒連上，等它先接好/);
  await s.until('2026-12-28T23:01', 1);
  assert.deepEqual([s.children.length, (await s.status()).last?.reason], [1, 'ok']);
  // 接上了就不用等。
  s.links.connected = true;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal(s.children.length, 2);
});

test('AC-2-4 期貨帳戶 14:45 那一段每次都把看盤擠斷：保證金與庫存照樣存得到', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick(); // 晚上登入過，才知道有期貨帳戶
  s.onSpawn = () => { s.links.drops++; };
  s.clock.now = at('2026-12-29T14:45');
  await s.tick();
  assert.deepEqual(s.query("SELECT DISTINCT query FROM fetch WHERE account_type = 'futures' AND trading_day = '2026-12-29' AND status = 'ok' ORDER BY query"), ['margin', 'positions']);
  assert.ok(Number(s.query("SELECT COUNT(*) FROM fetch d JOIN fetch p ON p.id = d.parent_fetch WHERE d.query = 'position_lots' AND p.account_type = 'futures' AND p.trading_day = '2026-12-29'")[0]) > 0);
  assert.equal((await s.status()).last?.marketDrops, 1);
});

test('AC-2-4 為了可疑再查而登入、還沒查就斷線：不用掉再查的次數；資料庫出錯時斷的也要等 15 分鐘', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  s.fake.closed = s.fake.closed.slice(1);
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  assert.equal((await s.status()).accounts[0]!.suspicious, 1);
  s.onSpawn = () => { s.links.drops++; };
  await s.until('2026-12-29T20:40');
  s.onSpawn = undefined;
  await s.until('2026-12-29T21:30');
  assert.equal((await s.status()).accounts[0]!.suspicious, 0);

  const b = await collectKit(t);
  b.fake.accounts = b.fake.accounts.filter(only('S'));
  await b.on();
  b.onSpawn = () => { b.links.drops++; };
  const set = b.vault.set.bind(b.vault);
  b.vault.set = async (name, value) => { if (name === 'sinopac-accounting.database') throw new Error('vault'); await set(name, value); };
  await b.tick();
  b.vault.set = set;
  assert.deepEqual([b.children.length, (await b.status()).last?.reason], [1, 'error']);
  await b.until('2026-12-28T20:15');
  assert.equal(b.children.length, 1);
});

test('AC-2-4 問連線數的時候看盤斷了：不登入；卡住過的那一種，還沒查就因為斷線停下來，下次照樣排最後', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.links.count = () => { s.links.connected = false; return 1; };
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).waiting], [0, 'market']);
  s.links.count = () => 1;
  s.links.connected = true;
  const stalled = () => (JSON.parse(readFileSync(s.stateFile, 'utf8')) as { stalled: string[] }).stalled;
  writeFileSync(s.stateFile, JSON.stringify({ ...JSON.parse(readFileSync(s.stateFile, 'utf8')) as object, stalled: ['sinopac-S1/positions'] }));
  await s.restart();
  s.fake.override = (path) => { if (path.endsWith('/profit_loss')) s.links.drops = 1; return undefined; };
  s.clock.now += 60_000;
  await s.tick();
  assert.equal((await s.status()).last?.reason, 'marketDropped');
  assert.deepEqual(stalled(), ['sinopac-S1/positions']);
});

test('AC-2-3 同一種的不同寫法（現股與餘額交割）不算對不上，不會每晚查兩輪', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.closed = s.fake.closed.slice(0, 1);
  s.fake.closed = [[s.fake.closed[0]![0], [{ ...s.fake.closed[0]![1][0], cond: 'Netting' }]]];
  await s.on();
  await s.tick();
  assert.equal(s.asked().filter((a) => a.what === 'profit_loss_detail').length, 1);
  assert.deepEqual(s.query('SELECT lots_complete FROM realized'), ['1']);
});

test('AC-2-4 伺服器停頓：狀態寫停在開程式、查詢還是關掉的時候，最久的是哪一次；以前存的照樣看得懂', async (t) => {
  const block = (ms: number) => { for (const until = performance.now() + ms; performance.now() < until;); };
  const s = await collectKit(t);
  const platform = s.options.session!.platform!;
  s.options.session!.platform = { ...platform, kill: (pid) => { block(400); process.kill(pid, 'SIGKILL'); } };
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.closed = [];
  await s.on();
  s.fake.override = (path) => { if (path.endsWith('/settlements')) block(400); return undefined; };
  s.onSpawn = () => block(1_500);
  await s.tick();
  const { last } = await s.status();
  const { spawn, query, close } = last!.pauses!.long;
  assert.ok(spawn! >= 1 && query! >= 1 && close! >= 1 && last!.pauses!.max >= 1_400, JSON.stringify(last!.pauses));
  // 慢的機器上準備資料夾可能更久：那時最久的就不是開程式。
  if (last!.pauses!.max < 1_700) assert.equal(last!.pauses!.at, 'spawn');
  assert.match(statusLines(await s.status()).join('\n'), /伺服器最久停頓 \d+ 毫秒（.+?時）；超過 200 毫秒的：.*開程式時 \d+ 次、.*查詢時 \d+ 次、關掉時 \d+ 次/);
  const old = await s.status();
  old.last!.pauses = JSON.parse('{"max":1500,"long":{"open":1}}');
  assert.match(statusLines(old).join('\n'), /伺服器最久停頓 1500 毫秒；超過 200 毫秒的：啟動時 1 次/);
});

test('AC-2-4 帳務被限流（429）：今天不再查，過了午夜才補', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.fail.set('/api/v1/portfolio/position_unit', { status: 429, times: 1 });
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.last?.reason, status.limited], ['limited', true]);
  await s.until('2026-12-29T00:00');
  assert.equal(s.children.length, 1);
  await s.tick();
  assert.equal(s.children.length, 2);
  assert.deepEqual(s.query(LATE), ['2026-12-28 1']);
});

test('AC-2-5 log、狀態、留下的檔裡沒有帳號、姓名、代號、金額、股數；資料庫裡沒有真的帳號與姓名', async (t) => {
  const s = await collectKit(t);
  await s.on();
  // 有查成功的，也有失敗的（回應的錯誤訊息裡帶著帳號與金額）。
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500, times: 2 });
  await s.tick();
  s.clock.now = at('2026-12-28T20:06');
  await s.tick();
  const status = await s.status();
  const text = [s.logs.join('\n'), JSON.stringify(status), statusLines(status).join('\n'), s.files(s.shioajiDir)].join('\n');
  const names = [...s.fake.sent].filter((v) => v.length >= 3);
  assert.ok(names.includes('7654321') && names.includes(FAKE_PERSON.username) && names.includes('57000') && names.includes('8801'));
  // 日期與時間、停頓與登出花多久、檔多大不算：每次跑都不一樣，會剛好和虛構的金額撞上（Windows 的 CI 撞過）。
  const plain = text.replace(/20\d\d-\d\d-\d\d(\/\w+)?/g, '').replace(/"(at|next|lastAt|nextAt|max|bytes|ms|pauseMs|seconds)":\d+/g, '').replace(/\d\d:\d\d|停頓 \d+ 毫秒/g, '');
  assert.deepEqual(names.filter((v) => plain.includes(v)), []);
  assert.ok(!existsSync(`${s.shioajiDir}/logs`) && !existsSync(`${s.shioajiDir}/home`) && !existsSync(`${s.shioajiDir}/work`), '它的檔刪掉了');
  const stored = s.files(`${s.dataDir}/accounting`);
  for (const secret of ['7654321', '7650987', '7651234', FAKE_PERSON.person_id, FAKE_PERSON.username, s.fake.key, s.fake.secret]) assert.ok(!stored.includes(secret), '資料庫與設定裡沒有');
  assert.ok(s.query("SELECT json FROM raw_row WHERE json LIKE '%acc_balance%'")[0]!.includes('1234567'), '原始層本來就要有金額');
});

test('AC-2-5 回應裡的帳號換不乾淨：那一種整次不存，別種照存，狀態寫原因', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  s.fake.clean = false;
  await s.on();
  await s.tick();
  const status = await s.status();
  assert.equal(status.last?.reason, 'some');
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [0, 1, 1]);
  assert.equal(s.query("SELECT status, error FROM fetch WHERE query = 'balance'")[0], 'rejected identity');
  s.clock.now = at('2026-12-29T10:00');
  assert.deepEqual((await s.status()).accounts[0]!.missing, [{ day: '2026-12-28', kinds: [{ kind: 'balance', reason: 'identity' }] }]);
});

test('AC-2-6 刪除：要再確認一次；帳務的檔、設定、備份與 shioaji 的資料夾都沒了，對照也清掉；再打開從頭來', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  await assert.rejects(s.call('accounting-delete'), /再輸入一次/);
  s.gate.holder = 'probe';
  await assert.rejects(s.call('accounting-delete', { sure: true }), /accounting-probe 還在跑/);
  delete s.gate.holder;
  assert.ok(existsSync(s.dbFile));
  assert.deepEqual(await s.call('accounting-delete', { sure: true }), { removed: true });
  assert.deepEqual(readdirSync(s.dataDir), []);
  assert.ok(!s.vault.values().some((v) => v.includes('7654321')));
  const status = await s.status();
  assert.deepEqual([status.on, status.accounts, status.last, status.prices], [false, [], undefined, undefined]);
  s.install();
  await s.on();
  await s.tick();
  assert.deepEqual((await s.status()).accounts.map((a) => a.alias), ['sinopac-F1', 'sinopac-H1', 'sinopac-S1']);
});

test('AC-2-7 券商改了欄位：原文照存（餘額隔天就沒了）、狀態寫是哪個欄位、整理層不採用看不懂的；改回來就不再列', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.override = (path) => (path.endsWith('/account_balance') ? { balance_total: 1_234_567, date: '2026-12-28', errmsg: '' }
    : path.endsWith('/profit_loss') ? [{ id: 0, code: '8801', quantity: '五萬', price: 60, date: '2026-12-28', dseq: 'B8001', pnl: 5, pr_ratio: 0, pnl_pct: 0, cond: 'Cash', seqno: '' }] : undefined);
  await s.tick();
  let status = await s.status();
  assert.deepEqual(status.changes, [{ type: 'S', kind: 'balance', field: 'acc_balance', day: '2026-12-28' }, { type: 'S', kind: 'realized', field: 'quantity', day: '2026-12-28' }]);
  assert.ok(s.query("SELECT json FROM raw_row WHERE json LIKE '%balance_total%'")[0]!.includes('1234567'));
  assert.deepEqual(status.accounts[0]!.kinds.map((k) => k.days), [1, 1, 1]);
  assert.equal(s.query('SELECT COUNT(*) FROM realized')[0], '0');
  assert.match(statusLines(status).join('\n'), /證券的餘額：acc_balance（2026-12-28 起）/);
  s.fake.override = undefined;
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  status = await s.status();
  assert.deepEqual(status.changes, []);
  assert.ok(Number(s.query('SELECT COUNT(*) FROM realized')[0]) > 0);
});

test('AC-2-8 資料庫搬到別台：開關是關的；打開了也不收集，確認代稱對到哪個帳戶之後才開始', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  // 換一台：設定與保管處的對照都沒有，只有資料庫。
  const { rmSync } = await import('node:fs');
  rmSync(s.stateFile);
  const { createMemoryVault } = await import('../src/vault/vault.ts');
  const vault = createMemoryVault();
  for (const name of s.vault.names().filter((n) => !n.includes('account-'))) await vault.set(name, s.vault.get(name)!);
  await s.restart({ vault: () => vault });
  assert.equal((await s.status()).on, false);
  s.clock.now = at('2026-12-29T20:00');
  await s.on();
  const before = s.children.length;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).confirm], [before, ['sinopac-F1', 'sinopac-H1', 'sinopac-S1']]);
  const confirm = (args: Record<string, unknown>) => s.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  s.links.count = () => 4;
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  assert.deepEqual([c.error, c.choices, s.children.length], ['connections', [], before], '連線快滿了也不登入');
  s.links.count = () => 1;
  s.gate.holder = 'probe';
  await assert.rejects(confirm({ action: 'start' }), /正在用/);
  delete s.gate.holder;
  c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  assert.deepEqual(c.choices, [{ n: 1, type: 'S', tail: '21' }, { n: 2, type: 'F', tail: '87' }, { n: 3, type: 'H', tail: '34' }]);
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 2, 'sinopac-F1': 1, 'sinopac-H1': 3 } }), /種類要一樣/);
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 1 } }), /選的帳戶不對/);
  assert.equal(vault.names().some((n) => n.includes('account-')), false, '選錯的一個都沒存');
  s.clock.now += 11 * 60_000;
  await assert.rejects(confirm({ action: 'accept', choose: { 'sinopac-S1': 1, 'sinopac-F1': 2, 'sinopac-H1': 3 } }), /過期/);
  c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  // 這台沒有複委託的那個帳戶。
  s.fake.accounts = s.fake.accounts.filter((a) => a.account_type !== 'H');
  c = await confirm({ action: 'accept', choose: { 'sinopac-S1': 1, 'sinopac-F1': 2, 'sinopac-H1': 0 } });
  assert.deepEqual(c.mapped, [{ alias: 'sinopac-F1', type: 'F', tail: '87' }, { alias: 'sinopac-H1', type: 'H', tail: undefined }, { alias: 'sinopac-S1', type: 'S', tail: '21' }]);
  await s.idle();
  assert.deepEqual(s.query("SELECT DISTINCT account FROM fetch WHERE trading_day = '2026-12-29'"), ['sinopac-S1']);
  assert.ok(!s.logs.join('\n').includes('"21"'));
});

test('AC-2-8 換成別人的金鑰：登入後一個認得的帳戶都沒有，不收集，等確認', async (t) => {
  const s = await collectKit(t);
  await s.on();
  await s.tick();
  const rows = s.query('SELECT COUNT(*) FROM fetch')[0];
  s.fake.accounts = [{ account_type: 'S', broker_id: '9X9Z', account_id: '7659999', signed: true, ...FAKE_PERSON }];
  s.clock.now = at('2026-12-29T20:00');
  await s.tick();
  const status = await s.status();
  assert.deepEqual([status.last?.reason, status.other], ['otherAccounts', true]);
  assert.equal(s.query('SELECT COUNT(*) FROM fetch')[0], rows);
  const before = s.children.length;
  await s.until('2026-12-29T23:00');
  assert.equal(s.children.length, before, '不會一直登入');
});

test('AC-2-9 晚上才恢復：馬上補查全部；停超過 10 個交易日：已實現從最後一個查過的日子接起，沒有洞', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.clock.now = at('2026-10-08T20:00');
  await s.tick();
  // 停到 12-28 晚上 22:10。
  await s.restart();
  s.clock.now = at('2026-12-28T22:10');
  const from = s.fake.requests.length;
  await s.tick();
  const asked = s.asked(from);
  assert.deepEqual(asked.filter((a) => a.what === 'profit_loss').map((a) => `${a.begin_date}~${a.end_date}`), ['2026-10-09~2026-10-31', '2026-11-01~2026-11-30', '2026-12-01~2026-12-28']);
  assert.deepEqual(s.query("SELECT COUNT(*), MIN(day), MAX(day) FROM covered_day WHERE what = 'realized' AND state = 'ok' AND day > '2026-10-08'"), ['81 2026-10-09 2026-12-28']);
  assert.deepEqual(s.query(DATED).at(-1), '2026-12-28 balance positions settlements');
  const stock = (await s.status()).accounts[0]!;
  assert.deepEqual([stock.missingDays > 40, stock.missing.length, stock.missing[0]!.day], [true, 20, '2026-12-24']);
});

test('AC-2-9 查詢失敗：當晚隔 5、10、20、40、60 分鐘再試，隔天早上再試；只補缺的那一種，狀態寫哪一種、為什麼', async (t) => {
  const s = await collectKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  s.fake.fail.set('/api/v1/portfolio/settlements', { status: 500 });
  s.fake.fail.set('/api/v1/portfolio/position_unit', { status: 503 });
  const runs: string[] = [];
  const watch = async (to: string) => { for (; s.clock.now < at(to); s.clock.now += 60_000) { const n = s.children.length; await s.tick(); if (s.children.length > n) runs.push(new Date(s.clock.now + 8 * 3_600_000).toISOString().slice(11, 16)); } };
  await watch('2026-12-28T20:30');
  assert.deepEqual((await s.status()).accounts[0]!.missing, [], '還在補的不算缺');
  await watch('2026-12-29T00:00');
  assert.deepEqual(runs, ['20:00', '20:05', '20:15', '20:35', '21:15', '22:15']);
  assert.deepEqual(s.query("SELECT COUNT(*) FROM fetch WHERE query = 'balance'"), ['1'], '查到的不重查');
  await watch('2026-12-29T08:00');
  assert.deepEqual(runs.slice(6), ['00:00', '07:00', '07:30']);
  s.fake.fail.clear();
  await watch('2026-12-29T10:00');
  assert.equal(runs.length, 9, '次數用完了');
  const [account] = (await s.status()).accounts;
  assert.deepEqual(account!.missing, [{ day: '2026-12-28', kinds: [{ kind: 'settlements', reason: 'http-500' }, { kind: 'positions', reason: 'http-503' }] }]);
  assert.match(statusLines(await s.status()).join('\n'), /交割款（券商回 HTTP 500）、庫存（券商回 HTTP 503）/);
});

test('AC-2-4 重算與寫入在另一個執行緒：等它的時候伺服器照樣做別的事', async (t) => {
  const s = await collectKit(t);
  const { openAccountingDb } = await import('../src/accounting/db.ts');
  mkdirSync(`${s.dataDir}/accounting`);
  const db = await openAccountingDb(s.dbFile, () => {});
  // 別的連線先佔住寫入：重算一定做不完，直到這邊轉過幾輪才放開。在同一個執行緒做的話，會卡在等鎖、逾時丟錯。
  const other = new DatabaseSync(s.dbFile);
  other.exec('BEGIN IMMEDIATE');
  let done = false;
  const rebuilt = db.call('rebuild', undefined).then(() => { done = true; });
  try {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(done, false);
  } finally {
    other.exec('ROLLBACK');
    other.close();
    await rebuilt;
    // 這裡就關：Windows 上檔案開著，測試台刪不掉資料夾。
    await db.close();
  }
});

/** 另一個人的證券帳戶。 */
const OTHER = { account_type: 'S', broker_id: '9X9Z', account_id: '7659999', signed: true, ...FAKE_PERSON };

test('AC-2-8 這台有自己的對照，資料庫檔卻換成別台的：全部重新確認；確認之後是同一份就不再問', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const [mine, theirs] = [await plainKit(t), await plainKit(t)];
  for (const s of [mine, theirs]) s.fake.accounts = [s.fake.accounts[0]!];
  theirs.fake.accounts = [OTHER];
  for (const s of [mine, theirs]) { await s.on(); await s.tick(); }
  assert.deepEqual((await mine.status()).confirm, []);
  await mine.restart();
  copyFileSync(theirs.dbFile, mine.dbFile);
  mine.clock.now = at('2026-12-29T20:00');
  const before = mine.children.length;
  await mine.tick();
  assert.deepEqual([mine.children.length, (await mine.status()).confirm], [before, ['sinopac-S1']]);
  const confirm = (args: Record<string, unknown>) => mine.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  await confirm({ action: 'accept', choose: { 'sinopac-S1': 0 } });
  await mine.idle();
  assert.deepEqual(mine.query("SELECT DISTINCT account FROM fetch WHERE trading_day = '2026-12-29'"), ['sinopac-S2'], '別人的 S1 沒有混進來，自己的另外給代稱');
  assert.deepEqual((await mine.status()).confirm, []);
});

test('AC-2-8 刪掉之後又把舊的資料庫放回來：要確認，不會另外開一個代稱；在看過之後、登入以前被換掉的也擋得住', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const s = await plainKit(t);
  s.fake.accounts = s.fake.accounts.filter(only('S'));
  await s.on();
  await s.tick();
  const saved = `${s.dataDir}/saved.sqlite`;
  copyFileSync(s.dbFile, saved);
  await s.call('accounting-delete', { sure: true });
  s.install();
  await s.on();
  s.clock.now = at('2026-12-29T10:00');
  assert.deepEqual((await s.status()).confirm, []);
  // 狀態已經看過「沒有資料庫」了，才放回來。
  mkdirSync(`${s.dataDir}/accounting`, { recursive: true });
  copyFileSync(saved, s.dbFile);
  s.clock.now = at('2026-12-29T20:00');
  const before = s.children.length;
  await s.tick();
  assert.deepEqual([s.children.length, (await s.status()).confirm], [before, ['sinopac-S1']]);
});

test('AC-2-8 換了資料庫、確認之後：一個帳戶只有一個代稱，原本的對照不留著', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const [mine, theirs] = [await plainKit(t), await plainKit(t)];
  mine.fake.accounts = [mine.fake.accounts[0]!, OTHER];
  theirs.fake.accounts = [OTHER];
  for (const s of [mine, theirs]) { await s.on(); await s.tick(); }
  await mine.restart();
  copyFileSync(theirs.dbFile, mine.dbFile);
  mine.clock.now = at('2026-12-29T20:00');
  const confirm = (args: Record<string, unknown>) => mine.call<import('../src/accounting/collector.ts').ConfirmStatus>('accounting-confirm', args);
  let c = await confirm({ action: 'start' });
  while (c.running) { await new Promise((r) => setTimeout(r, 20)); c = await confirm({ action: 'status' }); }
  await confirm({ action: 'accept', choose: { 'sinopac-S1': 2 } });
  await mine.idle();
  assert.deepEqual(['s1', 's2'].map((n) => mine.vault.get(`sinopac-accounting.account-${n}`)), ['9X9Z|7659999', '9X9Z|7654321']);
});

test('AC-2-8 搬到別台又搬回來、中間多了一個帳戶：只問多的那個，原本的代稱照舊，不會變成兩份', async (t) => {
  const { copyFileSync } = await import('node:fs');
  const [a, b] = [await plainKit(t), await plainKit(t)];
  a.fake.accounts = a.fake.accounts.filter(only('S'));
  await a.on();
  await a.tick();
  await a.restart();
  mkdirSync(`${b.dataDir}/accounting`, { recursive: true });
  copyFileSync(a.dbFile, b.dbFile);
  // B 台：確認 S1，另外有 H1。
  b.fake.accounts = b.fake.accounts.filter((x) => x.account_type !== 'F');
  b.clock.now = at('2026-12-29T20:00');
  await b.on();
  await (await b.confirming()).accept({ 'sinopac-S1': 1 });
  await b.idle();
  assert.deepEqual(b.query('SELECT DISTINCT account FROM fetch ORDER BY 1'), ['sinopac-H1', 'sinopac-S1']);
  await b.restart();
  copyFileSync(b.dbFile, a.dbFile);
  // 搬回 A 台，這時 A 台登入看得到兩個證券帳戶與那個複委託。
  a.fake.accounts = [a.fake.accounts[0]!, OTHER, b.fake.accounts[1]!];
  a.clock.now = at('2026-12-30T20:00');
  await a.tick();
  assert.deepEqual((await a.status()).confirm, ['sinopac-H1']);
  const { c, accept } = await a.confirming();
  assert.deepEqual(c.choices.map((x) => `${x.n}${x.type}`), ['2S', '3H'], '已經是 S1 的那個不給選');
  a.clock.now += 11 * 60_000;
  a.fake.accounts = [a.fake.accounts[0]!];
  const none = await a.confirming();
  assert.deepEqual([none.c.listed, none.c.choices], [true, []], '沒有可以選的，還是能回答「這台沒有」');
  assert.match(confirmLines(none.c).join('\n'), /請確認/);
  const before = a.children.length;
  await a.confirming();
  assert.equal(a.children.length, before, '清單還沒過期，不重新登入');
  a.clock.now += 11 * 60_000;
  a.fake.accounts = [a.fake.accounts[0]!, OTHER, b.fake.accounts[1]!];
  await a.confirming();
  await accept({ 'sinopac-H1': 3 });
  await a.idle();
  assert.deepEqual(['s1', 's2', 'h1'].map((n) => a.vault.get(`sinopac-accounting.account-${n}`)), ['9X9Z|7654321', '9X9Z|7659999', '9X9Z|7651234']);
  assert.deepEqual(a.query("SELECT DISTINCT account FROM fetch WHERE trading_day = '2026-12-30' ORDER BY 1"), ['sinopac-S1', 'sinopac-S2']);
});

const codesOnly = (...symbols: string[]) => symbols.map((symbol) => ({ symbol, venue: 'TWSE' as const, name: '虛構', currency: 'TWD', priceDecimals: 2 }));
const pastList = (): DelistedList => new Map([['8801', [{ venue: 'TPEX', name: '別家', until: '2027-06-01' }]], ['8802', [{ venue: 'TPEX', name: '虛構二', until: '2027-06-01' }]], ['8899', [{ venue: 'TWSE', name: '沒買過', until: '2020-01-01' }]]]);
const MARKETS = "SELECT DISTINCT symbol || ' ' || venue FROM instrument ORDER BY 1";

test('找不到市場的照官方的下市清單認：晚到的清單不用等下一次收集；補過的不再打開資料庫；不多送請求，log 不寫代號', async (t) => {
  let list: DelistedList | undefined;
  let looked = 0;
  const s = await collectKit(t, { instruments: () => [...codesOnly('8801', '8803', '8804', '8809', '8898'), { ...codesOnly('8802')[0]!, venue: 'US' }], delisted: () => { looked++; return list; } });
  await s.tick();
  assert.equal(looked, 0, '還沒有資料庫，不用看');
  await s.on();
  await s.tick();
  const unknown = async () => (await s.status()).accounts.find((a) => a.alias === 'sinopac-S1')!.unknownVenue;
  assert.deepEqual([s.query(MARKETS), await unknown()], [['8801 TWSE', '8802 UNKNOWN', '8803 TWSE', '8804 TWSE', '8809 TWSE'], 1]);
  const asked = s.fake.requests.length;
  list = pastList();
  s.clock.now = at('2026-12-28T21:30');
  await s.tick();
  assert.deepEqual([s.query(MARKETS), await unknown()], [['8801 TWSE', '8802 TPEX', '8803 TWSE', '8804 TWSE', '8809 TWSE'], 0]);
  assert.equal(s.fake.requests.length, asked);
  const before = s.query('SELECT COUNT(*) FROM symbol_fact');
  assert.deepEqual(s.query('SELECT DISTINCT symbol FROM symbol_fact ORDER BY 1'), ['8801', '8802', '8803', '8804', '8809'], '沒買賣過的不記');
  looked = 0;
  await s.tick();
  assert.equal(looked, 1, '同一份清單：看一眼就好');
  list = pastList();
  await s.tick();
  assert.deepEqual(s.query('SELECT COUNT(*) FROM symbol_fact'), before, '換了一份，補過的也不再補');
  assert.doesNotMatch(s.logs.join('\n'), /88\d\d/);
});

test('下市清單先有了的，當晚收集完就認得；每日的商品清單還沒載入時不補，不然還在的會被當成下市', async (t) => {
  const other = [{ symbol: 'XX', venue: 'US' as const, name: '別的市場', currency: 'USD', priceDecimals: 2 }];
  let listed: ReturnType<CollectorServerOptions['instruments']> = other;
  const list = pastList();
  let looked = 0;
  const s = await collectKit(t, { instruments: () => listed, delisted: () => { looked++; return list; } });
  await s.on();
  await s.tick();
  assert.ok(s.query(MARKETS).every((m) => m.endsWith('UNKNOWN')));
  looked = 0;
  await s.tick();
  assert.equal(looked, 1, '只有別的市場的清單：不打開資料庫');
  listed = codesOnly('8803');
  await s.tick();
  assert.deepEqual(s.query(MARKETS), ['8801 TPEX', '8802 TPEX', '8803 TWSE', '8804 UNKNOWN', '8809 UNKNOWN'], '那時沒認到、現在買賣得到的也補上');
  const fresh = await collectKit(t, { instruments: () => codesOnly('8801'), delisted: () => list });
  await fresh.on();
  await fresh.tick();
  assert.deepEqual(fresh.query(MARKETS).slice(0, 2), ['8801 TWSE', '8802 TPEX']);
});

test('下市清單換成帳務的資料：第一段不知道從哪天起，之後每一段從前一段結束那天起，最後那天起沒有市場；現在買賣得到的不用；還沒到的寫今天還在', () => {
  const now = at('2026-12-28T20:00') * 1000;
  const facts = pastFacts(new Map([['8801', [{ venue: 'TPEX', name: '甲', until: '2010-03-01' }, { venue: 'TWSE', name: '乙', until: '2020-01-02' }]], ['8802', [{ venue: 'TWSE', name: '丙', until: '2020-01-02' }]]]), new Set(['8802']), now);
  assert.deepEqual(facts.map((f) => [f.symbol, f.observedDay, f.venue, f.name, f.observedAt]), [['8801', '2010-02-28', 'TPEX', '甲', now], ['8801', '2010-03-01', 'TWSE', '乙', now], ['8801', '2020-01-02', undefined, undefined, now]]);
  const until = (...days: string[]) => pastFacts(new Map([['8801', days.map((day, i) => ({ venue: i ? 'TWSE' as const : 'TPEX' as const, name: '甲', until: day }))]]), new Set(), now).map((f) => [f.observedDay, f.venue]);
  assert.deepEqual([until('2026-12-28'), until('2026-12-29'), until('2027-06-01'), until('2010-03-01', '2027-06-01')],
    [[['2026-12-27', 'TPEX'], ['2026-12-28', undefined]], [['2026-12-28', 'TPEX']], [['2026-12-28', 'TPEX']], [['2010-02-28', 'TPEX'], ['2010-03-01', 'TWSE'], ['2026-12-28', 'TWSE']]]);
});

test('預告了、還沒到下市那天的：商品清單少了它也認得；清單又有它了，每晚收集不會多記', async (t) => {
  let listed: ReturnType<CollectorServerOptions['instruments']> = codesOnly('8801');
  const list = pastList();
  const s = await collectKit(t, { instruments: () => listed, delisted: () => list });
  await s.on();
  await s.tick();
  const facts = () => s.query("SELECT observed_day || ' ' || venue FROM symbol_fact WHERE symbol = '8802'");
  const first = facts();
  assert.deepEqual(first, ['2026-12-28 TPEX']);
  listed = codesOnly('8801', '8802').map((i) => (i.symbol === '8802' ? { ...i, venue: 'TPEX' as const, name: '虛構二' } : i));
  for (const day of ['2026-12-29', '2026-12-30']) { s.clock.now = at(`${day}T20:00`); await s.tick(); }
  assert.deepEqual(facts(), first);
});
