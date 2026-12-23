// 台指期第 3 段（docs/tasks/taifex-futures.md）的核心那一半，用真的期貨市場規則加自編的行情：
// 來源在盤中才給得出今天的參考價（15:00 開盤時商品資料還沒換）；夜盤行情停了卻沒斷線的偵測。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { InstrumentDay } from '@istock/sdk';
import { FUTURE, startTwo, time, trade, TW } from './support/two-markets.ts';

const reference = (tradingDay: string, referencePrice: number): InstrumentDay => ({ type: 'instrumentDay', v: 0, source: 'fake', ts: 0, instrument: FUTURE, tradingDay, referencePrice });
const minute = (day: string, h: number, m: number, s: number) => `${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;

for (const first of ['先收到成交才換日', '時鐘先走到才換日'] as const) {
  test(`15:00 商品資料還是前一天的：第一筆成交帶來的參考價馬上用（${first}）；快照、提醒、不再重查，重開也還在`, async (t) => {
    let listed = '2026-12-01';
    const h = await startTwo(t, '2026-12-01T14:58:00', { night: FUTURE, setup(s) { s.dated = (id) => (id === FUTURE ? listed : '2026-12-01'); s.snapshot = (id) => (id === TW ? {} : undefined); } });
    await h.alert({ op: 'create', alertId: 'up', instrument: FUTURE, condition: 'change.gte', value: 300, daily: true });
    if (first === '時鐘先走到才換日') {
      await h.tick('2026-12-01T15:00:00');
      assert.equal(h.core.status().markets?.taifex?.referencesMissing?.tries, 0, '參考價還沒有');
      assert.equal(h.core.snapshots.get(FUTURE), undefined);
    }
    h.set('2026-12-01T15:00:01');
    h.told.length = 0;
    h.send(reference('2026-12-02', 10_200), trade(FUTURE, '2026-12-01T15:00:01', 10_450, 3));
    await h.core.rolled();
    await h.settle();
    const snap = h.core.snapshots.get(FUTURE)!;
    assert.deepEqual([snap.tradingDay, snap.referencePrice, snap.last, snap.volume], ['2026-12-02', 10_200, 10_450, 3]);
    assert.equal(h.core.status().markets?.taifex?.referencesMissing, undefined, '不用再查');
    assert.ok(h.told.some(([key]) => key === 'tradingDay'), '請裝置重拿清單與快照');
    // 漲 3% 照新的參考價算：10,450 還沒到，10,506 到了
    assert.equal(h.core.alerts.list()[0]!.level, 10_506);
    h.send(trade(FUTURE, '2026-12-01T15:00:02', 10_506));
    await h.until(() => h.core.alerts.list()[0]!.side === 'met');
    const lists = h.asked.lists.length;
    await h.walk('2026-12-01T15:25:00');
    assert.equal(h.asked.lists.length, lists);
    assert.equal(h.core.snapshots.get(TW)!.tradingDay, '2026-12-01', '台股不動');
    await h.core.stop();
    listed = '2026-12-01';
    const again = await startTwo(t, '2026-12-01T15:30:00', { night: FUTURE, dir: h.dir, setup(s) { s.dated = () => listed; s.snapshot = () => undefined; } });
    assert.equal(again.core.snapshots.get(FUTURE)!.referencePrice, 10_200);
  });
}

test('15:00 換日時清單整個查不到：成交帶來的參考價先用，清單照樣再查（換約看清單的）', async (t) => {
  const h = await startTwo(t, '2026-12-01T14:58:00', { night: FUTURE, setup(s) { s.snapshot = (id) => (id === TW ? {} : undefined); } });
  await h.walk('2026-12-01T14:59:30');
  h.source.listFails = true;
  h.set('2026-12-01T15:00:01');
  h.send(reference('2026-12-02', 10_200), trade(FUTURE, '2026-12-01T15:00:01', 10_450));
  await h.core.rolled();
  await h.settle();
  assert.equal(h.core.snapshots.get(FUTURE)!.referencePrice, 10_200);
  assert.ok(h.core.status().markets!.taifex!.instrumentsFailure);
  h.source.listFails = false;
  await h.walk('2026-12-01T15:01:00');
  await h.until(() => h.core.status().markets!.taifex!.instrumentsFailure === undefined);
  assert.equal(h.core.snapshots.get(FUTURE)!.referencePrice, 10_200, '還是成交帶來的那一個');
});

test('來源在盤中給的參考價蓋過清單給的（換約之後清單那一份是舊月份的）；前一天的、不是正數的不用', async (t) => {
  const h = await startTwo(t, '2026-12-01T15:10:00', { night: FUTURE, setup(s) { s.snapshot = () => undefined; } });
  h.send(trade(FUTURE, '2026-12-01T15:10:00', 10_300));
  await h.settle();
  assert.equal(h.core.snapshots.get(FUTURE)!.referencePrice, 10_000);
  h.send(reference('2026-12-01', 9_000), reference('2026-12-02', 0));
  assert.equal(h.core.snapshots.get(FUTURE)!.referencePrice, 10_000);
  h.send(reference('2026-12-02', 10_050));
  assert.deepEqual([h.core.snapshots.get(FUTURE)!.referencePrice, h.core.snapshots.get(FUTURE)!.last], [10_050, 10_300]);
  // 隔天不留
  await h.walk('2026-12-01T15:12:00');
  await h.tick('2026-12-02T15:00:00');
  await h.core.rolled();
  await h.settle();
  assert.equal(h.core.snapshots.get(FUTURE)!.referencePrice, 10_000);
});

test('夜盤行情停了卻沒斷線：快照的量變大、成交卻沒來，改成重連中、請來源重連；真的收到才恢復，中間補查', async (t) => {
  let volume = 5;
  const recovered: string[] = [];
  const h = await startTwo(t, '2026-12-01T22:00:00', { night: FUTURE, setup(s) { s.snapshot = (id) => (id === FUTURE ? { volume, last: 10_000, high: 10_000, low: 10_000, open: 10_000 } : { volume: 5 }); } });
  h.core.adapter.recover = (r) => { recovered.push(`${r.evidence}${r.secondary ? '，不是主要市場' : ''}`); };
  h.send(trade(FUTURE, '2026-12-01T22:00:00', 10_000));
  h.asked.snapshots.length = 0;
  for (let i = 1; i <= 8 && h.core.status().source === 'connected'; i++) { volume += 5; await h.tick(minute('2026-12-01', 22, Math.floor(i / 2), i % 2 ? 30 : 0)); await h.core.stale.idle(); }
  assert.equal(h.core.status().source, 'reconnecting');
  assert.deepEqual(recovered, ['missed，不是主要市場']);
  assert.ok(h.asked.snapshots.every((s) => s.endsWith(` ${FUTURE}`)), h.asked.snapshots.join('；'));
  // 台股的資料（收盤後不該有）不算恢復
  h.send(trade(TW, '2026-12-01T22:04:30', 10_000));
  assert.equal(h.core.status().source, 'reconnecting');
  h.set('2026-12-01T22:05:10');
  h.send(trade(FUTURE, '2026-12-01T22:05:10', 10_010));
  assert.equal(h.core.status().source, 'connected');
  await h.settle();
  const gap = h.core.bars.pending(FUTURE)!;
  assert.ok(gap.from <= time('2026-12-01T22:01:00') && gap.to >= time('2026-12-01T22:05:00'), JSON.stringify(gap));
});

test('夜盤只是安靜（量沒變）、或沒有人訂期貨：不當成停了', async (t) => {
  const quiet = await startTwo(t, '2026-12-01T22:00:00', { night: FUTURE, setup(s) { s.snapshot = () => ({ volume: 5, last: 10_000 }); } });
  quiet.send(trade(FUTURE, '2026-12-01T22:00:00', 10_000));
  await quiet.walk('2026-12-01T22:10:00');
  assert.equal(quiet.core.status().source, 'connected');
  // 五檔還在來：連線是好的
  let more = 5;
  const books = await startTwo(t, '2026-12-01T22:00:00', { night: FUTURE, setup(s) { s.snapshot = (id) => (id === FUTURE ? { volume: more += 5, last: 10_000 } : { volume: 5 }); } });
  for (let i = 1; i <= 12; i++) {
    const at = minute('2026-12-01', 22, Math.floor(i / 2), i % 2 ? 30 : 0);
    books.set(at);
    books.send({ type: 'book', v: 0, instrument: FUTURE, source: 'fake', ts: time(at), bids: [{ price: 9_999, size: 1 }], asks: [] });
    await books.tick(at);
    await books.core.stale.idle();
  }
  assert.equal(books.core.status().source, 'connected');
  let volume = 5;
  const none = await startTwo(t, '2026-12-01T22:00:00', { night: FUTURE, viewing: [TW], setup(s) { s.snapshot = () => ({ volume: volume += 5, last: 10_000 }); } });
  await none.walk('2026-12-01T22:10:00');
  assert.equal(none.core.status().source, 'connected');
});

test('換著看哪個市場：08:50 期貨停了，09:00 台股開盤就放掉改看台股；台股停了撐過收盤前試撮，期貨在推也不算恢復', async (t) => {
  let volume = 5;
  const h = await startTwo(t, '2026-12-02T08:46:00', { night: FUTURE, setup(s) { s.snapshot = () => ({ volume, last: 10_000, high: 10_000, low: 10_000, open: 10_000 }); } });
  h.send(trade(FUTURE, '2026-12-02T08:46:00', 10_000));
  const run = async (from: number, to: number, each?: (at: string) => void) => {
    for (let i = from; i <= to; i++) {
      const at = minute('2026-12-02', Math.floor(i / 120), Math.floor((i % 120) / 2), i % 2 ? 30 : 0);
      volume += 5;
      h.set(at);
      each?.(at);
      await h.tick(at);
      await h.core.stale.idle();
    }
  };
  const half = (hour: number, min: number) => hour * 120 + min * 2;
  await run(half(8, 46) + 1, half(8, 52));
  assert.equal(h.core.status().source, 'reconnecting');
  await run(half(8, 52) + 1, half(9, 0));
  assert.equal(h.core.status().source, 'connected', '開始看台股：前一個放掉');
  const recovered: unknown[] = [];
  h.core.adapter.recover = (r) => { recovered.push(r.secondary); };
  await h.tick('2026-12-02T13:20:00');
  h.send(trade(TW, '2026-12-02T13:20:00', 10_000));
  await run(half(13, 20) + 1, half(13, 24), (at) => h.send(trade(FUTURE, at, 10_000)));
  assert.equal(h.core.status().source, 'reconnecting');
  assert.deepEqual([recovered.length > 0, recovered.every((x) => x === undefined)], [true, true], '台股停了');
  await run(half(13, 24) + 1, half(13, 29), (at) => h.send(trade(FUTURE, at, 10_000)));
  assert.equal(h.core.status().source, 'reconnecting', '收盤前試撮還算台股的');
  await run(half(13, 29) + 1, half(13, 31), (at) => h.send(trade(FUTURE, at, 10_000)));
  assert.equal(h.core.status().source, 'connected');
});

test('結算日 13:30 到期的月份停了、快照的量還在變：13:30～13:45 不看期貨，不會重連；15:00 起照樣看', async (t) => {
  let volume = 5;
  const h = await startTwo(t, '2026-12-16T13:25:00', { night: FUTURE, setup(s) { s.snapshot = () => ({ volume, last: 10_000 }); } });
  const recovered: string[] = [];
  h.core.adapter.recover = () => { recovered.push(new Date(h.now() / 1000 + 8 * 3600_000).toISOString().slice(11, 16)); };
  const run = async (from: string, to: string) => {
    h.send(trade(FUTURE, from, 10_000));
    for (let ts = time(from) + 15_000_000; ts < time(to); ts += 15_000_000) { volume += 5; h.set(new Date(ts / 1000 + 8 * 3600_000).toISOString().slice(0, 19)); await h.tick(); await h.core.stale.idle(); }
  };
  await run('2026-12-16T13:29:55', '2026-12-16T13:45:00');
  assert.deepEqual(recovered, []);
  await h.walk('2026-12-16T15:00:30');
  await h.core.rolled();
  await run('2026-12-16T15:01:00', '2026-12-16T15:05:00');
  assert.ok(recovered.length > 0, '夜盤照樣看');
});

test('快收盤的那 15 分鐘：已經在看期貨的接著看；台股到收盤前剛開程式也看', async (t) => {
  for (const [start, id, secondary] of [['2026-12-02T04:40:00', FUTURE, true], ['2026-12-02T13:17:00', TW, undefined]] as const) {
    let volume = 5;
    const h = await startTwo(t, start, { night: FUTURE, setup(s) { s.snapshot = () => ({ volume, last: 10_000 }); } });
    const recovered: unknown[] = [];
    h.core.adapter.recover = (r) => { recovered.push(r.secondary); };
    const run = async (minutes: number, send: boolean) => {
      for (const end = h.now() + minutes * 60_000_000; h.now() < end;) {
        volume += 5;
        h.set(new Date((h.now() + 30_000_000) / 1000 + 8 * 3600_000).toISOString().slice(0, 19));
        if (send) h.send(trade(id, new Date(h.now() / 1000 + 8 * 3600_000).toISOString().slice(0, 19), 10_000));
        await h.tick();
        await h.core.stale.idle();
      }
    };
    await run(id === FUTURE ? 7 : 1, true);
    assert.deepEqual(recovered, []);
    await run(5, false);
    assert.deepEqual([recovered.length > 0, recovered.every((x) => x === secondary)], [true, true], id);
  }
});

test('來源說期貨從昨晚就收不到了（盤中才發現換約）：只有期貨從那時起算缺，台股從現在起', async (t) => {
  const h = await startTwo(t, '2026-12-02T08:50:00', { night: FUTURE });
  const both = async (at: string) => { h.set(at); h.send(trade(TW, at, 10_000), trade(FUTURE, at, 10_000)); await h.tick(); };
  await h.walk('2026-12-02T09:00:00');
  for (const at of ['2026-12-02T09:00:30', '2026-12-02T09:01:20', '2026-12-02T09:02:10']) await both(at);
  assert.equal(h.core.bars.pending(TW), undefined, '台股從開盤就收著');
  const status = (venue: string, ts: number, state: 'reconnecting' | 'connected') => ({ type: 'sourceStatus' as const, v: 0 as const, source: 'fake', ts, venue, state });
  h.send(status('TAIFEX', time('2026-12-01T15:00:00'), 'reconnecting'), status('SIM', h.now(), 'reconnecting'));
  assert.equal(h.core.status().source, 'reconnecting');
  h.send(status('SIM', h.now(), 'connected'), status('TAIFEX', h.now(), 'connected'));
  await both('2026-12-02T09:03:00');
  await both('2026-12-02T09:03:50');
  assert.equal(h.core.bars.pending(TW)!.from, time('2026-12-02T09:02:00'));
  assert.equal(h.core.bars.pending(FUTURE)!.from, time('2026-12-01T15:00:00'));
});
