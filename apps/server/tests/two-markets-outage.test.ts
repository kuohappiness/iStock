// 台指期第 3 段：到價提醒的行情中斷（4c）照每個市場自己的時段。台股用 SIM（09:00～13:30），另一個是真的期貨規則
// （夜盤 15:00～05:00、日盤 08:45～13:45，15:00 換日）。來源是共用的，兩個市場一起斷、一起接回，推播只推一次。
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Storage } from '../src/storage/storage.ts';
import { FUTURE, hm, startTwo, time, trade, TW } from './support/two-markets.ts';

/** 兩檔各設一條 10,200（FUTURE、TW 都可以只留一檔）；快照的最高到過 10,250。 */
async function start(t: TestContext, at: string, options: Parameters<typeof startTwo>[2] & { only?: string } = {}) {
  const h = await startTwo(t, at, { night: FUTURE, ...options });
  h.source.snapshot = () => ({ volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 });
  const titles: string[] = [];
  const tags: (string | undefined)[] = [];
  await h.core.alerts.start(async (payload, _until, onDevice, target) => {
    if (target?.except?.includes('d1')) return { sent: false, devices: [] };
    if (payload.kind === 'notice') { titles.push(`${payload.title}｜${payload.body}`); tags.push(payload.tag); }
    onDevice?.({ deviceId: 'd1', sent: true });
    return { sent: true, devices: [{ deviceId: 'd1', sent: true }] };
  });
  if (!options.dir) {
    if ((options.only ?? TW) === TW) await h.alert({ op: 'create', alertId: 'tw', instrument: TW, condition: 'price.gte', value: 10_200, daily: false });
    if ((options.only ?? FUTURE) === FUTURE) await h.alert({ op: 'create', alertId: 'tx', instrument: FUTURE, condition: 'price.gte', value: 10_200, daily: false });
  }
  const side = (id: string) => h.core.alerts.list().find((a) => a.id === id)!.side;
  const outages = () => h.core.alerts.outages().map((o) => [o.market ?? '台股', o.tradingDay, hm(o.from), o.to === undefined ? undefined : hm(o.to), o.pushed, o.backfill]);
  const events = async () => (await h.core.alerts.events()).map((e) => [e.kind, e.alertId, e.tradingDay, e.gapFrom && hm(e.gapFrom)]).reverse();
  return { ...h, titles, tags, side, outages, events, done: async () => { for (let i = 0; i < 3; i++) { await h.core.alerts.idle(); await h.settle(); } } };
}

test('夜盤斷線：期貨算中斷、接回補查，記在它的交易日；台股收了不算', async (t) => {
  const h = await start(t, '2026-12-01T23:00:00');
  h.state('reconnecting');
  await h.walk('2026-12-01T23:02:00');
  h.state('connected');
  await h.walk('2026-12-01T23:03:00');
  await h.done();
  assert.deepEqual(h.outages(), [['taifex', '2026-12-02', '12-01T23:00', '12-01T23:02', 'notice', 'done']]);
  assert.deepEqual(h.titles.map((s) => s.split('｜')[0]), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.deepEqual([...new Set(h.tags)], ['alert-outage:taifex:2026-12-02:1'], '和台股同一天的那一段分得開');
  assert.deepEqual([h.side('tx'), h.side('tw')], ['met', 'pending']);
  assert.deepEqual(await h.events(), [['trigger', 'tx', '2026-12-02', '12-01T23:00']]);
});

test('夜盤收了、日盤還沒開：斷線不算中斷；斷到日盤開盤才算，從開盤算起', async (t) => {
  const h = await start(t, '2026-12-02T05:30:00', { only: FUTURE });
  h.state('reconnecting');
  await h.walk('2026-12-02T06:30:00');
  h.state('connected');
  await h.walk('2026-12-02T08:40:00');
  assert.deepEqual([h.outages(), h.titles], [[], []]);
  h.state('reconnecting');
  await h.walk('2026-12-02T08:46:00');
  h.state('connected');
  await h.walk('2026-12-02T08:47:00');
  await h.done();
  assert.deepEqual(h.outages(), [['taifex', '2026-12-02', '12-02T08:45', '12-02T08:46', 'notice', 'done']]);
});

test('兩個市場都開著時斷線：各記一段、各自補查，推播只推一次「中斷」、一次「恢復」', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00');
  h.state('reconnecting');
  await h.walk('2026-12-01T10:01:30');
  h.state('connected');
  await h.walk('2026-12-01T10:02:00');
  await h.done();
  assert.deepEqual(h.outages().map(([market, , , , pushed, backfill]) => [market, pushed, backfill]), [['台股', 'notice', 'done'], ['taifex', 'none', 'done']]);
  assert.equal(h.titles.length, 2, h.titles.join('；'));
  assert.deepEqual([h.side('tx'), h.side('tw')], ['met', 'met']);
});

test('15:00 換日時斷著：前一天那段記「沒補查到」，新的一天從 15:00 接著算、照樣補查；推播還是同一則接著恢復', async (t) => {
  const h = await start(t, '2026-12-01T13:40:10', { only: FUTURE });
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T15:10:00');
  h.source.snapshot = () => ({ volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 });
  h.state('connected');
  await h.walk('2026-12-01T15:11:00');
  await h.done();
  assert.deepEqual(h.outages(), [
    ['taifex', '2026-12-01', '12-01T13:40', '12-01T15:00', 'notice', 'missed'],
    ['taifex', '2026-12-02', '12-01T15:00', '12-01T15:10', 'notice', 'done'],
  ]);
  assert.equal(h.core.alerts.outages()[1]!.from, time('2026-12-01T15:00:00'), '從開盤算，不是發現的那一刻');
  const heads = h.titles.map((s) => s.split('｜')[0]);
  assert.deepEqual([heads.filter((x) => x === '行情中斷，到價提醒暫停').length, heads.filter((x) => x === '行情恢復，到價提醒繼續').length], [1, 1], h.titles.join('；'));
  assert.equal(h.side('tx'), 'met');
  assert.deepEqual((await h.events()).filter(([kind]) => kind === 'trigger'), [['trigger', 'tx', '2026-12-02', '12-01T15:00']]);
});

