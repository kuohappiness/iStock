// 美股第 1 段 1b：真的美股規則（modules/market-us）在核心裡跑（docs/tasks/us-stocks.md 第 1 段第 3、4、5、9 點）。台股用模擬行情的 SIM
// 一起跑，看它不受影響。時刻寫美東的（ny）；2026-12 是冬令，台北＝美東＋13 小時。行情是自編的，價格是 4 位小數的整數（100 元＝1,000,000）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily, deal, minutes, ny, startUs, TW, US, usd, usDay } from './support/us-core.ts';
import { localTextToMicros, localToMicros, marketOf, microsToLocalText } from '@istock/model';
import { startTwo, trade, turn } from './support/two-markets.ts';

test('一整天：盤外只改最新價，開高低與日 K 只算正規盤；16:00:03 的收盤那一筆併進 15:59，盤後停在它；換日時它就是參考價，不等來源', async (t) => {
  const h = await startUs(t, '2026-12-01T20:30:00');
  assert.equal(usDay(h), '2026-12-01');
  await h.deal('2026-12-01T21:00:00.500', 601, { marketSession: 'overnight' });
  assert.equal(usDay(h), '2026-12-02', '夜盤第一筆就換日');
  await h.core.rolled();
  assert.deepEqual(h.snap(), { day: '2026-12-02', ref: usd(600), last: usd(601), regular: undefined, open: undefined, high: undefined, low: undefined, volume: 1 });
  await h.deal('2026-12-02T03:00:00', 650);
  await h.deal('2026-12-02T08:00:00', 550, { marketSession: 'pre' });
  assert.deepEqual([h.snap()!.last, h.snap()!.high, h.snap()!.low], [usd(550), undefined, undefined]);
  await h.deal('2026-12-02T09:30:00.100', 602, { marketSession: 'regular' });
  await h.deal('2026-12-02T12:00:00', 610, { marketSession: 'regular' });
  await h.deal('2026-12-02T14:00:00', 599, { marketSession: 'regular' });
  await h.deal('2026-12-02T15:59:59', 604, { marketSession: 'regular' });
  assert.deepEqual([h.snap()!.last, h.snap()!.regular], [usd(604), usd(604)], '正規盤中等於最新價');
  // 盤後的第一筆先到，收盤那一筆才到、時間還比較早
  await h.deal('2026-12-02T16:00:05', 606, { marketSession: 'post' });
  h.send(deal('2026-12-02T16:00:03', 605, { marketSession: 'regular', size: 1000 }));
  await h.tick();
  assert.deepEqual(h.snap(), { day: '2026-12-02', ref: usd(600), last: usd(606), regular: usd(605), open: usd(602), high: usd(610), low: usd(599), volume: 1008 });
  await h.deal('2026-12-02T18:00:00', 700, { marketSession: 'post' });
  assert.deepEqual([h.snap()!.last, h.snap()!.regular, h.snap()!.high], [usd(700), usd(605), usd(610)], '盤後創新高，當天最高不變');
  const changeAfter = h.snap()!.last! / h.snap()!.regular!;
  assert.deepEqual(minutes(h).slice(-3), [['12-02T15:59', 605], ['12-02T16:00', 606], ['12-02T18:00', 700]]);
  assert.deepEqual(await daily(h), [], '還沒收完');
  await h.go('2026-12-02T20:05:10');
  await h.go('2026-12-02T20:05:20');
  assert.deepEqual(await daily(h), [['2026-12-02', 602, 610, 599, 605]]);
  // 換日：來源的商品資料一直沒回來，成交照樣進快照，參考價是昨天正規盤的收盤
  const free = h.holdList();
  h.set(ny('2026-12-02T21:00:00.200'));
  h.send(deal('2026-12-02T21:00:00.100', 700, { marketSession: 'overnight' }));
  await turn();
  assert.deepEqual(h.snap(), { day: '2026-12-03', ref: usd(605), last: usd(700), regular: undefined, open: undefined, high: undefined, low: undefined, volume: 1 });
  assert.equal(h.snap()!.last! / h.snap()!.ref, changeAfter, '同一個價格，換日前後的漲跌一樣');
  h.source.dated = () => undefined; // 來源還沒有新的一天的
  free();
  await h.until(() => h.core.status().markets!.us!.referencesMissing !== undefined);
  assert.deepEqual([h.snap()!.ref, h.snap()!.last, h.snap()!.volume], [usd(605), usd(700), 1], '來源沒有的照樣用手上的；換日途中的那一筆不重算');
});

