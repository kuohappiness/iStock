// 美股的到價提醒（docs/tasks/us-stocks.md 第 1 段第 3、9 點）：價位照最新價、盤外也響；漲跌幅、過當日高整個交易日同一個基準；
// 電腦睡著、斷線、重開時漏掉的盤外走勢用歷史 1 分 K 補判，查不到的標「判斷不了」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AlertCommand } from '@istock/model';
import type { Harness } from './support/us-core.ts';
import { history, minute, startUs, TW, US, usd } from './support/us-core.ts';

type Condition = Extract<AlertCommand, { op: 'create' }>['condition'];
const create = (h: Harness, alertId: string, condition: Condition, value: number, daily = false) =>
  h.alert({ op: 'create', alertId, instrument: US, condition, value, daily, ifMet: true });
/** 醒來（或接回）之後走到補判做完：等來源回報 10 秒、再等 2 分鐘（測試一步 30 秒）。 */
async function recovered(h: Harness, more = 0) {
  await h.after(170 + more);
  await h.done();
}
const hits = async (h: Harness) => (await h.events()).filter(([, id]) => id !== undefined);

test('盤外的成交碰到價位也響；過當日高等正規盤開盤才有價位，盤外的不拿來定高低，盤後超過正規盤的最高才響', async (t) => {
  const h = await startUs(t, '2026-12-02T03:00:00', { viewing: [US] });
  await create(h, 'p620', 'price.gte', usd(620));
  await create(h, 'high', 'day.high', 0, true);
  await create(h, 'c5', 'change.gte', 500, true); // 參考價 600 → 630
  await h.deal('2026-12-02T03:30:00', 625);
  assert.deepEqual((await hits(h)).map((e) => e[1]), ['p620']);
  assert.equal(h.alertsNow().find(([id]) => id === 'high')![3], undefined, '夜盤的成交不定當天的最高');
  await h.deal('2026-12-02T09:30:00', 610);
  await h.done();
  assert.equal(h.alertsNow().find(([id]) => id === 'high')![3], usd(610) + 1);
  await h.deal('2026-12-02T16:30:00', 609);
  await h.deal('2026-12-02T16:31:00', 611);
  await h.deal('2026-12-02T16:32:00', 631);
  await h.deal('2026-12-02T16:33:00', 600);
  await h.deal('2026-12-02T16:34:00', 640); // 盤後不換基準：同一段漲幅不再響
  await h.done();
  assert.deepEqual((await hits(h)).map((e) => [e[1], e[3]]), [['p620', 'trade'], ['high', 'trade'], ['c5', 'trade']]);
});

test('盤後睡著：碰過又回去的，醒來用補回來的 1 分 K 判斷，標晚到與中斷的時段；睡著之前的不算', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00', { jump: false, viewing: [TW] });
  await h.deal('2026-12-02T15:59:00', 600);
  await h.walkTo('2026-12-02T16:10:00');
  await h.deal('2026-12-02T16:10:10', 630); // 設提醒之前到過 630
  await h.deal('2026-12-02T16:10:20', 605);
  await create(h, 'up', 'price.gte', usd(620));
  await create(h, 'never', 'price.gte', usd(627));
  await create(h, 'down', 'price.lte', usd(590), true);
  await h.walkTo('2026-12-02T17:00:00');
  h.source.history = history(minute('2026-12-02T16:10:00', 605, 630), minute('2026-12-02T17:30:00', 622, 626, 595), minute('2026-12-02T17:31:00', 606));
  h.asked.history.length = 0;
  await h.go('2026-12-02T18:30:00'); // 睡醒
  await h.after(120);
  assert.deepEqual([h.asked.history, await hits(h)], [[], []], '等最後那一分鐘收完、來源更新');
  await recovered(h);
  assert.deepEqual(h.asked.history.map((r) => [r.instrument, r.start, r.end]), [[US, '2026-12-02', '2026-12-02']]);
  assert.deepEqual(await hits(h), [['trigger', 'up', '2026-12-02', 'backfill', '12-02T17:00', '12-02T18:30']]);
  assert.match(h.pushed.join(), /行情中斷（06:00～07:30）時碰到，晚到/);
  assert.deepEqual(h.pushed.filter((p) => p.includes('曾中斷')), [], '盤外不推行情中斷');
  await h.deal('2026-12-02T18:40:00', 585);
  await h.done();
  assert.equal(h.pushed.at(-1)!.includes('晚到'), false, '比過了，之後的成交不標晚到');
});

