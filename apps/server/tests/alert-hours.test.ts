// 盤外時段的到價提醒補判（core/alert-hours.ts）自己的規則：接在整個核心裡的樣子見 us-alerts.test.ts，這裡測湊不容易湊到的時間順序。
// 時間是分鐘數（1＝第 1 分鐘），交易日用 D1、D2。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, Micros } from '@istock/model';
import { MICROS_PER_MINUTE } from '@istock/model';
import { createHoursWatch } from '../src/core/alert-hours.ts';
import type { AlertRecord } from '../src/storage/userdata-db.ts';

const D1 = '2026-12-02', D2 = '2026-12-03';
const m = (minutes: number): Micros => minutes * MICROS_PER_MINUTE;
const bar = (minute: number, day: string, high: number, low = high, instrument = 'US:A'): Bar => ({ type: 'bar', v: 0, instrument, source: 'fake', ts: 0, interval: '1m', start: m(minute), tradingDay: day, open: high, high, low, close: high, volume: 1, final: true });
const record = (id: string, extra: Partial<AlertRecord> = {}): AlertRecord => ({ id, instrument: 'US:A', condition: 'price.gte', value: 100, daily: true, enabled: true, side: 'pending', level: 100, levelDay: D1, createdAt: 0, updatedAt: 0, ...extra }) as AlertRecord;

function setup(list: AlertRecord[], options: { aliveUntil?: Micros } = {}) {
  let now = m(1000), previous: Micros | undefined;
  const state = {
    list, today: D1, ready: true, connected: true, reference: 90 as number | undefined, since: new Map<string, Micros>(), earliest: undefined as Micros | undefined,
    minutes: (_ids: readonly string[]): ReadonlyMap<string, readonly Bar[]> | Promise<ReadonlyMap<string, readonly Bar[]>> => new Map(),
  };
  const asked: string[] = [], hits: string[] = [], judged: string[] = [];
  let work: Promise<unknown> = Promise.resolve();
  const watch = createHoursWatch({
    hours: {
      touches: () => true, earliest: () => state.earliest, aliveUntil: () => options.aliveUntil,
      async minutes(ids, from, to) { asked.push(`${ids.join(',')} ${from / m(1)}～${to / m(1)}`); return state.minutes(ids); },
    },
    systemNow: () => now, records: () => state.list, today: () => state.today, ready: () => state.ready, reference: () => state.reference,
    pendingSince: (id) => state.since.get(id),
    hit(r, hit, gap) { hits.push(`${hit.kind} ${r.id} ${hit.day}${hit.kind === 'trigger' ? ` ${hit.level}` : ''} ${gap.from / m(1)}～${gap.to / m(1)}`); if (hit.kind === 'trigger') { r.lastTriggeredDay = hit.day; if (!r.daily) r.enabled = false; } else r.lastUnsureDay = hit.day; },
    ended() {}, judged(ids, gap) { judged.push(`${[...ids].join(',')} ${gap.from / m(1)}～${gap.to / m(1)}`); },
    track(p) { work = Promise.all([work, p]); },
  });
  const tick = async (at: number, how: { connected?: boolean; slept?: boolean } = {}) => {
    now = m(at);
    watch.tick(now, previous, how.connected ?? true, how.slept ?? false);
    previous = now;
    await work;
  };
  /** 從 from 斷到 to。 */
  const outage = async (from: number, to: number) => { await tick(from, { connected: false }); await tick(to); };
  return { state, asked, hits, judged, tick, outage, watch, idle: () => work, jump(at: number) { now = m(at); } };
}

test('接回 2 分鐘後才查，還沒查的兩段併成一次；兩段中間的不算，每一段照開始時在盯的比', async () => {
  const s = setup([record('a')]);
  s.state.minutes = () => new Map([['US:A', [bar(1010, D1, 100), bar(1012, D1, 101)]]]);
  await s.outage(1000, 1010);
  await s.outage(1011.5, 1015);
  await s.tick(1016.9);
  assert.deepEqual(s.asked, []);
  await s.tick(1017);
  assert.deepEqual([s.asked, s.hits, s.judged], [['US:A 1000～1015'], [`trigger a ${D1} 100 1011.5～1015`], ['US:A 1000～1015']]);
  await s.tick(1040);
  assert.equal(s.asked.length, 1, '比過了不再查');
});