test('1 分 K 的量用累計量相減：零股不推，照每一筆加起來會少', async (t) => {
  const h = await startUs(t, '2026-12-01T20:30:00');
  await h.deal('2026-12-02T09:29:50', 600, { size: 100, cumVolume: 5000 });
  await h.deal('2026-12-02T09:30:01', 601, { size: 100, cumVolume: 5400, marketSession: 'regular' });
  await h.deal('2026-12-02T09:30:30', 602, { size: 200, cumVolume: 6000, marketSession: 'regular' });
  assert.deepEqual(h.core.bars.bars(US).map((b) => b.volume), [100, 1000], '盤前最後一筆之後的 400 股都算在 09:30');
});

test('台股、台指期的 1 分 K 照每一筆加起來，帶著累計量也不相減', async (t) => {
  for (const venue of ['TWSE', 'TPEX', 'TAIFEX', 'SIM'] as const) assert.equal(marketOf(venue).rules.partialTrades, undefined, venue);
  const h = await startUs(t, '2026-12-01T20:30:00', { viewing: [TW] });
  for (const [text, cumVolume] of [['2026-12-01T21:00:10', 5000], ['2026-12-01T21:00:20', 5400], ['2026-12-01T21:01:10', 9000]] as const) {
    h.set(ny(text));
    h.send({ ...trade(TW, ny(text), 10_000), size: 100, cumVolume });
    await h.tick();
  }
  assert.deepEqual(h.core.bars.bars(TW).map((b) => b.volume), [200, 100]);
});

test('提早收盤（2026-12-24 正規盤到 13:00、盤後到 17:00）：日 K 合得出來', async (t) => {
  const h = await startUs(t, '2026-12-23T20:30:00');
  await h.deal('2026-12-23T21:00:00', 590);
  await h.deal('2026-12-24T09:30:00', 600);
  await h.deal('2026-12-24T12:59:00', 603);
  await h.deal('2026-12-24T13:00:03', 604, { marketSession: 'regular' });
  await h.deal('2026-12-24T14:00:00', 620);
  await h.go('2026-12-24T17:05:10');
  await h.go('2026-12-24T17:05:20');
  assert.deepEqual(await daily(h), [['2026-12-24', 600, 604, 600, 604]]);
});

test('日 K：只缺盤外的那一段，照樣合；缺到正規盤的不寫', async (t) => {
  for (const [from, to, written] of [['16:30', '16:40', true], ['11:00', '11:10', false]] as const) {
    const h = await startUs(t, '2026-12-01T20:30:00', { viewing: [TW] });
    h.core.setDemand('d2', 'watchlist', [US]);
    await h.settle();
    await h.deal('2026-12-01T21:00:00', 600);
    await h.deal('2026-12-02T09:30:00', 600);
    const cut = async (state: 'reconnecting' | 'connected', clock: string) => { h.set(ny(`2026-12-02T${clock}:00`)); h.state(state); await h.tick(); };
    if (written) await h.deal('2026-12-02T15:59:00', 602);
    await h.go(`2026-12-02T${from}:00`);
    await cut('reconnecting', from);
    await cut('connected', to);
    await h.deal(`2026-12-02T${to}:01`, 601);
    if (!written) await h.deal('2026-12-02T15:59:00', 602);
    await h.go('2026-12-02T20:05:10');
    await h.go('2026-12-02T20:05:20');
    assert.deepEqual((await daily(h)).length, written ? 1 : 0, from);
    await h.core.stop();
  }
});