test('夜盤睡著、隔天早上醒來：期貨從睡著那一刻補查（含夜盤），台股從開盤算；合成的一則只推一次', async (t) => {
  const h = await start(t, '2026-12-01T23:00:00');
  await h.tick('2026-12-01T23:00:10');
  await h.tick('2026-12-02T10:00:00');
  await h.walk('2026-12-02T10:01:00');
  await h.done();
  assert.deepEqual(h.outages().map((o) => o.slice(0, 3)), [['台股', '2026-12-02', '12-02T09:00'], ['taifex', '2026-12-02', '12-01T23:00']]);
  assert.deepEqual(h.titles.length, 1, h.titles.join('；'));
  assert.match(h.titles[0]!, /^行情曾中斷 660 分鐘/);
  assert.equal(h.side('tx'), 'met');
});

test('段與段中間睡著又醒來不算；從前一天收盤後睡到夜盤收完才醒，那一晚照樣補查', async (t) => {
  const h = await start(t, '2026-12-02T05:30:00', { only: FUTURE });
  await h.tick('2026-12-02T05:30:10');
  await h.tick('2026-12-02T08:00:30');
  await h.walk('2026-12-02T08:01:00');
  assert.deepEqual(h.outages(), []);
  await h.walk('2026-12-02T08:30:00');
  h.source.snapshot = () => ({});
  await h.tick('2026-12-02T08:30:10');
  await h.tick('2026-12-02T14:00:00');
  await h.walk('2026-12-02T14:01:00');
  await h.done();
  assert.deepEqual(h.outages().map((o) => o.slice(0, 3)), [['taifex', '2026-12-02', '12-02T08:45']], '整個日盤睡過去');
  h.source.snapshot = () => ({ volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 });
  await h.tick('2026-12-03T06:00:00');
  await h.walk('2026-12-03T06:01:00');
  await h.done();
  assert.deepEqual(h.outages().at(-1)!.slice(0, 3), ['taifex', '2026-12-03', '12-02T15:00']);
  assert.equal(h.side('tx'), 'met');
});

test('夜盤收了之後才重開伺服器：那一晚照樣算一段、補查；台股還沒開盤不算', async (t) => {
  const h = await start(t, '2026-12-01T22:00:00');
  await h.core.stop();
  const again = await start(t, '2026-12-02T06:00:00', { dir: h.dir });
  await again.walk('2026-12-02T06:01:00');
  await again.done();
  assert.deepEqual(again.outages().map(([market, day]) => [market, day]), [['taifex', '2026-12-02']]);
  assert.deepEqual([again.side('tx'), again.side('tw')], ['met', 'pending']);
});

test('只有等第一筆的「破當日低」、或正在查快照對價位的：也算那個市場有在盯，斷線照樣算', async (t) => {
  for (const checking of [false, true]) {
    const h = await start(t, '2026-12-01T23:00:00', { only: 'none' });
    if (checking) { h.send(trade(FUTURE, '2026-12-01T23:00:00', 10_000)); h.source.stuck.push(FUTURE); } else h.source.snapshot = () => undefined;
    const made = h.alert({ op: 'create', alertId: 'low', instrument: FUTURE, condition: 'day.low', value: 0, daily: false });
    if (!checking) await made;
    await h.beat('2026-12-01T23:00:10');
    h.state('reconnecting');
    await h.beat('2026-12-01T23:01:30');
    assert.deepEqual(h.outages().map(([market]) => market), ['taifex'], String(checking));
    assert.equal(h.titles.length, 1);
    h.source.stuck.length = 0;
  }
});

test('15:00 換日時斷著，期貨的提醒都已經到價、只有台股的還沒到：前一天那段不記「沒補查到」', async (t) => {
  const h = await start(t, '2026-12-01T13:40:00', { only: 'none' });
  h.send(trade(FUTURE, '2026-12-01T13:40:00', 10_000), trade(TW, '2026-12-01T13:29:00', 10_000));
  await h.alert({ op: 'create', alertId: 'tw', instrument: TW, condition: 'price.gte', value: 10_200, daily: false });
  await h.alert({ op: 'create', alertId: 'tx', instrument: FUTURE, condition: 'price.gte', value: 9_900, daily: false, ifMet: true });
  assert.deepEqual([h.side('tx'), h.side('tw')], ['met', 'pending']);
  h.state('reconnecting');
  await h.walk('2026-12-01T15:01:00');
  h.state('connected');
  await h.walk('2026-12-01T15:02:00');
  await h.done();
  assert.deepEqual(h.outages()[0], ['taifex', '2026-12-01', '12-01T13:40', '12-01T15:00', 'notice', 'skipped']);
});

test('兩個市場一起接回，只有台股查得到快照：期貨記「沒補查到」、寫今天；之後第一筆越過的仍標中斷期間', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00');
  h.source.snapshot = (id) => (id === FUTURE ? undefined : { volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 });
  h.state('reconnecting');
  await h.walk('2026-12-01T10:01:30');
  h.state('connected');
  await h.walk('2026-12-01T10:02:00');
  await h.done();
  assert.deepEqual(h.outages().map(([market, , , , , backfill]) => [market, backfill]), [['台股', 'done'], ['taifex', 'missed']]);
  h.send(trade(FUTURE, '2026-12-01T10:02:00', 10_300));
  await h.done();
  assert.deepEqual((await h.events()).filter(([, id]) => id === 'tx'), [['trigger', 'tx', '2026-12-01', '12-01T10:00']]);
});

test('夜盤沒補查到：通知寫「今天」（期貨的今天），不是寫隔天的日期', async (t) => {
  const h = await start(t, '2026-12-01T23:00:00', { only: FUTURE });
  h.source.snapshot = () => undefined;
  for (const [from, to] of [['23:02', '23:03'], ['23:05', '23:06']]) {
    h.state('reconnecting');
    await h.walk(`2026-12-01T${from}:00`);
    h.state('connected');
    await h.walk(`2026-12-01T${to}:00`);
    await h.done();
  }
  assert.ok(h.titles.some((s) => s.includes('今天有 2 段行情中斷查不到快照')), h.titles.join('；'));
});

