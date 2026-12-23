// 3-5 世代、3-6 流水號（docs/tasks/skeleton.md 3a 第 1 點）。匯流排本身用寫死的資料測；四種換世代的時機用模擬行情跑核心。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, MarketData, Trade } from '@istock/model';
import { createBus } from '../src/core/bus.ts';
import type { Delivery, QueueItem } from '../src/core/bus.ts';
import { at, startHarness, tempDir } from './harness.ts';

const trade = (instrument: string, ts: number): Trade => ({ type: 'trade', v: 0, instrument, source: 'sim', ts, price: 100, size: 1, side: 'unknown' });
const bar = (instrument: string, start: number, final: boolean, volume: number): Bar => ({
  type: 'bar', v: 0, instrument, source: 'core', ts: start, interval: '1m', start, tradingDay: '2026-12-01', open: 1, high: 1, low: 1, close: 1, volume, final,
});
const data = (items: QueueItem[]) => items.filter((i): i is Delivery => i.type === 'data');

test('3-6 兩檔交錯成交：每一檔的流水號各自連續；同一條資料流兩台裝置收到同樣的號碼', () => {
  const bus = createBus({ bootId: 'b1' });
  const a = bus.attach();
  const b = bus.attach();
  for (const c of [a, b]) { c.subscribe('trade|SIM:A|regular'); c.subscribe('trade|SIM:B|regular'); }
  for (let i = 0; i < 10; i++) bus.publish(trade(i % 3 === 0 ? 'SIM:B' : 'SIM:A', i));
  const got = data(a.take());
  const seqs = (instrument: string) => got.filter((d) => d.data.type === 'trade' && d.data.instrument === instrument).map((d) => d.seq);
  assert.deepEqual(seqs('SIM:A'), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(seqs('SIM:B'), [1, 2, 3, 4]);
  assert.deepEqual(data(b.take()).map((d) => [d.stream, d.seq]), got.map((d) => [d.stream, d.seq]));
  assert.ok(got.every((d) => d.generation === 'b1.1' || d.generation === 'b1.2'));
});

test('3-6 收完的兩根 K 棒在「只留最新」的佇列裡都送到；形成中的只留最新一筆', () => {
  const bus = createBus();
  const c = bus.attach();
  c.subscribe('bar|SIM:A|regular|1m');
  bus.publish(bar('SIM:A', 60, false, 1));
  bus.publish(bar('SIM:A', 60, false, 2));
  bus.publish(bar('SIM:A', 60, true, 3));
  bus.publish(bar('SIM:A', 120, false, 1));
  bus.publish(bar('SIM:A', 120, true, 4));
  bus.publish(bar('SIM:A', 180, false, 5));
  const bars = data(c.take()).map((d) => d.data as Bar);
  assert.deepEqual(bars.map((b) => [b.start, b.final, b.volume]), [[60, true, 3], [120, true, 4], [180, false, 5]]);
});

test('3-5 換世代前排在佇列裡的舊資料沒有送出；換了之後先送 reset、流水號從 1 開始', () => {
  const bus = createBus({ bootId: 'b2' });
  const c = bus.attach();
  c.subscribe('trade|SIM:A|regular');
  c.subscribe('trade|SIM:B|regular');
  bus.publish(trade('SIM:A', 1));
  bus.publish(trade('SIM:A', 2));
  bus.publish(trade('SIM:B', 3));
  bus.renew(['trade|SIM:A|regular']);
  bus.publish(trade('SIM:A', 4));
  const items = c.take();
  const a = items.filter((i) => i.type !== 'control' && i.stream === 'trade|SIM:A|regular');
  assert.deepEqual(a.map((i) => (i.type === 'data' ? ['data', i.generation, i.seq, i.data.ts] : i.type === 'reset' ? ['reset', i.generation] : [])), [['reset', 'b2.3'], ['data', 'b2.3', 1, 4]]);
  assert.equal(data(items).filter((d) => d.stream === 'trade|SIM:B|regular').length, 1, '別的資料流不受影響');
});

test('3-5 四種時機都換世代：伺服器重開、換日、保留時間過了又重訂、來源斷線後重連', async (t) => {
  const dir = tempDir(t);
  const sim = { disconnect: { at: '10:30:30', seconds: 60 } };
  const h = await startHarness({ dir, start: at('09:30:00'), sim, core: { retentionMicros: 60_000_000 } });
  const id = h.sim.market.instruments[4]!.id;
  const stream = `trade|${id}|regular`;
  const generation = () => h.core.bus.stream(stream)?.generation;
  const seen: string[] = [];
  const note = () => { const g = generation(); if (g && seen.at(-1) !== g) seen.push(g); };

  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('09:31:00'));
  note();
  // 保留時間內又要：不換世代。
  h.core.removeDevice('d1');
  await h.advance(at('09:31:30'));
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('09:32:00'));
  note();
  assert.equal(seen.length, 1, '保留中接回來的不換世代');
  // 保留時間過了才又要：換。
  h.core.removeDevice('d1');
  await h.advance(at('09:34:00'));
  await h.settle();
  assert.ok(!h.core.subscriptions.units().some((u) => u.instrument === id), '保留時間到才退訂');
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('09:35:00'));
  note();
  assert.equal(seen.length, 2);
  // 來源斷線後重連：換。
  await h.advance(at('10:32:00'), 2_000_000);
  note();
  assert.equal(seen.length, 3);
  // 換日：換，流水號從 1 開始。
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  await h.settle();
  note();
  assert.equal(seen.length, 4);
  assert.equal(h.core.bus.stream(stream)?.seq, 0);
  await h.advance(at('09:00:30', '2026-12-02'));
  assert.ok((h.core.bus.stream(stream)?.seq ?? 0) >= 1);
  await h.stop();
  // 伺服器重開：新的世代（啟動的代碼不同）。
  const again = await startHarness({ dir, start: at('09:01:00', '2026-12-02') });
  again.core.setDemand('d1', 'viewing', [id]);
  await again.settle();
  await again.advance(at('09:02:00', '2026-12-02'));
  const after = again.core.bus.stream(stream)?.generation;
  assert.ok(after && !seen.includes(after));
  assert.notEqual(after.split('.')[0], seen[0]!.split('.')[0]);
  await again.stop();
  assert.ok(seen.every((g) => /^[0-9a-f]{8}\.\d+$/.test(g)));
});