test('查的時候換了日：照新的一天再查一次，前一天的照中斷開始時的價位', async () => {
  const a = record('a');
  const s = setup([a]);
  let free!: () => void;
  s.state.minutes = async () => { await new Promise<void>((r) => { free = r; }); return new Map([['US:A', [bar(1005, D1, 100), bar(1008, D2, 120)]]]); };
  await s.outage(1000, 1010);
  s.jump(1012);
  s.watch.tick(m(1012), m(1010), true, false);
  await new Promise((r) => setImmediate(r));
  Object.assign(a, { level: 120, levelDay: D2 });
  s.state.today = D2;
  free();
  await s.idle();
  assert.deepEqual(s.hits, []);
  s.state.minutes = () => new Map([['US:A', [bar(1005, D1, 100), bar(1008, D2, 120)]]]);
  await s.tick(1013);
  assert.deepEqual(s.hits.sort(), [`trigger a ${D1} 100 1000～1010`, `trigger a ${D2} 120 1000～1010`]);
});

test('換日之後今天的價位：換日時就已經到了的不算，過當日高的（正規盤開盤才有價位）不算，每天一次以外的照原來那一邊；還沒有參考價的標「判斷不了」', async () => {
  const cases: [string, Partial<AlertRecord>, Partial<AlertRecord>, number | undefined, 'trigger' | 'unsure' | undefined][] = [
    ['每天重新啟用的，參考價還沒到', {}, {}, 90, 'trigger'],
    ['參考價就已經到了', {}, {}, 100, undefined],
    ['還沒有參考價', {}, {}, undefined, 'unsure'],
    ['一次性的，中斷開始時還沒到', { daily: false }, {}, 100, 'trigger'],
    ['一次性的，中斷開始時已經到了', { daily: false, side: 'met' }, {}, 90, undefined],
    ['過當日高', { condition: 'day.high' }, {}, 90, undefined],
    ['漲跌幅的照今天的參考價', { condition: 'change.gte', daily: false, side: 'met' }, {}, 90, 'trigger'],
    ['今天還沒定邊', {}, { levelDay: D1 }, 90, undefined],
  ];
  for (const [name, before, after, reference, expected] of cases) {
    const a = record('a', before);
    const s = setup([a]);
    s.state.minutes = () => new Map([['US:A', [bar(1008, D2, 110)]]]);
    await s.outage(1000, 1010);
    Object.assign(a, { levelDay: D2 }, after);
    s.state.today = D2;
    s.state.reference = reference;
    await s.tick(1012);
    assert.deepEqual(s.hits.map((x) => x.split(' ')[0]), expected ? [expected] : [], name);
  }
});

test('查不到的，還沒有今天的參考價也標「判斷不了」（睡著前已經到了、今天本來要重新定邊的）；參考價已經在另一邊的不標', async () => {
  for (const [reference, expected] of [[undefined, [`unsure a ${D2} 1000～1010`]], [100, []]] as const) {
    const s = setup([record('a', { side: 'met' })]);
    await s.outage(1000, 1010);
    s.state.list[0]!.levelDay = D2;
    s.state.today = D2;
    s.state.reference = reference;
    for (const at of [1012, 1015, 1021]) await s.tick(at);
    assert.deepEqual([s.asked.length, s.hits], [3, expected]);
  }
});

test('沒查到的那一檔才再試，查到的不再比；等的時候刪掉的、清單還沒好的不看；剛變成還沒到的那一分鐘不算', async () => {
  const s = setup([record('a'), record('b', { instrument: 'US:B' }), record('gone', { instrument: 'US:B' })]);
  s.state.minutes = () => new Map([['US:A', [bar(1001, D1, 90)]]]);
  await s.outage(1000, 1010);
  s.state.ready = false;
  await s.tick(1012);
  assert.deepEqual(s.asked, []);
  s.state.ready = true;
  await s.tick(1013);
  assert.deepEqual([s.asked, s.judged], [['US:A,US:B 1000～1010'], ['US:A 1000～1010']]);
  s.state.list = s.state.list.slice(0, 2);
  s.state.minutes = () => new Map([['US:A', [bar(1002, D1, 150)]], ['US:B', [bar(1002, D1, 150, 150, 'US:B')]]]);
  await s.tick(1015);
  assert.deepEqual(s.asked.slice(1), ['US:B 1000～1010']);
  assert.deepEqual(s.hits, [`trigger b ${D1} 100 1000～1010`]);

  const late = setup([record('a')]);
  late.state.since.set('a', m(999.5)); // 斷線前半分鐘才離開價位
  late.state.minutes = () => new Map([['US:A', [bar(999, D1, 150)]]]);
  await late.outage(999.8, 1010);
  await late.tick(1012);
  assert.deepEqual(late.hits, []);
  late.state.since.set('a', m(900));
  await late.outage(1020.5, 1030);
  late.state.minutes = () => new Map([['US:A', [bar(1020, D1, 150)]]]);
  await late.tick(1032);
  assert.deepEqual(late.hits, [`trigger a ${D1} 100 1020.5～1030`], '早就在等的，斷線那一分鐘的算');
});