test('補不到的標「判斷不了」：試 3 次，一條一天一次；查到了就不標', async (t) => {
  const h = await startUs(t, '2026-12-02T17:00:00', { jump: false, viewing: [TW] });
  await create(h, 'up', 'price.gte', usd(620), true);
  await h.walkTo('2026-12-02T17:05:00');
  h.asked.history.length = 0;
  await h.go('2026-12-02T18:00:00');
  await recovered(h);
  assert.deepEqual([h.asked.history.length, await hits(h)], [1, []]);
  await recovered(h);
  assert.deepEqual([h.asked.history.length, await hits(h)], [2, []]);
  await recovered(h, 180);
  assert.deepEqual([h.asked.history.length, await hits(h)], [3, [['unsure', 'up', '2026-12-02', 'backfill', '12-02T17:05', '12-02T18:00']]]);
  assert.match(h.pushed.at(-1)!, /判斷不了行情中斷（06:05～07:00）時有沒有碰到/);
  await h.go('2026-12-02T19:00:00');
  await recovered(h);
  h.source.history = history(minute('2026-12-02T18:30:00', 610));
  await recovered(h);
  await recovered(h, 180);
  assert.equal((await hits(h)).length, 1);
});

test('從盤後睡過換日：前一天的照那時候的價位比、記在那一天；夜盤的照今天的比', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00', { jump: false, viewing: [TW] });
  await create(h, 'once', 'price.gte', usd(640));
  await create(h, 'c5', 'change.gte', 500, true); // 600 → 630；換日之後 605 → 635.25
  await create(h, 'low', 'price.lte', usd(580), true);
  await h.deal('2026-12-02T15:59:00', 605);
  await h.walkTo('2026-12-02T17:00:00');
  h.source.history = history(minute('2026-12-02T19:00:00', 610, 632), minute('2026-12-02T21:30:00', 600, 634, 575), minute('2026-12-02T21:40:00', 600, 641), minute('2026-12-02T21:50:00', 700));
  h.source.dated = () => undefined;
  await h.go('2026-12-02T22:30:00');
  assert.equal(h.snap()!.day, '2026-12-03');
  await recovered(h);
  assert.deepEqual((await hits(h)).sort((a, b) => String(a[1]).localeCompare(String(b[1]))).map((e) => e.slice(0, 4)), [
    ['trigger', 'c5', '2026-12-02', 'backfill'], ['trigger', 'c5', '2026-12-03', 'backfill'], ['trigger', 'low', '2026-12-03', 'backfill'], ['trigger', 'once', '2026-12-03', 'backfill'],
  ]);
  assert.deepEqual((await h.core.alerts.events()).filter((e) => e.alertId === 'c5').map((e) => e.level).sort(), [usd(630), usd(635.25)]);
  assert.deepEqual(h.asked.history.at(-1), { instrument: US, interval: '1m', start: '2026-12-02', end: '2026-12-02' });
});

test('盤外斷線（電腦沒睡）：斷著的時候才設的，只看設好之後的那幾分鐘；正規盤裡斷的不用 1 分 K', async (t) => {
  const h = await startUs(t, '2026-12-02T05:00:00', { jump: false, viewing: [TW] });
  await create(h, 'old', 'price.gte', usd(612));
  h.state('reconnecting');
  await h.walkTo('2026-12-02T05:10:30');
  await create(h, 'new', 'price.gte', usd(611));
  await h.walkTo('2026-12-02T05:20:00');
  h.source.history = history(minute('2026-12-02T05:05:00', 600, 615), minute('2026-12-02T05:10:00', 600, 611), minute('2026-12-02T05:15:00', 600, 610));
  h.state('connected');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e[1]), ['old']);
  h.source.history = history(minute('2026-12-02T10:01:00', 600, 700));
  await h.walkTo('2026-12-02T10:00:00');
  h.state('reconnecting');
  await h.walkTo('2026-12-02T10:03:00');
  h.state('connected');
  h.asked.history.length = 0;
  await recovered(h);
  assert.deepEqual(h.asked.history, []);
});