test('3-5 換日時，裝置佇列裡前一天還沒送出的一律丟掉', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: at('13:20:00') });
  const id = h.sim.market.instruments[1]!.id;
  const consumer = h.core.bus.attach();
  for (const s of h.core.streamsFor('viewing', id)) consumer.subscribe(s);
  h.core.setDemand('d1', 'viewing', [id]);
  await h.settle();
  await h.advance(at('13:29:00'));
  assert.ok(consumer.events > 0, '佇列裡有前一天的成交');
  await h.advance(at('08:00:01', '2026-12-02'), 60_000_000);
  const items = consumer.take();
  const old = items.filter((i): i is Delivery => i.type === 'data' && (i.data as MarketData).ts < at('08:00:00', '2026-12-02'));
  assert.deepEqual(old, []);
  assert.ok(items.some((i) => i.type === 'reset'));
  await h.stop();
});

test('3-6 一台裝置佇列裡的逐筆滿了：那一台溢出（之後什麼都收不到、通知呼叫的人斷線），不默默丟掉；別台照樣收', () => {
  const bus = createBus();
  let overflows = 0;
  const slow = bus.attach({ maxEvents: 3, onOverflow: () => { overflows++; } });
  const other = bus.attach();
  for (const c of [slow, other]) c.subscribe('trade|SIM:A|regular');
  for (let i = 0; i < 5; i++) bus.publish(trade('SIM:A', i));
  assert.equal(overflows, 1);
  assert.equal(slow.overflowed, true);
  assert.deepEqual(slow.take(), [], '溢出之後佇列清掉，不送少了幾筆的資料');
  bus.publish(trade('SIM:A', 9));
  assert.deepEqual(slow.take(), []);
  assert.equal(overflows, 1, '只通知一次');
  assert.deepEqual(data(other.take()).map((d) => d.seq), [1, 2, 3, 4, 5, 6]);
});