test('來源給的昨收和手上的收盤不同（分割那天）：改用來源的，已經收到的成交留著；漲跌幅的提醒重新換算，不會照舊的參考價響', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00');
  await h.alert({ op: 'create', alertId: 'drop', instrument: US, condition: 'change.lte', value: 1_000, daily: true });
  await h.deal('2026-12-02T15:59:00', 600);
  await h.go('2026-12-02T20:30:00');
  h.source.reference = (id) => (id === US ? usd(300) : undefined);
  const free = h.holdList();
  await h.deal('2026-12-02T21:00:01', 299); // 一股分成兩股之後的價格
  assert.deepEqual([h.snap()!.ref, h.snap()!.last], [usd(600), usd(299)]);
  free();
  await h.until(() => h.snap()!.ref === usd(300));
  await h.core.rolled();
  await h.tick();
  await h.done();
  assert.equal(h.snap()!.last, usd(299));
  assert.deepEqual([h.pushed, h.alertsNow()], [[], [['drop', 'pending', true, usd(270)]]]);
  // 來源後來才換：先照手上的算，換了就重新換算
  await h.deal('2026-12-03T15:59:00', 300);
  h.source.dated = (id) => (id === US ? undefined : '2026-12-04');
  await h.deal('2026-12-03T21:00:01', 299);
  await h.until(() => h.core.status().markets!.us!.referencesMissing !== undefined);
  assert.deepEqual(h.alertsNow(), [['drop', 'pending', true, usd(270)]]);
  h.send({ type: 'instrumentDay', v: 0, source: 'fake', ts: h.now(), instrument: US, tradingDay: '2026-12-04', referencePrice: usd(400) });
  await h.done();
  assert.deepEqual([h.snap()!.ref, h.alertsNow()], [usd(400), [['drop', 'met', true, usd(360)]]], '已經低於新的價位：要先離開再回來才響');
  assert.deepEqual(h.pushed, []);
});

test('台北 08:00～09:00 美股還在盤後：台股參考價沒換好照樣重新登入', async (t) => {
  const h = await startUs(t, '2026-12-01T18:30:00', { setup(s) { s.dated = (id) => (id === TW ? '2026-12-01' : '2026-12-02'); } }); // 台北 12-02 07:30
  let relogins = 0;
  h.source.relogin = () => { relogins++; return true; };
  await h.deal('2026-12-01T18:59:00', 600);
  await h.tick('2026-12-02T08:00:01');
  assert.equal(h.core.tradingDay, '2026-12-02');
  assert.equal(relogins, 1);
});