test('伺服器停著的那段：重開後從資料庫裡最後一根之後判斷', async (t) => {
  const h = await startUs(t, '2026-12-02T16:30:00', { jump: false });
  await create(h, 'up', 'price.gte', usd(620));
  await h.deal('2026-12-02T16:40:10', 600);
  await h.walkTo('2026-12-02T16:42:00');
  await h.core.stop();
  const again = await startUs(t, '2026-12-02T18:00:00', { jump: false, listed: false, viewing: [TW], dir: h.dir, setup(s) { s.history = history(minute('2026-12-02T16:39:00', 600, 650), minute('2026-12-02T17:00:00', 600, 621)); } });
  await recovered(again, 60);
  assert.deepEqual(await hits(again), [['trigger', 'up', '2026-12-02', 'backfill', '12-02T16:41', '12-02T18:01']]);
});

test('接回之後、補判之前的第一筆成交就碰到：標晚到；補判時不再響一次', async (t) => {
  const h = await startUs(t, '2026-12-02T16:30:00', { jump: false, viewing: [TW] });
  await create(h, 'up', 'price.gte', usd(620));
  await h.deal('2026-12-02T16:59:00', 600);
  h.source.history = history(minute('2026-12-02T17:30:00', 622));
  await h.go('2026-12-02T18:00:00');
  await h.after(60);
  await h.done();
  await h.deal('2026-12-02T18:01:10', 621);
  await h.done();
  assert.match(h.pushed.at(-1)!, /晚到/);
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => [e[0], e[1], e[3]]), [['trigger', 'up', 'trade']]);
});

test('接回之後、第一筆成交之前別人加了另一檔美股：這一檔的第一筆照樣標晚到', async (t) => {
  const h = await startUs(t, '2026-12-02T16:30:00', { jump: false, viewing: [TW], setup(s) { s.listed = [TW, US, 'US:NEW']; } });
  await create(h, 'up', 'price.gte', usd(620));
  await h.deal('2026-12-02T16:59:00', 600);
  await h.go('2026-12-02T18:00:00');
  await h.after(60);
  await h.done();
  h.core.setDemand('d3', 'viewing', ['US:NEW']);
  await h.go('2026-12-02T18:01:05');
  await h.until(() => h.core.instrument('US:NEW')?.name === '虛構NEW');
  await h.settle();
  await h.deal('2026-12-02T18:01:10', 621);
  await h.done();
  assert.match(h.pushed.at(-1)!, /晚到/);
});

test('睡著前半分鐘才離開價位的：那一分鐘的 1 分 K 含離開之前的，不算', async (t) => {
  const h = await startUs(t, '2026-12-02T16:30:00', { jump: false, viewing: [TW] });
  await h.deal('2026-12-02T16:59:10', 630);
  await create(h, 'up', 'price.gte', usd(620));
  await h.deal('2026-12-02T16:59:30', 610);
  await h.tick();
  h.source.history = history(minute('2026-12-02T16:59:00', 610, 630), minute('2026-12-02T17:10:00', 611));
  await h.go('2026-12-02T18:00:00');
  await recovered(h);
  assert.deepEqual([h.asked.history.length > 0, await hits(h)], [true, []]);
});

test('只在前一個交易日碰到的，今天照樣在盯；換過參考價，今天響過的不重新定邊', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00', { jump: false, viewing: [TW] });
  await create(h, 'c5', 'change.gte', 500, true);
  await h.deal('2026-12-02T15:59:00', 600);
  await h.walkTo('2026-12-02T17:00:00');
  h.source.history = history(minute('2026-12-02T19:00:00', 610, 632), minute('2026-12-02T21:30:00', 600));
  h.source.dated = () => undefined;
  await h.go('2026-12-02T22:30:00');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e[2]), ['2026-12-02']);
  assert.deepEqual(h.alertsNow(), [['c5', 'pending', true, usd(630)]]);
  await h.deal('2026-12-02T22:40:00', 631);
  await h.done();
  assert.deepEqual((await hits(h)).map((e) => [e[2], e[3]]), [['2026-12-02', 'backfill'], ['2026-12-03', 'trade']]);
  h.send({ type: 'instrumentDay', v: 0, source: 'fake', ts: h.now(), instrument: US, tradingDay: '2026-12-03', referencePrice: usd(700) });
  await h.done();
  assert.equal(h.snap()!.ref, usd(700));
  assert.deepEqual(h.alertsNow(), [['c5', 'met', true, usd(630)]]);
});