test('台股開盤前期貨斷過線：台股開盤後第一筆到價不標「晚到」', async (t) => {
  const h = await start(t, '2026-12-02T08:46:00', { only: TW });
  await h.alert({ op: 'create', alertId: 'tx', instrument: FUTURE, condition: 'price.gte', value: 10_900, daily: false });
  h.source.snapshot = () => ({});
  h.send(trade(TW, '2026-12-02T08:46:00', 10_000));
  h.state('reconnecting');
  await h.walk('2026-12-02T08:48:00');
  h.state('connected');
  await h.walk('2026-12-02T09:00:00');
  h.send(trade(TW, '2026-12-02T09:00:00', 10_300));
  await h.done();
  assert.deepEqual(h.outages().map(([market]) => market), ['taifex']);
  assert.deepEqual((await h.events()).filter(([kind]) => kind === 'trigger'), [['trigger', 'tw', '2026-12-02', undefined]]);
});

const HIGH = { volume: 9, open: 10_000, high: 10_250, low: 10_000, last: 10_100 };

test('斷著睡過 15:00，夜盤收了（或日盤也收了）才醒：前一天那段補查不了，整段夜盤從 15:00 補查', async (t) => {
  for (const wake of ['2026-12-02T06:00', '2026-12-02T13:50']) {
    const h = await start(t, '2026-12-01T13:38:00', { only: FUTURE });
    h.state('reconnecting');
    await h.walk('2026-12-01T13:40:00');
    await h.tick(`${wake}:00`);
    h.state('connected');
    await h.walk(`${wake}:30`);
    await h.done();
    assert.deepEqual(h.outages().map(([, day, from, , , backfill]) => [day, from, backfill]), [['2026-12-01', '12-01T13:38', 'missed'], ['2026-12-02', '12-01T15:00', 'done']], wake);
    assert.equal(h.side('tx'), 'met');
    assert.deepEqual((await h.events()).filter(([kind]) => kind === 'trigger'), [['trigger', 'tx', '2026-12-02', '12-01T15:00']]);
    await h.core.stop();
  }
});

test('15:00 斷著換日：今天才重新定邊的（每天的、漲跌幅的）碰過又回來，照樣算觸發，不是「判斷不了」；換日之後才設的不算', async (t) => {
  const h = await start(t, '2026-12-01T13:40:00', { only: 'none' });
  await h.alert({ op: 'create', alertId: 'daily', instrument: FUTURE, condition: 'price.gte', value: 10_200, daily: true });
  await h.alert({ op: 'create', alertId: 'change', instrument: FUTURE, condition: 'change.gte', value: 200, daily: true });
  h.send(trade(FUTURE, '2026-12-01T13:40:05', 10_300));
  await h.done();
  assert.deepEqual([h.side('daily'), h.side('change')], ['met', 'met'], '日盤已經到過了');
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T15:05:00');
  assert.deepEqual([h.side('daily'), h.side('change')], ['pending', 'pending']);
  await h.alert({ op: 'create', alertId: 'late', instrument: FUTURE, condition: 'price.gte', value: 10_240, daily: false });
  h.core.alerts.onDay('2026-12-02', (id) => id === FUTURE); // 參考價晚到、再看一次的
  h.source.snapshot = () => HIGH;
  h.state('connected');
  await h.walk('2026-12-01T15:06:00');
  await h.done();
  assert.deepEqual((await h.events()).filter(([, , day]) => day === '2026-12-02').map(([kind, id]) => [kind, id]).sort(), [['trigger', 'change'], ['trigger', 'daily'], ['unsure', 'late']]);
});

test('夜盤中重開、期貨的清單晚到：那一次補查等清單好了才查，停著時碰過的不漏', async (t) => {
  const h = await start(t, '2026-12-01T22:00:00', { only: FUTURE });
  await h.core.stop();
  let open = () => {};
  const list = new Promise<void>((r) => { open = r; });
  const again = await start(t, '2026-12-01T23:00:00', {
    dir: h.dir, stuck: true,
    wrapStorage: (storage) => Object.assign(Object.create(storage) as typeof storage, { loadInstruments: async (...args: Parameters<typeof storage.loadInstruments>) => { if (args[1] === 'taifex') await list; return storage.loadInstruments(...args); } }),
  });
  await again.beat('2026-12-01T23:00:30');
  assert.equal(again.outages().length, 1);
  assert.equal(again.outages()[0]!.at(-1), undefined, '還在等清單');
  open();
  await again.core.rolled();
  await again.beat('2026-12-01T23:01:00');
  await again.done();
  assert.deepEqual([again.outages()[0]!.at(-1), again.side('tx')], ['done', 'met']);
});

test('兩個市場一起接回、兩邊的快照都查不到：「沒補查到」只推一則，紀錄各記一筆；下一次照推', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00');
  h.source.snapshot = () => undefined;
  for (const [from, to] of [['10:01', '10:02'], ['10:05', '10:06']]) {
    h.state('reconnecting');
    await h.walk(`2026-12-01T${from}:30`);
    h.state('connected');
    await h.walk(`2026-12-01T${to}:30`);
    await h.done();
  }
  assert.equal((await h.events()).filter(([kind]) => kind === 'noBackfill').length, 4);
  assert.equal(h.titles.filter((s) => s.startsWith('中斷期間的提醒沒辦法補查')).length, 2, h.titles.join('；'));
});