test('盤中才做的事只看正規盤：盤外斷線不算「行情中斷」、不看行情停了沒有；正規盤照樣', async (t) => {
  for (const [begin, from, to, titles] of [
    ['05:00', '05:01', '05:03', []], ['17:00', '17:01', '17:03', []],
    ['10:00', '10:01', '10:03', ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']],
  ] as const) {
    const h = await startUs(t, `2026-12-02T${begin}:00`, { jump: false, viewing: [US], setup(x) { x.snapshot = () => ({ volume: 1, last: usd(600) }); } });
    await h.alert({ op: 'create', alertId: 'up', instrument: US, condition: 'price.gte', value: usd(700), daily: true });
    await h.walk(ny(`2026-12-02T${from}:00`));
    h.pushed.length = 0; // 開機那一段
    h.state('reconnecting');
    await h.walk(ny(`2026-12-02T${to}:00`));
    h.state('connected');
    await h.walk(ny(`2026-12-02T${to}:30`));
    await h.done();
    assert.deepEqual(h.pushed.map((p) => p.split('｜')[0]), titles, begin);
    await h.core.stop();
  }
});

test('夜盤開始後才標隔天臨時休市：換回前一個交易日、之後那一晚的不收，最新價與正規盤收盤照舊；標錯了取消，那一晚接著收', async (t) => {
  const h = await startUs(t, '2026-12-01T20:30:00');
  await h.alert({ op: 'create', alertId: 'up', instrument: US, condition: 'price.gte', value: usd(700), daily: true });
  await h.deal('2026-12-02T09:30:00', 602);
  await h.deal('2026-12-02T15:59:00', 604);
  await h.go('2026-12-02T20:05:10');
  await h.go('2026-12-02T20:05:20');
  h.source.dated = () => undefined; // 來源還沒有新的一天的，參考價用手上的
  await h.deal('2026-12-02T21:00:10', 610);
  await h.deal('2026-12-02T21:01:10', 611);
  await h.core.rolled();
  assert.deepEqual([usDay(h), h.snap()!.ref], ['2026-12-03', usd(604)]);
  h.calendar.markClosed('US', '2026-12-03');
  await h.core.rolled();
  await h.settle();
  assert.equal(usDay(h), '2026-12-02');
  const kept = { day: '2026-12-02', ref: usd(600), last: usd(604), regular: usd(604), open: usd(602), high: usd(604), low: usd(602), volume: 2 };
  assert.deepEqual(h.snap(), kept);
  await h.deal('2026-12-02T21:10:00', 750);
  await h.done();
  assert.deepEqual([h.snap(), h.pushed], [kept, []], '休市前一晚的成交不算任何一天的');
  assert.deepEqual(await daily(h), [['2026-12-02', 602, 604, 602, 604]], '日 K 不動');
  assert.equal(h.core.bars.pending(US), undefined, '一直在收的，不因為換回來就當成整天都缺');
  // 標錯了：那一晚回到 12-03
  h.calendar.unmarkClosed('US', '2026-12-03');
  await h.go('2026-12-02T21:20:00');
  await h.core.rolled();
  assert.deepEqual([usDay(h), h.snap()!.ref], ['2026-12-03', usd(604)], '參考價照樣是昨天正規盤的收盤');
  await h.deal('2026-12-02T21:20:10', 612);
  assert.deepEqual([h.snap()!.last, h.snap()!.day], [usd(612), '2026-12-03']);
  // 又標一次、這次是真的：休市那天晚上 21:00 起是 12-04 的，參考價還是 12-02 的收盤
  h.calendar.markClosed('US', '2026-12-03');
  await h.core.rolled();
  await h.deal('2026-12-03T21:00:05', 620);
  assert.deepEqual([h.snap()!.day, h.snap()!.ref, h.snap()!.last], ['2026-12-04', usd(604), usd(620)]);
});

test('跨時區的市場換日看除權息：資料庫裡前一天的日 K 照那個市場自己的午夜找得到', async (t) => {
  const X = 'ZONE:X1';
  const clock = (text: string) => microsToLocalText(localTextToMicros(text, 'ZONE'), 'SIM').slice(0, 19);
  const h = await startTwo(t, clock('2026-12-01T17:00:00'), { night: X, core: { sleepGapMicros: 10 ** 15 }, setup(s) { s.snapshot = (id) => (id === X ? undefined : {}); s.reference = (id) => (id === X ? 9_500 : 10_000); } });
  // 美東 12-01 的日 K，start 是美東的午夜（台北是 13:00，不是台北的午夜）
  await h.storage.importDailyBars([{ type: 'bar', v: 0, instrument: X, source: 'fake', ts: h.now(), interval: '1d', start: localToMicros('ZONE', '2026-12-01'), tradingDay: '2026-12-01', open: 10_000, high: 10_000, low: 10_000, close: 10_000, volume: 5, final: true }]);
  await h.tick(clock('2026-12-02T04:00:01'));
  await h.core.rolled();
  assert.equal(h.core.status().markets!.zone!.tradingDay, '2026-12-02');
  assert.deepEqual((await h.storage.loadCorporateActions(X)).map((a) => [a.tradingDay, a.prevClose, a.referencePrice]), [['2026-12-02', 10_000, 9_500]]);
});

test('換日途中（來源的參考價還在問）碰到價位的，問完就響；這時標了隔天休市，那一晚的不響也不算進快照', async (t) => {
  for (const closed of [false, true]) {
    const h = await startUs(t, '2026-12-02T15:50:00');
    await h.alert({ op: 'create', alertId: 'up', instrument: US, condition: 'price.gte', value: usd(620), daily: true });
    await h.deal('2026-12-02T15:59:00', 600);
    await h.go('2026-12-02T20:30:00');
    h.source.dated = () => undefined;
    const free = h.holdList();
    await h.deal('2026-12-02T21:00:01', 625);
    assert.deepEqual(h.pushed, []);
    if (closed) h.calendar.markClosed('US', '2026-12-03');
    free();
    await h.core.rolled();
    await h.done();
    assert.equal(h.pushed.length, closed ? 0 : 1);
    assert.deepEqual([h.snap()!.day, h.snap()!.last], closed ? ['2026-12-02', usd(600)] : ['2026-12-03', usd(625)]);
    await h.core.stop();
  }
});

test('不在任何一段裡的成交（20:30）不收、不送裝置；標了夜盤、早到半秒的那一筆就換日，算隔天的', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00');
  await h.deal('2026-12-02T15:59:00', 600);
  const device = h.core.bus.attach();
  device.subscribe?.(`trade|${US}`);
  await h.deal('2026-12-02T20:30:00', 700);
  assert.deepEqual([h.snap()!.last, minutes(h)], [usd(600), [['12-02T15:59', 600]]]);
  await h.deal('2026-12-02T20:59:59.500', 601, { marketSession: 'overnight' });
  await h.core.rolled();
  assert.deepEqual([usDay(h), h.snap()!.last, minutes(h)], ['2026-12-03', usd(601), [['12-02T21:00', 601]]]);
});