test('重開時最後還在收資料的時間只看 1 分 K，不看日 K；正規盤的 1 分 K 不拿來補判（那一段走快照）', async (t) => {
  const h = await startUs(t, '2026-12-01T18:30:00', { jump: false });
  await create(h, 'up', 'price.gte', usd(620));
  await create(h, 'high', 'price.gte', usd(650));
  await h.deal('2026-12-01T19:00:10', 600);
  await h.walkTo('2026-12-01T19:02:00');
  await h.storage.importDailyBars([{ ...minute('2026-12-02T00:00:00', 600), interval: '1d' }]);
  await h.core.stop();
  const again = await startUs(t, '2026-12-02T17:00:00', { jump: false, viewing: [TW], dir: h.dir, setup(s) { s.history = history(minute('2026-12-01T19:30:00', 621), minute('2026-12-02T10:00:00', 651)); } });
  await recovered(again, 60);
  assert.deepEqual((await hits(again)).filter((e) => e[0] === 'trigger').map((e) => [e[1], e[2], e[4]]), [['up', '2026-12-01', '12-01T19:01']]);
});

test('晚到只標到比過為止：前一段比完時，後一段的還留著；接回之後才改過的、換日之後的、接回之後第二筆才碰到的不標', async (t) => {
  for (const how of ['second', 'edited', 'nextDay', 'secondTrade'] as const) {
    const h = await startUs(t, how === 'nextDay' ? '2026-12-02T20:40:00' : '2026-12-02T16:30:00', { jump: false, viewing: [TW] });
    h.source.dated = () => undefined;
    await create(h, 'up', 'price.gte', usd(620), true);
    if (how !== 'nextDay') await h.deal('2026-12-02T16:31:00', 600);
    const cut = async (seconds: number) => { h.state('reconnecting'); await h.after(seconds); h.state('connected'); await h.after(30); await h.done(); };
    let free!: () => void;
    if (how === 'second') {
      h.source.history = history(minute('2026-12-02T16:31:00', 601));
      await cut(60);
      const gate = new Promise<void>((r) => { free = r; });
      h.source.historyGate = () => gate;
      await h.after(120);
      await h.until(() => h.asked.history.length === 1);
      await h.after(60);
      h.state('reconnecting');
      await h.after(60);
      h.state('connected');
      await h.after(30);
      free();
      await h.done();
    } else {
      if (how === 'nextDay') await h.walkTo('2026-12-02T20:57:30');
      await cut(60);
      if (how === 'secondTrade') h.send({ type: 'trade', v: 0, instrument: US, source: 'fake', ts: h.now(), price: usd(601), size: 1, side: 'unknown' });
      if (how === 'edited') assert.ok((await h.alert({ op: 'update', alertId: 'up', revision: h.core.alerts.list()[0]!.revision, value: usd(615), ifMet: true })).ok);
    }
    if (how === 'nextDay') { h.source.dated = () => '2026-12-03'; await h.walkTo('2026-12-02T21:00:00'); await h.core.rolled(); }
    h.send({ type: 'trade', v: 0, instrument: US, source: 'fake', ts: h.now(), price: usd(625), size: 1, side: 'unknown' });
    await h.done();
    assert.equal(h.pushed.length > 0 && h.pushed.at(-1)!.includes('晚到'), how === 'second', `${how} ${h.pushed.at(-1)}`);
    assert.equal((await hits(h)).length, 1, how);
    await h.core.stop();
  }
});

test('睡過一整個交易日：中間那一天碰到的（含正規盤）也補判，記在那一天；漲跌幅的不知道那天的價位，標「判斷不了」', async (t) => {
  const h = await startUs(t, '2026-12-01T15:50:00', { jump: false, viewing: [TW] });
  await create(h, 'once', 'price.gte', usd(640));
  await create(h, 'each', 'price.gte', usd(630), true);
  await create(h, 'c5', 'change.gte', 500, true);
  await create(h, 'low', 'price.lte', usd(500));
  await h.deal('2026-12-01T15:59:00', 600);
  await h.walkTo('2026-12-01T17:00:00');
  h.source.history = history(minute('2026-12-01T19:30:00', 600, 600, 499), minute('2026-12-01T21:30:00', 601), minute('2026-12-02T11:00:00', 610, 645), minute('2026-12-02T18:00:00', 610), minute('2026-12-02T21:30:00', 602));
  await h.go('2026-12-02T22:30:00');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e.slice(0, 3)).sort((a, b) => String(a[1]).localeCompare(String(b[1]))), [
    ['unsure', 'c5', '2026-12-02'], ['trigger', 'each', '2026-12-02'], ['trigger', 'low', '2026-12-01'], ['trigger', 'once', '2026-12-02'],
  ]);
});