test('收盤前重開、來源到 15:00 之後才連上：照樣推一則「伺服器重開過」', async (t) => {
  const h = await start(t, '2026-12-01T13:40:00', { only: FUTURE });
  await h.core.stop();
  const again = await start(t, '2026-12-01T13:44:50', { dir: h.dir, down: true });
  await again.tick('2026-12-01T13:44:55');
  await again.walk('2026-12-01T15:00:05');
  assert.ok(!again.titles.some((s) => s.startsWith('伺服器重開過')), '還沒接回');
  again.state('connected');
  await again.walk('2026-12-01T15:01:00');
  await again.done();
  assert.equal(again.titles.filter((s) => s.startsWith('伺服器重開過')).length, 1, again.titles.join('；'));
  assert.deepEqual(again.outages().map(([, day, , , , backfill]) => [day, backfill]), [['2026-12-01', 'missed'], ['2026-12-02', 'done']]);
});

test('15:00 斷著換日、清單還沒好就接回：等好了才補查，今天才重新定邊的照樣算觸發；前一天都到過了，那一段不記「沒補查到」', async (t) => {
  const h = await start(t, '2026-12-01T13:40:00', { only: 'none' });
  await h.alert({ op: 'create', alertId: 'daily', instrument: FUTURE, condition: 'price.gte', value: 10_200, daily: true });
  h.send(trade(FUTURE, '2026-12-01T13:40:05', 10_300));
  await h.done();
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T14:59:30');
  const release = h.holdList();
  h.set('2026-12-01T15:00:00');
  void h.core.tick(); // 換日的那一次等清單
  await h.beat('2026-12-01T15:00:10');
  h.source.snapshot = () => HIGH;
  h.state('connected');
  await h.beat('2026-12-01T15:00:20');
  assert.deepEqual(h.outages().map((o) => [o[1], o[5]]), [['2026-12-01', undefined], ['2026-12-02', undefined]]);
  release();
  await h.core.rolled();
  await h.walk('2026-12-01T15:01:00');
  await h.done();
  assert.deepEqual(h.outages().map((o) => [o[1], o[5]]), [['2026-12-01', 'skipped'], ['2026-12-02', 'done']]);
  assert.deepEqual((await h.events()).filter(([, , day]) => day === '2026-12-02'), [['trigger', 'daily', '2026-12-02', '12-01T15:00']], '時段從今天開盤算，不接到前一天的');
});

test('換日時還沒有參考價，斷著的時候才設的漲跌幅提醒：之後才算得出價位，也不當成本來就在盯的', async (t) => {
  const h = await start(t, '2026-12-01T14:59:30', { only: FUTURE });
  for (const alertId of ['before', 'again']) await h.alert({ op: 'create', alertId, instrument: FUTURE, condition: 'change.gte', value: 200, daily: false });
  h.source.dated = (id) => (id === FUTURE ? '2026-12-01' : h.calendar.tradingDayAt('SIM', h.now()));
  h.source.snapshot = () => ({});
  await h.walk('2026-12-01T15:00:30');
  h.state('reconnecting');
  await h.walk('2026-12-01T15:02:00');
  await h.alert({ op: 'create', alertId: 'during', instrument: FUTURE, condition: 'change.gte', value: 210, daily: false });
  assert.equal(h.side('during'), 'unknown');
  await h.alert({ op: 'delete', alertId: 'again', revision: 0 });
  await h.alert({ op: 'create', alertId: 'again', instrument: FUTURE, condition: 'change.gte', value: 200, daily: false });
  h.source.dated = () => '2026-12-02';
  await h.walk('2026-12-01T15:12:00');
  await h.until(() => h.side('before') !== 'unknown');
  assert.deepEqual([h.side('before'), h.side('during')], ['pending', 'pending'], '參考價到了');
  h.source.snapshot = () => HIGH;
  h.state('connected');
  await h.walk('2026-12-01T15:13:00');
  await h.done();
  assert.deepEqual((await h.events()).map(([kind, id]) => [kind, id]).sort(), [['trigger', 'before'], ['trigger', 'tx'], ['unsure', 'again'], ['unsure', 'during']], '刪掉再用同一個 id 建立的（again）也是中斷之中才設的');
});

test('夜盤中重開、期貨的清單第一次查不到：補查等重查到清單才做；一直查不到的，10 分鐘後照樣說「沒補查到」', async (t) => {
  for (const back of [true, false]) {
    const h = await start(t, '2026-12-01T22:00:00', { only: FUTURE });
    await h.core.stop();
    const again = await start(t, '2026-12-02T15:10:00', { dir: h.dir, setup(s) { s.listFails = true; } });
    await again.walk('2026-12-02T15:10:20');
    await again.done();
    assert.deepEqual(again.outages().map((o) => o.at(-1)), [undefined], '清單還沒有，先排著');
    again.source.listFails = !back;
    if (!back) again.source.snapshot = () => undefined;
    await again.walk('2026-12-02T15:16:00');
    if (back) {
      // 清單在背景查，到了還要換好那一天的才算；之後的下一個 tick 才補查，所以時鐘邊等邊走（10 分鐘的期限是 15:20）
      for (let at = 1; at <= 180 && again.outages()[0]!.at(-1) === undefined; at++) {
        await new Promise((r) => setTimeout(r, 20));
        await again.tick(`2026-12-02T15:${16 + Math.floor(at / 60)}:${String(at % 60).padStart(2, '0')}`);
      }
    }
    await again.done();
    assert.deepEqual([again.outages()[0]!.at(-1), again.side('tx')], back ? ['done', 'met'] : [undefined, 'pending']);
    if (!back) {
      await again.walk('2026-12-02T15:21:00');
      await again.until(() => again.outages()[0]!.at(-1) !== undefined);
    }
    assert.equal(again.outages()[0]!.at(-1), back ? 'done' : 'missed');
    await again.core.stop();
  }
});