test('4-9 補拿：世代相同、下一筆還留著才補；超出保留範圍、世代不同、流水號比現在還新都補不了；換世代清掉保留的', () => {
  const bus = createBus({ bootId: 'b2', retain: 5 });
  const stream = 'trade|SIM:A|regular';
  bus.attach().subscribe(stream);
  for (let i = 1; i <= 8; i++) bus.publish(trade('SIM:A', i));
  const generation = bus.stream(stream)!.generation;
  const seqs = (r: ReturnType<typeof bus.replay>) => (r.ok ? r.items.map((d) => d.seq) : 'reset');
  assert.deepEqual(seqs(bus.replay(stream, generation, 8)), [], '沒有漏掉的');
  assert.deepEqual(seqs(bus.replay(stream, generation, 6)), [7, 8]);
  assert.deepEqual(seqs(bus.replay(stream, generation, 3)), [4, 5, 6, 7, 8], '下一筆（4）剛好還留著');
  assert.equal(seqs(bus.replay(stream, generation, 2)), 'reset', '第 3 筆已經不在保留範圍');
  assert.equal(seqs(bus.replay(stream, 'b2.99', 6)), 'reset', '世代不同');
  assert.equal(seqs(bus.replay(stream, generation, 9)), 'reset', '比現在還新');
  assert.equal(seqs(bus.replay(stream, generation, -1)), 'reset');
  assert.equal(seqs(bus.replay(stream, generation, 1.5)), 'reset');
  assert.equal(seqs(bus.replay('trade|SIM:B|regular', generation, 0)), 'reset', '沒有這條');
  // 狀態的資料流不保留，只留最新一筆。
  bus.publish(bar('SIM:A', 60, false, 1));
  bus.publish(bar('SIM:A', 60, false, 2));
  assert.equal((bus.latest('bar|SIM:A|regular|1m')?.data as Bar).volume, 2);
  // K 棒之後才推的較舊那一根（歷史 K 換掉、晚到的成交）不蓋掉最新那一根：新訂的裝置先拿到的要是形成中的那一根，
  // 它還沒寫進資料庫，重新整理之後只能從這裡拿到（kline-intervals.e2e「疊著拿…行情往前走了」時好時壞的原因）。
  bus.publish(bar('SIM:A', 120, false, 3));
  bus.publish(bar('SIM:A', 0, true, 9));
  assert.equal((bus.latest('bar|SIM:A|regular|1m')?.data as Bar).start, 120, '較舊的那一根之後才推，最新的還是 start 最晚的那一根');
  assert.equal(bus.latest('bar|SIM:A|regular|1m')?.seq, bus.stream('bar|SIM:A|regular|1m')!.seq, '留著的那一根的流水號是目前的（新訂的裝置收到的不比 subscribed 的舊）');
  assert.equal((bus.latest('bar|SIM:A|regular|1m')?.data as Bar).seq, bus.stream('bar|SIM:A|regular|1m')!.seq);
  bus.publish(bar('SIM:A', 120, false, 4));
  assert.equal((bus.latest('bar|SIM:A|regular|1m')?.data as Bar).volume, 4, '同一根更新了就換成新的');
  bus.renew([stream, 'bar|SIM:A|regular|1m']);
  assert.equal(seqs(bus.replay(stream, generation, 6)), 'reset', '換了世代');
  const fresh = bus.stream(stream)!.generation;
  assert.deepEqual(seqs(bus.replay(stream, fresh, 0)), [], '新的世代從 0 開始');
  // 新的世代的成交：補的只有新的世代的，舊的世代留下的不混進來（R1-S10 的 B3）。
  bus.publish(trade('SIM:A', 1));
  bus.publish(trade('SIM:A', 2));
  const replayed = bus.replay(stream, fresh, 0);
  assert.deepEqual(seqs(replayed), [1, 2]);
  assert.ok(replayed.ok && replayed.items.every((d) => d.generation === fresh));
  assert.equal(bus.latest('bar|SIM:A|regular|1m'), undefined);
  // 換了世代：前一個世代 start 較晚的那一根不再擋，新世代較早的那一根就是最新的。
  bus.publish(bar('SIM:A', 60, false, 5));
  assert.equal((bus.latest('bar|SIM:A|regular|1m')?.data as Bar).start, 60);
});