test('睡過好幾天：來源還沒給今天的參考價，今天的標「判斷不了」；休市那天的 K 不算；每天重新啟用的，那天第一根就到了的不算；推播寫得出是哪一天', async (t) => {
  const h = await startUs(t, '2026-11-30T15:50:00', { jump: false, viewing: [TW], closed: ['2026-12-03'] });
  await create(h, 'each', 'price.gte', usd(630), true);
  await create(h, 'gone', 'price.gte', usd(690));
  await h.deal('2026-11-30T15:59:00', 600);
  await h.walkTo('2026-11-30T17:00:00');
  h.source.dated = () => undefined;
  h.source.history = history(minute('2026-12-01T10:00:00', 640, 645), minute('2026-12-02T10:00:00', 610), minute('2026-12-02T11:00:00', 610, 645), minute('2026-12-03T10:00:00', 700), minute('2026-12-04T05:00:00', 660));
  await h.go('2026-12-04T06:00:00');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e.slice(0, 3)), [['trigger', 'each', '2026-12-02']], '碰到了就不再標判斷不了');
  assert.match(h.pushed.at(-1)!, /行情中斷（12\/01 06:00～12\/04 19:00）時 12\/02 那個交易日碰到，晚到/);
});

test('睡過換日、來源還沒給今天的參考價：今天碰到的不知道價位，標「判斷不了」', async (t) => {
  const h = await startUs(t, '2026-12-01T15:50:00', { jump: false, viewing: [TW] });
  await create(h, 'each', 'price.gte', usd(630), true);
  await create(h, 'once', 'price.gte', usd(650));
  await h.deal('2026-12-01T15:59:00', 600);
  await h.walkTo('2026-12-01T17:00:00');
  h.source.dated = () => undefined;
  h.source.history = history(minute('2026-12-02T10:00:00', 610), minute('2026-12-02T21:30:00', 600, 640));
  await h.go('2026-12-02T22:30:00');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e.slice(0, 3)), [['unsure', 'each', '2026-12-03']]);
});

test('關機很久：最多往回看 7 天', async (t) => {
  const h = await startUs(t, '2026-11-30T15:50:00', { jump: false, viewing: [TW] });
  await create(h, 'old', 'price.gte', usd(630));
  await create(h, 'new', 'price.gte', usd(610));
  await h.deal('2026-11-30T15:59:00', 600);
  await h.walkTo('2026-11-30T17:00:00');
  h.source.history = history(minute('2026-12-02T10:59:00', 640), minute('2026-12-02T11:05:00', 611));
  h.asked.history.length = 0;
  await h.go('2026-12-09T11:00:00');
  await recovered(h);
  assert.deepEqual((await hits(h)).map((e) => e.slice(0, 3)), [['trigger', 'new', '2026-12-02']]);
  assert.deepEqual(h.asked.history.filter((r) => r.instrument === US).map((r) => [r.start, r.end])[0], ['2026-12-02', '2026-12-09']);
});

test('正規盤前後斷線、睡著：「行情中斷」只從正規盤開盤算起', async (t) => {
  for (const slept of [false, true]) {
    const h = await startUs(t, '2026-12-02T09:00:00', { jump: false, viewing: [US] });
    await create(h, 'up', 'price.gte', usd(700), true);
    await h.walkTo('2026-12-02T09:10:00');
    h.pushed.length = 0;
    if (slept) await h.go('2026-12-02T09:34:00');
    else {
      h.state('reconnecting');
      await h.walkTo('2026-12-02T09:34:00');
      h.state('connected');
    }
    await h.after(60);
    await h.done();
    assert.match(h.pushed.join(), /中斷 \d 分鐘（22:30～22:34）|行情曾中斷.*22:30/);
    await h.core.stop();
  }
});