test('兩個市場的補查結果交錯回來：同一次接回的「沒補查到」只推一則；併在一起的幾段裡有一段還沒推過的照推', async (t) => {
  for (const third of [false, true]) {
    const h = await start(t, '2026-12-01T10:00:00', { core: { alertBackfillTimeoutMs: 90_000 } });
    h.source.snapshot = (id) => (id === TW ? undefined : {});
    h.source.stuck = [FUTURE]; // 期貨的一直不回，等到逾時；台股的馬上回查不到
    const tw = () => h.outages().filter(([market, , , , , backfill]) => market === '台股' && backfill !== undefined).map((o) => o.at(-1));
    const stretches = [['10:01:00', '10:01:20'], ['10:01:30', '10:01:50'], ...(third ? [['10:02:00', '10:02:20']] : [])] as const;
    for (const [i, [from, to]] of stretches.entries()) {
      if (i === 2) h.source.snapshot = () => ({}); // 第三段台股查到了，不推；期貨的第二、三段併成一次
      h.state('reconnecting');
      await h.beat(`2026-12-01T${from}`);
      h.state('connected');
      await h.beat(`2026-12-01T${to}`);
      await h.until(() => tw().length === i + 1);
    }
    assert.deepEqual(tw(), third ? ['missed', 'missed', 'done'] : ['missed', 'missed']);
    await h.beat('2026-12-01T10:06:00');
    await h.until(() => h.outages().every((o) => o.at(-1) !== undefined));
    const told = () => h.titles.filter((s) => s.startsWith('中斷期間的提醒沒辦法補查')).length;
    await h.until(() => told() >= (third ? 3 : 2));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(told(), third ? 3 : 2, h.titles.join('；'));
  }
});

test('15:00 換日的那一刻剛好接回、兩天都查不到：前一天與今天各推一則', async (t) => {
  const h = await start(t, '2026-12-01T13:40:00', { only: FUTURE });
  h.source.snapshot = (id) => (id === FUTURE ? undefined : {}); // 台股也回空的話，來源整個停掉
  h.state('reconnecting');
  await h.walk('2026-12-01T14:59:30');
  h.state('connected');
  h.set('2026-12-01T15:00:00');
  await h.tick();
  await h.walk('2026-12-01T15:01:00');
  await h.done();
  assert.deepEqual(h.outages().map(([, day, from, to, , backfill]) => [day, from, to, backfill]), [['2026-12-01', '12-01T13:40', '12-01T15:00', 'missed'], ['2026-12-02', '12-01T15:00', '12-01T15:00', 'missed']]);
  assert.equal(h.titles.filter((s) => s.startsWith('中斷期間的提醒沒辦法補查')).length, 2, h.titles.join('；'));
});

test('15:00 換日時清單查不到、手上還是前一天的：補查等今天的清單查到、漲跌幅的價位換好才做', async (t) => {
  const h = await start(t, '2026-12-01T14:50:00', { only: 'none' });
  await h.alert({ op: 'create', alertId: 'change', instrument: FUTURE, condition: 'change.gte', value: 200, daily: true });
  h.source.snapshot = () => ({});
  h.source.listFails = true;
  await h.walk('2026-12-01T14:59:30');
  h.state('reconnecting');
  await h.walk('2026-12-01T15:00:00');
  h.source.snapshot = () => HIGH;
  h.state('connected');
  await h.walk('2026-12-01T15:00:20');
  await h.done();
  assert.deepEqual(h.outages().filter(([, day]) => day === '2026-12-02').map((o) => o.at(-1)), [undefined], '還在等清單');
  h.source.listFails = false;
  await h.walk('2026-12-01T15:01:00'); // 半分鐘就再查一次，不等 10 分鐘
  await h.until(() => h.side('change') !== 'unknown');
  await h.walk('2026-12-01T15:01:30');
  await h.done();
  assert.deepEqual([h.outages().at(-1)!.at(-1), h.side('change')], ['done', 'met']);
});

test('清單重查到了、快照與提醒還沒換好：補查再等一下', async (t) => {
  const h = await start(t, '2026-12-01T22:00:00', { only: FUTURE });
  await h.core.stop();
  let open = () => {};
  const loaded = new Promise<void>((r) => { open = r; });
  let gated = false;
  let restored = false;
  const again = await start(t, '2026-12-02T15:10:00', {
    dir: h.dir, setup(s) { s.listFails = true; },
    wrapStorage: (storage) => Object.assign(Object.create(storage) as Storage, { loadSnapshots: async (...args: Parameters<Storage['loadSnapshots']>) => { if (!gated || args[1] !== 'taifex') return storage.loadSnapshots(...args); await loaded; const saved = await storage.loadSnapshots(...args); restored = true; return saved; } }),
  });
  gated = true;
  again.source.listFails = false;
  await again.beat('2026-12-02T15:11:00');
  await again.until(() => again.core.status().markets!.taifex!.instruments > 0);
  await again.beat('2026-12-02T15:12:00');
  assert.deepEqual(again.outages().map((o) => o.at(-1)), [undefined]);
  open();
  // 「core.instruments-loaded」在讀快照之前就記了，等它等於沒等：機器忙時快照還沒讀完，時鐘就先走完了。
  await again.until(() => restored);
  await again.settle();
  await again.beat('2026-12-02T15:13:00');
  await again.done();
  assert.deepEqual([again.outages()[0]!.at(-1), again.side('tx')], ['done', 'met']);
});

test('清單查得到、裡面沒有期貨：不用等，馬上補查；換日那一次查不到、重查才知道沒有的也一樣', async (t) => {
  for (const failsFirst of [false, true]) {
    const h = await start(t, '2026-12-01T22:00:00', { only: FUTURE });
    await h.core.stop();
    const again = await start(t, '2026-12-02T15:10:00', { dir: h.dir, setup(s) { s.listed = [TW]; s.listFails = failsFirst; } });
    again.source.listFails = false;
    await again.walk('2026-12-02T15:11:00');
    await again.until(() => again.logs.some((l) => l.startsWith('core.instruments-none-listed')));
    await again.walk('2026-12-02T15:12:00');
    await again.done();
    assert.notEqual(again.outages()[0]!.at(-1), undefined, String(failsFirst));
    await again.core.stop();
  }
});