test('退訂：佇列裡那條還沒送的丟掉（別條與控制訊息照樣送、順序不變），之後的資料也不再進來（第 4 段第一輪審查 R1-S10）', () => {
  const bus = createBus({ bootId: 'b3' });
  const c = bus.attach();
  const a = 'trade|SIM:A|regular';
  const b = 'trade|SIM:B|regular';
  c.subscribe(a);
  c.subscribe(b);
  bus.publish(trade('SIM:A', 1));
  bus.publish(trade('SIM:B', 2));
  bus.broadcast('snapshot.version', { version: 7 });
  bus.publish(trade('SIM:A', 3));
  bus.publish(trade('SIM:B', 4));
  assert.equal(c.events, 4);
  c.unsubscribe(a);
  assert.equal(c.subscribed(a), false);
  assert.equal(c.events, 2, '退掉的那條不再算在佇列的逐筆裡');
  assert.equal(c.size, 3);
  bus.publish(trade('SIM:A', 5));
  bus.publish(trade('SIM:B', 6));
  const items = c.take();
  assert.deepEqual(items.map((i) => (i.type === 'data' ? [i.stream, i.data.ts] : [i.type])), [[b, 2], ['control'], [b, 4], [b, 6]]);
  // 另一台還訂著 A：照樣收得到（退訂只影響自己）。
  const other = bus.attach();
  other.subscribe(a);
  bus.publish(trade('SIM:A', 7));
  assert.deepEqual(data(other.take()).map((d) => d.data.ts), [7]);
  assert.deepEqual(c.take(), []);
});

test('佇列的筆數：拿走的逐筆從筆數扣掉、只留最新的那一種被蓋掉時不重複扣（第 4 段補測的第一輪審查）', () => {
  const bus = createBus();
  // 先排一筆、之後每來一筆拿一筆：佇列一直留著一筆（從來沒有清空），累計送了上限的兩倍也不溢出。
  let overflows = 0;
  const c = bus.attach({ maxEvents: 5, onOverflow: () => { overflows++; } });
  c.subscribe('trade|SIM:A|regular');
  bus.publish(trade('SIM:A', 0));
  for (let i = 1; i <= 10; i++) {
    bus.publish(trade('SIM:A', i));
    assert.deepEqual(data(c.take(1)).map((d) => d.data.ts), [i - 1]);
  }
  assert.equal(overflows, 0);
  assert.equal(c.events, 1);
  // 只留最新的那一種（這裡用控制訊息）已經被拿走之後再來一則：大小照實算，新的那則照樣送到。
  const d = bus.attach();
  d.subscribe('trade|SIM:A|regular');
  bus.broadcast('snapshot.version', { version: 1 });
  bus.publish(trade('SIM:A', 20));
  bus.publish(trade('SIM:A', 21));
  assert.equal(d.take(1)[0]!.type, 'control');
  bus.broadcast('snapshot.version', { version: 2 });
  assert.equal(d.size, 3);
  assert.deepEqual(d.take().map((i) => (i.type === 'data' ? i.data.ts : i.type)), [20, 21, 'control']);
  assert.equal(d.size, 0);
});