test('有沒有開盤只看正規盤：盤前有成交、開盤 10 分鐘還沒有的照樣說不確定；盤外一筆都沒有不算', async (t) => {
  const state = (h: Awaited<ReturnType<typeof startUs>>) => h.core.status().markets!.us!.market;
  const h = await startUs(t, '2026-12-02T05:00:00', { setup(s) { s.snapshot = (id) => (id === US ? { volume: 5, last: usd(600), ts: localTextToMicros('2026-12-02T04:30:00', 'US') } : {}); } });
  await h.go('2026-12-02T05:30:00');
  assert.equal(state(h), 'normal');
  await h.deal('2026-12-02T09:00:00', 601);
  await h.go('2026-12-02T09:39:00');
  assert.equal(state(h), 'normal');
  await h.go('2026-12-02T09:41:00');
  assert.equal(state(h), 'unknown');
  await h.deal('2026-12-02T09:42:00', 602);
  await h.tick();
  assert.equal(state(h), 'normal');
});

test('盤外很久沒有成交不當成行情停了；正規盤照樣看', async (t) => {
  for (const [begin, stale] of [['17:00', false], ['10:00', true]] as const) {
    const h = await startUs(t, `2026-12-02T${begin}:00`, { jump: false, viewing: [US], core: { staleLimits: { instruments: 1 } }, setup(s) { s.snapshot = (id) => (id === US ? { volume: volume += 100, last: usd(600) } : {}); } });
    await h.deal(`2026-12-02T${begin}:05`, 600);
    for (let i = 0; i < 20; i++) { await h.after(30); await h.core.stale.idle(); }
    assert.equal(h.logs.some((l) => l.startsWith('core.source-stale ')), stale, begin);
    await h.core.stop();
  }
});
let volume = 0;

test('盤外斷線接回後還沒有新的成交：滿 1 分鐘就去補正在看的那一檔', async (t) => {
  const h = await startUs(t, '2026-12-02T16:30:00', { jump: false, viewing: [US] });
  await h.deal('2026-12-02T16:31:00', 600);
  // 一步一步等：開機那一段的回補要在斷線之前問完，不然會等到接回才送出去
  for (let i = 0; i < 18; i++) { await h.after(30); await h.settle(); }
  h.state('reconnecting');
  await h.walkTo('2026-12-02T16:50:00');
  h.asked.history.length = 0;
  h.state('connected');
  await h.after(30);
  assert.equal(h.asked.history.length, 0);
  await h.after(60);
  await h.until(() => h.asked.history.length === 1);
});