test('清單一直查不到、又斷了一次：先斷的那一段照樣 10 分鐘後說「沒補查到」，不跟著後面的延', async (t) => {
  const h = await start(t, '2026-12-01T22:00:00', { only: FUTURE });
  await h.core.stop();
  const again = await start(t, '2026-12-02T15:10:00', { dir: h.dir, setup(s) { s.listFails = true; } });
  again.source.snapshot = () => undefined;
  await again.walk('2026-12-02T15:18:00');
  again.state('reconnecting');
  await again.walk('2026-12-02T15:18:10');
  again.state('connected');
  await again.walk('2026-12-02T15:21:00');
  await again.until(() => again.outages()[0]!.at(-1) !== undefined);
  assert.equal(again.outages()[0]!.at(-1), 'missed');
});

test('兩個市場都在盤中睡著、隔天開盤後才醒：前一天「沒補查到」只推一則', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00');
  await h.walk('2026-12-01T10:01:00');
  await h.tick('2026-12-02T09:30:00');
  await h.walk('2026-12-02T09:31:00');
  await h.done();
  const yesterday = h.outages().filter(([, day]) => day === '2026-12-01');
  assert.deepEqual(yesterday.map(([market, , , , , backfill]) => [market, backfill]), [['台股', 'missed'], ['taifex', 'missed']]);
  assert.equal(h.titles.filter((s) => s.startsWith('中斷期間的提醒沒辦法補查')).length, 1, h.titles.join('；'));
});

test('只有還在等第一筆的「破當日低」：斷到隔天開盤前才接回，不說「沒補查到」', async (t) => {
  const h = await start(t, '2026-12-01T09:30:00', { only: 'none' });
  h.source.snapshot = () => ({});
  await h.alert({ op: 'create', alertId: 'low', instrument: TW, condition: 'day.low', value: 0, daily: false });
  await h.done();
  h.state('reconnecting');
  await h.walk('2026-12-01T09:31:00');
  await h.tick('2026-12-02T08:30:00');
  h.state('connected');
  await h.walk('2026-12-02T08:31:00');
  await h.done();
  assert.deepEqual(h.outages().filter(([market]) => market === '台股').map((o) => [o[1], o.at(-1)]), [['2026-12-01', 'skipped']]);
  assert.ok(!h.titles.some((s) => s.startsWith('中斷期間的提醒沒辦法補查')), h.titles.join('；'));
});

test('15:00 第一筆成交到的時候清單還沒查好：先告訴裝置換到哪一天，成交才跟著到', async (t) => {
  const h = await start(t, '2026-12-02T14:59:50', { only: 'none', closed: ['2026-12-03'] });
  h.told.length = 0;
  const release = h.holdList();
  const order: string[] = [];
  const { publish, broadcast } = h.core.bus;
  h.core.bus.publish = (data) => { if (data.type === 'trade') order.push('trade'); return publish.call(h.core.bus, data); };
  h.core.bus.broadcast = (key, message) => { if (key === 'tradingDay') order.push((message as { others: { tradingDay: string }[] }).others[0]!.tradingDay); broadcast.call(h.core.bus, key, message); };
  h.set('2026-12-02T15:00:00');
  h.send(trade(FUTURE, '2026-12-02T15:00:00', 10_100));
  assert.deepEqual(order, ['2026-12-04', 'trade']);
  release();
  await h.core.rolled();
});

test('換日時清單查不到，之後查到了、參考價還是前一天的：補查不等參考價；夜盤中標了臨時休市改算到別天，也照樣馬上補查', async (t) => {
  const h = await start(t, '2026-12-02T14:50:00', { only: FUTURE });
  h.source.snapshot = () => ({});
  h.source.listFails = true;
  h.source.dated = (id) => (id === FUTURE ? '2026-12-02' : h.calendar.tradingDayAt('SIM', h.now()));
  await h.walk('2026-12-02T14:59:30');
  h.state('reconnecting');
  await h.walk('2026-12-02T15:00:10');
  h.source.listFails = false;
  h.state('connected');
  await h.walk('2026-12-02T15:01:00');
  await h.until(() => h.core.status().markets!.taifex!.instrumentsFailure === undefined);
  await h.walk('2026-12-02T15:01:30');
  await h.done();
  assert.deepEqual([h.core.status().markets!.taifex!.referencesMissing !== undefined, h.outages().at(-1)!.at(-1)], [true, 'done']);

  h.calendar.markClosed('TAIFEX', '2026-12-03');
  await h.settle();
  h.state('reconnecting');
  await h.walk('2026-12-02T15:03:00');
  h.state('connected');
  await h.walk('2026-12-02T15:04:00');
  await h.done();
  assert.deepEqual([h.outages().at(-1)![1], h.outages().at(-1)!.at(-1)], ['2026-12-04', 'done']);
});

const missedNotices = (titles: readonly string[]) => titles.filter((s) => s.startsWith('中斷期間的提醒沒辦法補查')).length;

test('同一次斷線，期貨 15:00、台股隔天早上各自換日：前一天「沒補查到」只推一則；下一次斷線照推', async (t) => {
  const h = await start(t, '2026-12-01T13:20:00');
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T15:01:00');
  await h.done();
  assert.equal(missedNotices(h.titles), 1, '期貨換日，12-01 的補查不了');
  // 台股 08:00 換日、還沒開盤就接回
  await h.tick('2026-12-02T08:30:00');
  h.state('connected');
  await h.walk('2026-12-02T08:31:00');
  await h.done();
  assert.deepEqual(h.outages().map(([market, day, , , , backfill]) => [market, day, backfill]), [['台股', '2026-12-01', 'missed'], ['taifex', '2026-12-01', 'missed'], ['taifex', '2026-12-02', 'done']]);
  assert.equal(missedNotices(h.titles), 1, '同一天、同一次，不再推');
  h.state('reconnecting');
  await h.walk('2026-12-02T15:01:00');
  await h.done();
  assert.equal(missedNotices(h.titles), 2, '下一次斷線是另一次');
});