test('保留區只留裝置訂過的逐筆（記憶體那一串）：沒人訂的不留；訂下去的那一刻開始留；最後一台不訂了 5 分鐘後丟掉', () => {
  let clock = 0;
  const bus = createBus({ bootId: 'b3', retain: 5, now: () => clock });
  const stream = 'trade|SIM:A|regular';
  const seqs = (r: ReturnType<typeof bus.replay>) => (r.ok ? r.items.map((d) => d.seq) : 'reset');
  // 只為了自選股、到價提醒向來源訂的：沒有裝置訂，一筆都不留。
  for (let i = 1; i <= 3; i++) bus.publish(trade('SIM:A', i));
  const generation = bus.stream(stream)!.generation;
  assert.equal(seqs(bus.replay(stream, generation, 1)), 'reset', '沒有裝置訂過：沒留');
  assert.deepEqual(seqs(bus.replay(stream, generation, 3)), [], '位置就是現在的：沒有漏掉的');
  // 裝置在第 3 筆訂下去、還沒有新的成交就斷線：重連時從第 3 筆補（補 4、5）。
  const device = bus.attach();
  assert.equal(device.subscribe(stream).seq, 3);
  device.detach();
  bus.publish(trade('SIM:A', 4));
  bus.publish(trade('SIM:A', 5));
  assert.deepEqual(seqs(bus.replay(stream, generation, 3)), [4, 5], '從訂下去的那一刻開始留');
  assert.equal(seqs(bus.replay(stream, generation, 2)), 'reset', '訂之前的沒留');
  // 沒有裝置訂著：還不到 5 分鐘照樣留。
  clock += 5 * 60_000 - 1;
  bus.publish(trade('SIM:A', 6));
  assert.deepEqual(seqs(bus.replay(stream, generation, 3)), [4, 5, 6]);
  // 到了 5 分鐘：下一筆來時整個丟掉，不留中間缺一段的。
  clock += 1;
  bus.publish(trade('SIM:A', 7));
  assert.equal(seqs(bus.replay(stream, generation, 6)), 'reset', '丟掉了');
  bus.publish(trade('SIM:A', 8));
  assert.equal(seqs(bus.replay(stream, generation, 7)), 'reset', '沒人訂，不再開始留');
  // 沒人訂、還不到 5 分鐘時又有裝置訂：從頭算，之後不管過多久都照留（不會沿用之前沒人訂的起點）。
  {
    let c2 = 0;
    const b2 = createBus({ bootId: 'b5', retain: 5, now: () => c2 });
    const st = 'trade|SIM:B|regular';
    const first = b2.attach();
    first.subscribe(st);
    first.detach();
    b2.publish(trade('SIM:B', 1));
    const gen = b2.stream(st)!.generation;
    c2 += 4 * 60_000;
    const second = b2.attach();
    second.subscribe(st);
    b2.publish(trade('SIM:B', 2));
    c2 += 60 * 60_000;
    b2.publish(trade('SIM:B', 3));
    assert.deepEqual(seqs(b2.replay(st, gen, 0)), [1, 2, 3], '重新有人訂：沒人訂的起點清掉');
  }
  // 再有裝置訂：從那時重新開始留；之前的位置補不了。
  const again = bus.attach();
  assert.equal(again.subscribe(stream).seq, 8);
  bus.publish(trade('SIM:A', 9));
  assert.deepEqual(seqs(bus.replay(stream, generation, 8)), [9]);
  assert.equal(seqs(bus.replay(stream, generation, 6)), 'reset');
  // 有裝置訂著時，不管過多久都照留；換世代之後從 0 開始留。
  clock += 60 * 60_000;
  bus.publish(trade('SIM:A', 10));
  assert.deepEqual(seqs(bus.replay(stream, generation, 8)), [9, 10]);
  bus.renew([stream]);
  const fresh = bus.stream(stream)!.generation;
  again.take();
  again.detach();
  bus.publish(trade('SIM:A', 11));
  assert.deepEqual(seqs(bus.replay(stream, fresh, 0)), [1], '換世代時還訂著：新的世代從 0 開始留');
});