test('重開的：從最後還在收的時間算，資料庫是空的不看；太久以前的只看到前一個交易日的開頭', async () => {
  for (const [aliveUntil, asked] of [[m(900), ['US:A 950～1000.5']], [undefined, []]] as const) {
    const s = setup([record('a')], aliveUntil === undefined ? {} : { aliveUntil });
    s.state.earliest = m(950);
    s.watch.loaded();
    await s.tick(1000);
    await s.tick(1000.5);
    await s.tick(1003);
    assert.deepEqual(s.asked, asked);
  }
});

test('睡醒時換日先到：價位照睡著之前記的（beforeDay），之後的 tick 不重記', async () => {
  const a = record('a');
  const s = setup([a]);
  s.state.minutes = () => new Map([['US:A', [bar(1005, D1, 100)]]]);
  await s.tick(1000);
  s.watch.beforeDay(m(1100), m(1000));
  Object.assign(a, { level: 150, levelDay: D2 });
  s.state.today = D2;
  await s.tick(1100, { slept: true });
  await s.tick(1100.5);
  await s.tick(1103);
  assert.deepEqual(s.hits, [`trigger a ${D1} 100 1000～1100.5`]);
});

test('兩段中間換了日：前一段照前一段開始時的價位', async () => {
  const a = record('a');
  const s = setup([a]);
  s.state.minutes = () => new Map([['US:A', [bar(1005, D1, 100)]]]);
  await s.outage(1000, 1010);
  Object.assign(a, { level: 150, levelDay: D2 });
  s.state.today = D2;
  await s.outage(1011, 1015);
  await s.tick(1017);
  assert.deepEqual(s.hits, [`trigger a ${D1} 100 1000～1010`]);
});

test('不該響的：中斷開始時已經到了的、中斷之中才設而且設的時候就到了的、今天響過的（不用查）、查的時候刪掉的；一次性的兩天都碰到只響一次', async () => {
  const touched = () => new Map([['US:A', [bar(1005, D1, 150)]]]);
  const met = setup([record('a', { side: 'met' })]);
  met.state.minutes = touched;
  await met.outage(1000, 1010);
  await met.tick(1012);
  assert.deepEqual([met.asked.length, met.hits], [1, []]);

  const during = setup([record('x', { instrument: 'US:X' })]);
  during.state.minutes = touched;
  await during.tick(1000, { connected: false });
  during.state.list.push(record('a', { side: 'met', updatedAt: m(1002) }), record('b', { updatedAt: m(1002) }), record('c', { updatedAt: m(1005.5) }));
  await during.tick(1010);
  await during.tick(1012);
  assert.deepEqual(during.hits, [`trigger b ${D1} 100 1000～1010`]);

  const done = setup([record('a', { lastTriggeredDay: D1 })]);
  await done.outage(1000, 1010);
  await done.tick(1012);
  assert.deepEqual(done.asked, []);

  const yesterday = record('a', { lastTriggeredDay: D1 }); // 前一天響過、又離開了價位
  const again = setup([yesterday]);
  again.state.minutes = touched;
  await again.outage(1000, 1010);
  yesterday.levelDay = D2;
  again.state.today = D2;
  await again.tick(1012);
  assert.deepEqual([again.asked.length, again.hits], [1, []]);

  const deleted = setup([record('a')]);
  deleted.state.minutes = () => { deleted.state.list = []; return touched(); };
  await deleted.outage(1000, 1010);
  await deleted.tick(1012);
  assert.deepEqual([deleted.asked.length, deleted.hits], [1, []]);

  const once = record('a', { daily: false });
  const twice = setup([once]);
  twice.state.minutes = () => new Map([['US:A', [bar(1005, D1, 150), bar(1008, D2, 150)]]]);
  await twice.outage(1000, 1010);
  once.levelDay = D2;
  twice.state.today = D2;
  await twice.tick(1012);
  assert.deepEqual(twice.hits, [`trigger a ${D1} 100 1000～1010`]);
});

test('判斷不了：在等的才標，一天一次', async () => {
  const s = setup([record('a'), record('met', { side: 'met' }), record('told', { lastUnsureDay: D1 })]);
  await s.outage(1000, 1010);
  for (const at of [1012, 1014, 1019]) await s.tick(at);
  assert.deepEqual([s.asked.length, s.hits], [3, [`unsure a ${D1} 1000～1010`]]);
});