test('同一次斷線，期貨先開盤、台股開盤時還斷著：兩邊都查不到，「沒補查到」只推一則', async (t) => {
  const h = await start(t, '2026-12-02T08:50:00');
  h.source.snapshot = () => undefined;
  h.state('reconnecting');
  await h.walk('2026-12-02T09:01:00');
  h.state('connected');
  await h.walk('2026-12-02T09:02:00');
  await h.done();
  assert.deepEqual(h.outages().map(([market, , from, , , backfill]) => [market, from, backfill]), [['taifex', '12-02T08:50', 'missed'], ['台股', '12-02T09:00', 'missed']]);
  assert.equal(missedNotices(h.titles), 1, h.titles.join('；'));
});

test('接回時參考價還沒到，本來就在盯的漲跌幅提醒比不了：算「沒補查到」，價格的照樣補查；斷著的時候才設的不算', async (t) => {
  for (const [withPrice, during] of [[false, false], [true, false], [false, true]] as const) {
    const h = await start(t, '2026-12-01T14:59:30', { only: 'none' });
    if (withPrice) await h.alert({ op: 'create', alertId: 'tx', instrument: FUTURE, condition: 'price.gte', value: 10_200, daily: false });
    if (during) await h.alert({ op: 'create', alertId: 'far', instrument: FUTURE, condition: 'price.gte', value: 10_900, daily: false });
    else await h.alert({ op: 'create', alertId: 'change', instrument: FUTURE, condition: 'change.gte', value: 200, daily: true });
    h.source.dated = (id) => (id === FUTURE ? '2026-12-01' : h.calendar.tradingDayAt('SIM', h.now()));
    h.source.snapshot = () => ({});
    await h.walk('2026-12-01T15:01:00');
    h.state('reconnecting');
    await h.walk('2026-12-01T15:02:00');
    if (during) await h.alert({ op: 'create', alertId: 'change', instrument: FUTURE, condition: 'change.gte', value: 200, daily: true });
    h.source.snapshot = () => HIGH;
    h.state('connected');
    await h.walk('2026-12-01T15:03:00');
    await h.done();
    assert.deepEqual([h.outages().at(-1)!.at(-1), missedNotices(h.titles)], during ? ['done', 0] : ['missed', 1]);
    if (withPrice) assert.equal(h.side('tx'), 'met');
    await h.core.stop();
  }
});

test('只有等參考價的漲跌幅提醒：期貨斷線算中斷，台股和以前一樣不算', async (t) => {
  const h = await start(t, '2026-12-02T07:59:00', { only: 'none' });
  await h.alert({ op: 'create', alertId: 'change', instrument: TW, condition: 'change.gte', value: 200, daily: true });
  h.source.dated = (id) => (id === TW ? '2026-12-01' : h.calendar.tradingDayAt('TAIFEX', h.now()));
  h.source.snapshot = () => ({});
  await h.walk('2026-12-02T09:01:00');
  assert.equal(h.side('change'), 'unknown');
  h.state('reconnecting');
  await h.walk('2026-12-02T09:03:00');
  h.state('connected');
  await h.walk('2026-12-02T09:04:00');
  await h.done();
  assert.deepEqual([h.outages(), h.titles], [[], []]);
});

test('等了 10 分鐘清單還是查不到：快照回來了也認不得，算「沒補查到」，不是查到了沒事', async (t) => {
  const h = await start(t, '2026-12-01T14:50:00', { only: FUTURE });
  h.source.snapshot = () => ({});
  h.source.listFails = true;
  await h.walk('2026-12-01T14:59:30');
  h.state('reconnecting');
  await h.walk('2026-12-01T15:00:30');
  h.state('connected');
  await h.walk('2026-12-01T15:12:00');
  await h.done();
  assert.deepEqual(h.outages().at(-1), ['taifex', '2026-12-02', '12-01T15:00', '12-01T15:01', 'notice', 'missed']);
});

test('換日時清單查不到、重查到了但還沒有參考價：快照認得新上市的，等第一筆的提醒重新定邊，也告訴裝置', async (t) => {
  const NEW = 'TAIFEX:TXFZ9';
  const h = await start(t, '2026-12-01T14:50:00', { only: FUTURE });
  h.source.snapshot = () => ({});
  h.source.listFails = true;
  await h.walk('2026-12-01T15:00:10');
  h.told.length = 0;
  h.source.listFails = false;
  h.source.listed.push(NEW);
  h.source.dated = (id) => (id === TW ? h.calendar.tradingDayAt('SIM', h.now()) : '2026-12-01');
  await h.walk('2026-12-01T15:01:00');
  await h.until(() => h.told.some(([key]) => key === 'tradingDay'));
  h.asked.snapshots.length = 0;
  await h.core.snapshots.query([FUTURE]);
  await h.walk('2026-12-02T08:46:00');
  assert.ok(h.asked.snapshots.some((s) => s.includes(NEW)), h.asked.snapshots.join('；'));
  assert.equal(h.core.alerts.list().find((a) => a.id === 'tx')!.side, 'pending');
});

test('斷線時漲跌幅提醒還在等參考價、一路斷到下一次換日：前一天那段算「沒補查到」，推一則', async (t) => {
  const h = await start(t, '2026-12-01T14:59:30', { only: 'none' });
  await h.alert({ op: 'create', alertId: 'change', instrument: FUTURE, condition: 'change.gte', value: 200, daily: true });
  h.source.dated = (id) => (id === FUTURE ? '2026-12-01' : h.calendar.tradingDayAt('SIM', h.now()));
  h.source.snapshot = () => ({});
  await h.walk('2026-12-01T15:01:00');
  h.state('reconnecting');
  await h.walk('2026-12-02T15:01:00');
  await h.done();
  assert.deepEqual([h.outages()[0]!.slice(0, 2), h.outages()[0]!.at(-1), missedNotices(h.titles)], [['taifex', '2026-12-02'], 'missed', 1]);
});