test('標了隔天休市、換回前一個交易日之後重開：那一天的參考價還在，不等來源', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00');
  await h.deal('2026-12-02T15:59:00', 604);
  h.source.dated = () => undefined;
  await h.deal('2026-12-02T21:00:10', 610);
  await h.core.rolled();
  h.calendar.markClosed('US', '2026-12-03');
  await h.core.rolled();
  await h.core.stop();
  const again = await startUs(t, '2026-12-02T21:30:00', { dir: h.dir, closed: ['2026-12-03'], setup(s) { s.dated = () => undefined; } });
  assert.deepEqual([usDay(again), again.snap()?.ref], ['2026-12-02', usd(600)]);
});

test('標錯休市、隔天盤中才取消：中間推來的沒收，記成缺口，日 K 等歷史 K 補好才合', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00', { viewing: [US] });
  h.source.dated = () => undefined;
  await h.deal('2026-12-02T15:59:00', 604);
  await h.deal('2026-12-02T21:00:10', 610);
  await h.core.rolled();
  h.calendar.markClosed('US', '2026-12-03');
  await h.core.rolled();
  await h.deal('2026-12-03T09:30:00', 500);
  await h.deal('2026-12-03T10:00:00', 620);
  h.calendar.unmarkClosed('US', '2026-12-03');
  await h.go('2026-12-03T10:05:00');
  await h.core.rolled();
  await h.deal('2026-12-03T10:06:00', 621);
  await h.deal('2026-12-03T15:59:00', 622);
  assert.equal(h.core.bars.pending(US)?.tradingDay, '2026-12-03');
  await h.go('2026-12-03T20:05:10');
  await h.go('2026-12-03T20:05:20');
  assert.deepEqual((await daily(h)).filter(([day]) => day === '2026-12-03'), [], '少一段的不寫');
});

test('換回前一個交易日：參考價是核心自己帶的、來源在收盤後又給過一次的，快照都原樣放回來', async (t) => {
  for (const offered of [false, true]) {
    const h = await startUs(t, '2026-12-01T15:50:00');
    h.source.dated = () => undefined;
    await h.deal('2026-12-01T15:59:00', 600);
    await h.deal('2026-12-01T21:00:10', 601);
    await h.deal('2026-12-02T15:59:00', 604);
    if (offered) { h.set(ny('2026-12-02T18:00:00')); h.send({ type: 'instrumentDay', v: 0, source: 'fake', ts: h.now(), instrument: US, tradingDay: '2026-12-02', referencePrice: usd(599) }); await h.tick(); }
    const before = h.snap();
    await h.deal('2026-12-02T21:00:10', 610);
    await h.core.rolled();
    h.calendar.markClosed('US', '2026-12-03');
    await h.core.rolled();
    assert.deepEqual([h.snap(), before!.last, before!.ref], [before, usd(604), usd(offered ? 599 : 600)]);
    await h.deal('2026-12-03T21:00:05', 620);
    assert.deepEqual([h.snap()!.day, h.snap()!.ref, h.snap()!.last], ['2026-12-04', usd(604), usd(620)]);
    await h.core.stop();
  }
});

test('睡過一整個交易日：不拿兩天前的收盤當參考價，等來源給', async (t) => {
  const h = await startUs(t, '2026-12-01T15:50:00');
  await h.deal('2026-12-01T15:59:00', 604);
  h.source.dated = () => undefined;
  await h.deal('2026-12-02T21:00:10', 610);
  await h.core.rolled();
  assert.deepEqual([usDay(h), h.snap()?.ref], ['2026-12-03', undefined]);
});

test('換日時清單查不到，之後查到了：這段時間收到的成交還在', async (t) => {
  const h = await startUs(t, '2026-12-02T15:50:00');
  await h.deal('2026-12-02T15:59:00', 604);
  await h.go('2026-12-02T20:30:00');
  h.source.listFails = true;
  await h.deal('2026-12-02T21:00:10', 610);
  await h.core.rolled();
  await h.deal('2026-12-02T21:00:20', 611);
  h.source.listFails = false;
  h.source.dated = () => undefined;
  for (let i = 0; i < 40; i++) await h.after(60);
  assert.deepEqual([h.snap()!.last, h.snap()!.ref, h.snap()!.volume], [usd(611), usd(604), 2]);
});