test('重開後第一次看之前就換了日：照讀進來時的價位；時鐘往回的不看', async () => {
  const a = record('a');
  const s = setup([a], { aliveUntil: m(900) });
  s.state.minutes = () => new Map([['US:A', [bar(950, D1, 100)]]]);
  s.watch.loaded();
  s.watch.beforeDay(m(1000), m(990));
  Object.assign(a, { level: 150, levelDay: D2 });
  s.state.today = D2;
  for (const at of [1000, 1000.5, 1003]) await s.tick(at);
  assert.deepEqual(s.hits, [`trigger a ${D1} 100 900～1000.5`]);

  const back = setup([record('a')], { aliveUntil: m(1001) });
  back.watch.loaded();
  for (const at of [1000, 1000.5, 1003]) await back.tick(at);
  assert.deepEqual(back.asked, []);
});

test('斷著的時候又睡著：醒來那一刻看起來連著不算接回，等 10 秒；一次只查一份', async () => {
  const s = setup([record('a')]);
  const frees: (() => void)[] = [];
  s.state.minutes = async () => { await new Promise<void>((r) => { frees.push(r); }); return new Map([['US:A', []]]); };
  await s.tick(1000, { connected: false });
  await s.tick(1100, { slept: true });
  await s.tick(1100.1, { connected: false });
  await s.tick(1103, { connected: false });
  assert.deepEqual(s.asked, []);
  await s.tick(1110);
  const later = async (at: number, connected = true) => { s.jump(at); s.watch.tick(m(at), m(at - 1), connected, false); await new Promise((r) => setImmediate(r)); };
  await later(1112);
  await later(1113, false);
  await later(1114);
  await later(1117);
  assert.deepEqual(s.asked, ['US:A 1000～1110']);
  frees.shift()!();
  await new Promise((r) => setImmediate(r));
  await later(1118);
  assert.deepEqual(s.asked, ['US:A 1000～1110', 'US:A 1113～1114']);
  frees.shift()!();
  await s.idle();
});

test('整天都斷著的那一天：一次性的照中斷開始時還沒到才算；每天的看那天第一根；更早的日子不看；標過判斷不了的不再標', async () => {
  const D0 = '2026-12-01';
  const cases: [string, Partial<AlertRecord>, Bar[], string[]][] = [
    ['一次性的', { daily: false }, [bar(1001, D2, 90), bar(1002, D2, 100)], ['trigger D2 100']],
    ['一次性的，開始時已經到了', { daily: false, side: 'met' }, [bar(1001, D2, 90), bar(1002, D2, 100)], []],
    ['每天的，開始時已經到了，隔天重新啟用', { side: 'met' }, [bar(1001, D2, 90), bar(1002, D2, 100)], ['trigger D2 100']],
    ['每天的，那天一開始就到了', {}, [bar(1001, D2, 110), bar(1002, D2, 120)], []],
    ['中斷開始以前的日子', {}, [bar(1000, D0, 90), bar(1001, D0, 150)], []],
    ['過當日高', { condition: 'day.high' }, [bar(1001, D2, 150)], ['unsure D2']],
    ['漲跌幅，那天標過了', { condition: 'change.gte', lastUnsureDay: D2 }, [bar(1001, D2, 150)], []],
    ['漲跌幅，前一天就碰到了', { condition: 'change.gte' }, [bar(1000, D1, 150), bar(1001, D2, 150)], ['trigger D1 100']],
  ];
  for (const [name, extra, bars, expected] of cases) {
    const s = setup([record('a', extra)]);
    s.state.minutes = () => new Map([['US:A', bars]]);
    await s.outage(1000, 1010);
    s.state.today = '2026-12-04';
    await s.tick(1012);
    assert.deepEqual(s.hits, expected.map((e) => e.replace('trigger ', 'trigger a ').replace('unsure ', 'unsure a ').replace('D1', D1).replace('D2', D2) + ' 1000～1010'), name);
  }
});

test('接回之後又斷線：斷著的時候不查、不算次數，接回再一起查', async () => {
  const s = setup([record('a')]);
  await s.outage(1000, 1001);
  for (const at of [1002, 1003, 1005, 1010, 1020]) await s.tick(at, { connected: false });
  assert.deepEqual([s.asked, s.hits], [[], []]);
  s.state.minutes = () => new Map([['US:A', [bar(1000, D1, 130)]]]);
  await s.tick(1021);
  await s.tick(1023);
  assert.deepEqual([s.asked, s.hits], [['US:A 1000～1021'], [`trigger a ${D1} 100 1000～1001`]]);
});

test('要查的時候剛好睡著又醒來：等這一段也接回，一起查', async () => {
  const s = setup([record('a')]);
  await s.outage(1000, 1001);
  await s.tick(1100, { slept: true });
  assert.deepEqual(s.asked, []);
  await s.tick(1100.5);
  await s.tick(1102.5);
  assert.deepEqual(s.asked, ['US:A 1000～1100.5']);
});