test('保留區的 5 分鐘從最後一台不訂的那一刻起算（獨立查核第 2、3 點）：之後沒有成交、只靠 sweep 也會丟；中間又訂過就重算；溢出也算不訂', () => {
  let clock = 0;
  const bus = createBus({ bootId: 'b6', retain: 5, now: () => clock });
  const seqs = (r: ReturnType<typeof bus.replay>) => (r.ok ? r.items.map((d) => d.seq) : 'reset');
  // 離線之後第 6 分鐘才來第一筆：從離線那一刻算已經超過，丟掉（不是從這一筆才開始算）。
  const a = 'trade|SIM:A|regular';
  const da = bus.attach();
  da.subscribe(a);
  bus.publish(trade('SIM:A', 1));
  const genA = bus.stream(a)!.generation;
  da.detach();
  clock = 6 * 60_000;
  bus.publish(trade('SIM:A', 2));
  assert.equal(seqs(bus.replay(a, genA, 0)), 'reset', '離線那一刻起算');
  // 離線、有成交、第 4 分鐘又連上又離線、沒有成交，第 6 分鐘的成交：第二次只離線 2 分鐘，照留。
  clock = 0;
  const b = 'trade|SIM:B|regular';
  const db = bus.attach();
  db.subscribe(b);
  const genB = bus.stream(b)!.generation;
  db.detach();
  bus.publish(trade('SIM:B', 1));
  clock = 4 * 60_000;
  const db2 = bus.attach();
  db2.subscribe(b);
  db2.detach();
  clock = 6 * 60_000;
  bus.publish(trade('SIM:B', 2));
  assert.deepEqual(seqs(bus.replay(b, genB, 0)), [1, 2], '重新訂過：從第二次離線算');
  // 之後沒有成交（例如來源也退訂了）：sweep 到時間就丟；一秒內再叫不重看。
  assert.equal(bus.retainedStreams(), 1, 'A 已經丟掉，只剩 B');
  clock = 9 * 60_000 - 1;
  bus.sweep();
  assert.equal(bus.retainedStreams(), 1, '還不到 5 分鐘');
  clock = 9 * 60_000;
  bus.sweep();
  assert.equal(bus.retainedStreams(), 1, '一秒內不重看');
  clock = 9 * 60_000 + 999;
  bus.sweep();
  assert.equal(bus.retainedStreams(), 0, 'sweep 丟掉了');
  assert.equal(seqs(bus.replay(b, genB, 0)), 'reset');
  // 佇列溢出（之後由呼叫的人斷線）也算不訂了。
  clock = 0;
  const bus2 = createBus({ bootId: 'b7', retain: 5, now: () => clock });
  const c = 'trade|SIM:C|regular';
  const dc = bus2.attach({ maxEvents: 1 });
  dc.subscribe(c);
  const genC = bus2.stream(c)!.generation;
  bus2.publish(trade('SIM:C', 1));
  bus2.publish(trade('SIM:C', 2));
  assert.equal(dc.overflowed, true);
  clock = 5 * 60_000 - 1;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 1);
  clock = 5 * 60_000 + 1000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 0, '溢出那一刻起算');
  assert.equal(seqs(bus2.replay(c, genC, 0)), 'reset');
  // 時鐘往回調 10 分鐘（獨立查核第二輪 10）：sweep 不卡住，5 分鐘從往回調之後算。
  const d = 'trade|SIM:D|regular';
  const dd = bus2.attach();
  dd.subscribe(d);
  bus2.sweep();
  clock -= 10 * 60_000;
  bus2.sweep(); // 核心每次 tick 都叫：往回調之後馬上就會看到
  dd.detach();
  clock += 5 * 60_000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 0, '往回調之後照常丟');
  // 往回調以前就沒人訂的：從往回調之後的時間重算，不多留往回調的那一段。
  const e = 'trade|SIM:E|regular';
  const de = bus2.attach();
  de.subscribe(e);
  de.detach();
  clock -= 10 * 60_000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 1);
  clock += 5 * 60_000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 0, '從往回調之後的時間算 5 分鐘');
  // 往回調一點點（跨不過沒人訂的起點，第三輪 8）：一樣從往回調之後算 5 分鐘。
  const f = 'trade|SIM:F|regular';
  const df = bus2.attach();
  df.subscribe(f);
  const t0 = clock + 2000;
  clock = t0;
  df.detach();
  clock = t0 + 4 * 60_000;
  bus2.sweep();
  clock = t0 + 3 * 60_000;
  bus2.sweep();
  clock = t0 + 7 * 60_000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 1, '往回調之後才過 4 分鐘');
  clock = t0 + 8 * 60_000;
  bus2.sweep();
  assert.equal(bus2.retainedStreams(), 0);
});

test('保留區：裝置訂著的時候每一筆都留，滿了只留最近的（陣列跟著長大，第 retain+1 筆開始轉圈）', () => {
  const bus = createBus({ bootId: 'b4', retain: 3 });
  const stream = 'trade|SIM:A|regular';
  const c = bus.attach();
  c.subscribe(stream);
  const generation = bus.stream(stream)!.generation;
  const seqs = (r: ReturnType<typeof bus.replay>) => (r.ok ? r.items.map((d) => d.seq) : 'reset');
  bus.publish(trade('SIM:A', 1));
  assert.deepEqual(seqs(bus.replay(stream, generation, 0)), [1]);
  bus.publish(trade('SIM:A', 2));
  bus.publish(trade('SIM:A', 3));
  assert.deepEqual(seqs(bus.replay(stream, generation, 0)), [1, 2, 3]);
  for (let i = 4; i <= 7; i++) bus.publish(trade('SIM:A', i));
  assert.deepEqual(seqs(bus.replay(stream, generation, 4)), [5, 6, 7]);
  assert.equal(seqs(bus.replay(stream, generation, 3)), 'reset');
});

test('裝置收得慢：同一種通知換成新的，留在原來的位置，排在之後才來的資料前面', () => {
  const bus = createBus();
  const c = bus.attach();
  c.subscribe('trade|SIM:A|regular');
  bus.publish(trade('SIM:A', 1));
  bus.broadcast('tradingDay', { n: 1 });
  bus.publish(trade('SIM:A', 2));
  bus.broadcast('source', { state: 'connected' });
  bus.broadcast('tradingDay', { n: 2 });
  assert.equal(c.size, 4);
  assert.deepEqual(c.take().map((i) => (i.type === 'data' ? i.data.ts : i.type === 'control' ? [i.key, i.message] : i.type)), [1, ['tradingDay', { n: 2 }], 2, ['source', { state: 'connected' }]]);
  bus.broadcast('tradingDay', { n: 3 });
  assert.equal(c.take().length, 1, '拿走之後再來的照樣送');
});