test('補查的快照過了換日才回來：沒有比到，算「沒補查到」（台股 08:00、期貨 15:00）', async (t) => {
  for (const [only, from, back, late] of [[TW, '2026-12-01T13:20:00', '2026-12-02T07:59:40', '2026-12-02T08:00:20'], [FUTURE, '2026-12-01T13:40:00', '2026-12-01T14:59:40', '2026-12-01T15:00:20']] as const) {
    const h = await start(t, from, { only });
    let release = () => {};
    let gate: Promise<void> | undefined;
    const { snapshots } = h.core.adapter;
    h.core.adapter.snapshots = async (...args) => { const held = gate; const value = await snapshots.apply(h.core.adapter, args); await held; return value; };
    h.state('reconnecting');
    await h.walk(back.replace(/:\d\d$/, ':30'));
    gate = new Promise((r) => { release = r; });
    h.state('connected');
    const asked = h.asked.snapshots.length;
    await h.beat(back);
    await h.until(() => h.asked.snapshots.length > asked);
    gate = undefined;
    await h.beat(late);
    release();
    await h.done();
    assert.deepEqual([h.outages()[0]!.at(-1), missedNotices(h.titles)], ['missed', 1], only);
    await h.core.stop();
  }
});

test('兩個市場一起斷，期貨 15:00 換日推過前一天的，台股還沒換日就接回、也查不到：同一天的不再推', async (t) => {
  const h = await start(t, '2026-12-01T13:20:00');
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T15:01:00');
  await h.done();
  assert.equal(missedNotices(h.titles), 1);
  h.source.snapshot = (id) => (id === TW ? undefined : {});
  h.state('connected');
  await h.walk('2026-12-01T15:02:00');
  await h.done();
  assert.deepEqual(h.outages().map(([market, day, , , , backfill]) => [market, day, backfill]), [['台股', '2026-12-01', 'missed'], ['taifex', '2026-12-01', 'missed'], ['taifex', '2026-12-02', 'done']]);
  assert.equal(missedNotices(h.titles), 1, h.titles.join('；'));
});

test('從前一天盤中一路斷到今天開盤之後（沒睡著）：前一天那段補查不了，今天的從開盤算、照樣補查；台股、期貨都一樣', async (t) => {
  for (const [only, from, back, day, open] of [[TW, '2026-12-01T13:20:00', '2026-12-02T09:10:00', '2026-12-02', '12-02T09:00'], [FUTURE, '2026-12-01T13:40:00', '2026-12-01T15:10:00', '2026-12-02', '12-01T15:00']] as const) {
    const h = await start(t, from, { only });
    h.source.snapshot = () => ({});
    h.state('reconnecting');
    await h.walk(back);
    h.source.snapshot = () => HIGH;
    h.state('connected');
    await h.walk(back.replace(/0:00$/, '1:00'));
    await h.done();
    assert.deepEqual(h.outages().map(([, ...rest]) => [rest[0], rest[1], rest.at(-1)]), [['2026-12-01', hm(time(from)), 'missed'], [day, open, 'done']], only);
    assert.equal(h.side(only === TW ? 'tw' : 'tx'), 'met', only);
    await h.core.stop();
  }
});

test('斷線的時候標了臨時休市、那一晚改算進下一個交易日：還是同一段中斷，照樣補查，不當成換了日', async (t) => {
  for (const [down, marked, back] of [['2026-12-02T20:59:00', '2026-12-02T21:00:00', '2026-12-02T21:02:00'], ['2026-12-03T04:50:00', '2026-12-03T06:00:00', '2026-12-03T06:05:00']] as const) {
    const h = await start(t, down, { only: FUTURE });
    h.source.snapshot = () => ({});
    h.state('reconnecting');
    await h.walk(marked);
    h.calendar.markClosed('TAIFEX', '2026-12-03');
    await h.walk(back);
    h.source.snapshot = () => HIGH;
    h.state('connected');
    await h.walk(back.replace(/:00$/, ':30'));
    await h.done();
    assert.deepEqual(h.outages().map(([, day, from, , , backfill]) => [day, from, backfill]), [['2026-12-04', hm(time(down)), 'done']], down);
    assert.deepEqual([h.side('tx'), missedNotices(h.titles)], ['met', 0]);
    await h.core.stop();
  }
});

test('行情時鐘和電腦的時鐘差很多（模擬行情）：斷著換日，今天那一段的起點也是電腦的時間', async (t) => {
  const DAYS = 10 * 86_400_000_000;
  const clock: { now(): number } = { now: () => time('2026-12-01T13:40:00') };
  const h = await start(t, '2026-12-01T13:40:00', { only: FUTURE, core: { systemNow: () => clock.now() + DAYS } });
  clock.now = h.now;
  h.source.snapshot = () => ({});
  h.state('reconnecting');
  await h.walk('2026-12-01T15:05:00');
  assert.deepEqual(h.core.alerts.outages().map((o) => o.from - DAYS), [time('2026-12-01T13:40:30'), time('2026-12-01T15:00:00')]);
});

test('兩個市場同一天都沒補查到：各一個 tag，不互相蓋掉；期貨換日之後，它的前一天不寫「今天」', async (t) => {
  const h = await start(t, '2026-12-01T10:00:00');
  const drop = async (from: string, to: string) => { h.state('reconnecting'); await h.walk(from); h.state('connected'); await h.walk(to); await h.done(); };
  h.source.snapshot = (id) => (id === TW ? undefined : {});
  await drop('2026-12-01T10:01:00', '2026-12-01T10:02:00');
  h.source.snapshot = (id) => (id === FUTURE ? undefined : {});
  await drop('2026-12-01T10:03:00', '2026-12-01T10:04:00');
  const tags = () => h.tags.filter((tag) => tag?.startsWith('alert-backfill'));
  assert.deepEqual(tags(), ['alert-backfill:2026-12-01', 'alert-backfill:taifex:2026-12-01']);
  h.source.snapshot = () => ({});
  await h.walk('2026-12-01T13:40:00');
  h.state('reconnecting');
  await h.walk('2026-12-01T15:01:00');
  await h.done();
  assert.match(h.titles.findLast((s) => s.startsWith('中斷期間的提醒沒辦法補查'))!, /｜2026-12-01有 2 段/);
});
