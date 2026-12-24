// 到價提醒 4a（docs/tasks/first-release-batch1.md 第 4 段）：條件、穿越、儲存、觸發的交易與 log（B1-4-1～B1-4-4、B1-4-9）。
// 用真的儲存（背景執行緒與 userdata.sqlite）、假的行情（今天的交易日、參考價、快照由測試直接設）與假的推播。
// 代號與價格都是編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addDays, addTicks, changeLevel, localTextToMicros, tickRule } from '@istock/model';
import type { AlertChange, AlertCommand, AlertEvent, AlertResult, Instrument, Trade } from '@istock/model';
import { createAlertService } from '../src/core/alerts.ts';
import type { AlertNotifier, AlertPayload, AlertService, AlertServiceOptions } from '../src/core/alerts.ts';
import { createLogger } from '../src/core/log.ts';
import type { Logger } from '../src/core/log.ts';
import { FormatTooNewError } from '../src/storage/format.ts';
import type { Storage } from '../src/storage/storage.ts';
import { MIGRATIONS, openUserdata, USERDATA_FORMAT } from '../src/storage/userdata-db.ts';
import { at as simAt, closeBeforeRemoving, DAY as SIM_DAY, openTestStorage, startHarness, tempDir, within } from './harness.ts';

const ID = 'TWSE:00009';
const DAY1 = '2026-12-01';
const DAY2 = '2026-12-02';
const at = (hms: string, day = DAY1) => localTextToMicros(`${day}T${hms}`, 'TWSE');

const INSTRUMENT: Instrument = {
  type: 'instrument', v: 0, source: 'test', ts: 0, instrument: ID, symbol: '00009', venue: 'TWSE', name: '模擬甲', kind: 'stock',
  currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'tw-stock',
};
/** 第二檔（只有商品資料，4b 的額度測試用）。 */
const ID2 = 'TWSE:00007';
const INSTRUMENT2: Instrument = { ...INSTRUMENT, instrument: ID2, symbol: '00007', name: '模擬乙' };

/** 假的行情：今天的交易日、參考價、今天的成交價與高低（成交時跟著更新，和核心先更新快照再判斷一樣）。 */
function fakeMarket() {
  const state: { day: string; ref: number | undefined; last: number | undefined; high: number | undefined; low: number | undefined; mode: 'realtime' | 'snapshot' | undefined; mode2: 'realtime' | 'snapshot' | undefined; watching: boolean } = { day: DAY1, ref: 5000, last: undefined, high: undefined, low: undefined, mode: 'realtime', mode2: 'realtime', watching: true };
  return {
    state,
    newDay(day: string, ref: number | undefined) { Object.assign(state, { day, ref, last: undefined, high: undefined, low: undefined }); },
    market: {
      tradingDay: () => state.day,
      instrument: (id: string) => (id === ID ? INSTRUMENT : id === ID2 ? INSTRUMENT2 : undefined),
      mode: (id: string) => (id === ID ? state.mode : id === ID2 ? state.mode2 : 'realtime' as const),
      watching: () => state.watching,
      instrumentDay: (id: string) => (id === ID && state.ref !== undefined
        ? { type: 'instrumentDay' as const, v: 0 as const, source: 'test', ts: 0, instrument: ID, tradingDay: state.day, referencePrice: state.ref, limitUp: Math.round(state.ref * 1.1), limitDown: Math.round(state.ref * 0.9) }
        : undefined),
      snapshot: (id: string) => (id === ID && state.ref !== undefined
        ? {
          type: 'snapshot' as const, v: 0 as const, source: 'test', ts: 0, instrument: ID, tradingDay: state.day, referencePrice: state.ref, volume: state.last === undefined ? 0 : 1,
          ...(state.last === undefined ? {} : { last: state.last, high: state.high!, low: state.low! }),
        }
        : undefined),
    },
  };
}

interface Harness {
  storage: Storage;
  alerts: AlertService;
  sent: AlertPayload[];
  changes: AlertChange[];
  events: AlertEvent[];
  market: ReturnType<typeof fakeMarket>;
  clock: { now: number };
  trade(price: number, hms: string, extra?: Partial<Trade>): void;
  command(command: AlertCommand, opId?: string): Promise<AlertResult>;
}

let opCounter = 0;
/** 假的推播：一台、送到了。 */
const OK = { sent: true, devices: [{ deviceId: 'dev1', sent: true }] };

interface OpenOptions {
  market?: ReturnType<typeof fakeMarket>; clock?: { now: number }; notifier?: AlertNotifier; log?: Logger; start?: boolean;
  quota?: number; pushDevices?: number; onInstruments?: (list: string[]) => void;
  backfill?: AlertServiceOptions['backfill'];
}

async function open(dir: string, options: OpenOptions = {}): Promise<Harness> {
  const market = options.market ?? fakeMarket();
  const clock = options.clock ?? { now: at('08:30:00') };
  const real = await openTestStorage({ dir, systemNow: () => clock.now });
  const pushDevices = options.pushDevices;
  const storage: Storage = pushDevices === undefined ? real : Object.assign(Object.create(real) as Storage, {
    pushSubscriptions: async () => Array.from({ length: pushDevices }, (_, i) => ({ deviceId: `d${i}`, endpoint: `https://web.push.apple.com/${i}`, p256dh: 'x', auth: 'y', createdAt: 0 })),
  });
  const alerts = createAlertService({
    storage, market: market.market, systemNow: () => clock.now, log: options.log,
    ...(options.quota === undefined ? {} : { quota: () => options.quota! }),
    ...(options.onInstruments ? { onInstruments: options.onInstruments } : {}),
    ...(options.backfill ? { backfill: options.backfill } : {}),
  });
  const sent: AlertPayload[] = [];
  const changes: AlertChange[] = [];
  const events: AlertEvent[] = [];
  alerts.onChange((c) => changes.push(c));
  alerts.onEvent((e) => events.push(e));
  await alerts.load();
  alerts.onDay(market.state.day);
  if (options.start !== false) await alerts.start(options.notifier ?? (async (payload) => { sent.push(payload); return OK; }));
  return {
    storage, alerts, sent, changes, events, market, clock,
    trade(price, hms, extra = {}) {
      const ts = at(hms, market.state.day);
      clock.now = ts + 1_000;
      if (!extra.trial && (extra.session ?? 'regular') === 'regular') {
        market.state.last = price;
        market.state.high = Math.max(market.state.high ?? price, price);
        market.state.low = Math.min(market.state.low ?? price, price);
      }
      alerts.onTrade({ type: 'trade', v: 0, source: 'test', ts, recvTs: ts + 500, instrument: ID, price, size: 1, side: 'unknown', ...extra });
    },
    command: (command, opId = `op${++opCounter}`) => alerts.apply({ opId, deviceId: 'dev1', command }),
  };
}

const create = (alertId: string, condition: 'price.gte' | 'price.lte' | 'change.gte' | 'change.lte' | 'day.low' | 'day.high', value: number, extra: { daily?: boolean; ifMet?: boolean } = {}): AlertCommand =>
  ({ op: 'create', alertId, instrument: ID, condition, value, daily: extra.daily ?? false, ...(extra.ifMet === undefined ? {} : { ifMet: extra.ifMet }) });

/** 觸發過的（同一筆紀錄寫好時推一次、推播有結果時再推一次，照 id 算一次）。 */
const fired = (h: Harness) => [...new Map(h.events.filter((e) => e.kind === 'trigger').map((e) => [e.id, `${e.alertId}@${e.price}`])).values()];

test('B1-4-1 三種條件各在對的那一筆觸發；試撮、零股不算；價位對齊升降單位；參考價還沒到時漲跌幅的不判斷', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  // 參考價 50.00：漲幅 3% = 51.50、跌幅 3% = 48.50。
  const up = await h.command(create('up', 'price.gte', 5106)); // 51.06 → 51.1（50～100 元的升降單位是 0.1）
  assert.ok(up.ok && up.alert?.value === 5110 && up.notes.includes('aligned'), JSON.stringify(up));
  assert.ok((await h.command(create('down', 'price.lte', 4900))).ok);
  const cu = await h.command(create('cup', 'change.gte', 300));
  assert.ok(cu.ok && cu.alert?.level === 5150 && cu.alert.side === 'pending');
  assert.ok((await h.command(create('cdown', 'change.lte', 300))).ok);

  h.trade(6000, '09:00:00', { trial: true }); // 試撮
  h.trade(4000, '10:00:00', { session: 'oddlot' }); // 零股
  h.trade(5050, '09:01:00');
  h.trade(5110, '09:02:00'); // 剛好等於 → up
  h.trade(5150, '09:03:00'); // cup
  h.trade(4950, '09:04:00');
  h.trade(4900, '09:05:00'); // down
  h.trade(4850, '09:06:00'); // cdown
  h.trade(4800, '14:00:00', { session: 'fixed' }); // 盤後定價
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['up@5110', 'cup@5150', 'down@4900', 'cdown@4850']);
  assert.equal(h.sent.length, 4);
  assert.match(h.sent[0]!.body, /漲到 51\.10，成交 51\.10，09:02:00/);
  assert.equal(h.sent[0]!.tag, `alert:up:${DAY1}`);
  assert.equal(h.sent[0]!.title, '00009 模擬甲');

  // 參考價還沒到：漲跌幅的提醒等今天的參考價，不判斷；參考價到了才換算。
  h.market.newDay(DAY2, undefined);
  h.alerts.onDay(DAY2);
  const wait = await h.command(create('cwait', 'change.gte', 200));
  assert.ok(wait.ok && wait.alert?.level === undefined && wait.notes.includes('waitingReference'));
  h.trade(9000, '09:00:30');
  await h.alerts.idle();
  assert.equal(h.events.filter((e) => e.alertId === 'cwait').length, 0);
  h.market.state.ref = 4000;
  h.market.state.last = undefined;
  h.alerts.onDay(DAY2);
  assert.equal(h.alerts.list().find((a) => a.id === 'cwait')?.level, 4080);
});

test('推播文字的時間照市場的顯示時區：美股寫台北時間，價格寫 2 位（美股第 1 段）', async (t) => {
  const US = 'US:SPY';
  const market = fakeMarket();
  const instrument: Instrument = { ...INSTRUMENT, instrument: US, symbol: 'SPY', venue: 'US', name: '模擬美股', kind: 'etf', currency: 'USD', priceDecimals: 4, lotSize: 1, tickRule: 'us-stock' };
  const h = await open(tempDir(t), { market: { ...market, market: { ...market.market, instrument: () => instrument, instrumentDay: () => undefined, snapshot: () => undefined, mode: () => 'realtime' } } });
  assert.ok((await h.command({ op: 'create', alertId: 'us', instrument: US, condition: 'price.gte', value: 6_000_000, daily: false })).ok);
  for (const [text, price] of [['2026-12-15T09:30:00', 5_990_000], ['2026-12-15T11:02:03', 6_001_250]] as const) {
    const ts = localTextToMicros(text, 'US');
    h.clock.now = ts + 1_000;
    h.alerts.onTrade({ type: 'trade', v: 0, source: 'test', ts, recvTs: ts + 500, instrument: US, price, size: 1, side: 'unknown' });
  }
  await h.alerts.idle();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0]!.body, /漲到 600\.00，成交 600\.125，00:02:03/);
});

test('破當日低、過當日高（草稿 P10）：盤中設定照當天的最低、最高；比它更低、更高的那一筆才觸發，碰到一樣的不算；不用填價位', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  h.trade(5000, '09:00:00');
  h.trade(4950, '09:01:00');
  h.trade(5080, '09:02:00');
  // 價位要是 0（不用填）；填了別的拒絕
  assert.deepEqual(await h.command(create('bad', 'day.low', 4900)), { ok: false, code: 'badValue' });
  const low = await h.command(create('low', 'day.low', 0));
  assert.ok(low.ok && low.alert?.level === 4949 && low.alert.side === 'pending', JSON.stringify(low));
  const high = await h.command(create('high', 'day.high', 0));
  assert.ok(high.ok && high.alert?.level === 5081 && high.alert.side === 'pending', JSON.stringify(high));
  h.trade(4950, '09:03:00'); // 碰到最低，沒破
  h.trade(5080, '09:04:00'); // 碰到最高，沒過
  await h.alerts.idle();
  assert.deepEqual(fired(h), []);
  h.trade(4945, '09:05:00'); // 破當日低
  h.trade(5090, '09:06:00'); // 過當日高
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4945', 'high@5090']);
  assert.match(h.sent[0]!.body, /^破當日低（49\.50），成交 49\.45/);
  assert.match(h.sent[1]!.body, /^過當日高（50\.80），成交 50\.90/);
});

test('破當日低（每天重新啟用）：開盤前設定等第一筆成交定最低，那一筆不觸發；換日後照新的一天重新等', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  const low = await h.command(create('low', 'day.low', 0, { daily: true }));
  assert.ok(low.ok && low.alert?.level === undefined && low.alert?.side === 'unknown' && low.notes.includes('waitingOpen'), JSON.stringify(low));
  h.trade(5000, '09:00:00'); // 第一筆：定出最低 50.00，不觸發
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4999);
  h.trade(4990, '09:01:00'); // 破
  h.trade(4980, '09:02:00'); // 同一天只響一次
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4990']);
  // 換日：價位拿掉，等新的一天第一筆
  h.market.newDay(DAY2, 4980);
  h.alerts.onDay(DAY2);
  const next = h.alerts.list().find((a) => a.id === 'low');
  assert.ok(next?.enabled && next.level === undefined && next.side === 'unknown', JSON.stringify(next));
  h.trade(4800, '09:00:00');
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4799);
  h.trade(4790, '09:00:10');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4990', 'low@4790']);
});

test('破當日低：設定時快照的最低是舊的（半小時前刷新的）：查一次新的快照，最低更低就改用新的價位', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const queried: string[][] = [];
  // 查快照：真正的最低其實是 49.00（快照刷新之後、訂到即時之前的那一段）
  const backfill = async (ids: string[]) => {
    queried.push(ids);
    market.state.low = 4900;
    return { fresh: new Map(ids.map((id) => [id, at('09:03:00')])), answered: new Set(ids) };
  };
  const h = await open(dir, { market, backfill });
  h.trade(5000, '09:00:00');
  h.trade(4950, '09:01:00');
  const low = await h.command(create('low', 'day.low', 0));
  assert.ok(low.ok && low.alert?.level === 4949, JSON.stringify(low));
  await h.alerts.idle();
  assert.deepEqual(queried, [[ID]]);
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4899);
  h.trade(4920, '09:04:00'); // 比舊的最低低、比真正的最低高：不算破
  await h.alerts.idle();
  assert.deepEqual(fired(h), []);
  h.trade(4890, '09:05:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4890']);
  assert.match(h.sent[0]!.body, /^破當日低（49\.00），成交 48\.90/);
});

test('破當日低：查新快照的途中到的成交不判斷（照舊的最低會誤響）；同一檔別條早就設好的不跟著改', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const waiting: (() => void)[] = [];
  let trueLow: number | undefined;
  const backfill = (ids: string[]) => new Promise<{ fresh: Map<string, number>; answered: Set<string> }>((resolve) => {
    waiting.push(() => {
      if (trueLow !== undefined) market.state.low = Math.min(market.state.low ?? trueLow, trueLow);
      resolve({ fresh: new Map(ids.map((id) => [id, at('09:03:00')])), answered: new Set(ids) });
    });
  });
  const h = await open(dir, { market, backfill });
  h.trade(5000, '09:00:00');
  // 舊的那一條：查回來沒有更低的，照 49.99 開始判斷
  assert.ok((await h.command(create('old', 'day.low', 0))).ok);
  waiting.shift()!();
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'old')?.level, 4999);
  // 新的一條：快照的最低是舊的（真正的最低 49.00）。查回來之前到一筆 49.50：不判斷
  trueLow = 4900;
  const low = await h.command(create('low', 'day.low', 0));
  assert.ok(low.ok && low.alert?.level === 4999, JSON.stringify(low));
  h.trade(4950, '09:01:00');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fired(h), ['old@4950'], '舊的那一條照常判斷；新的那一條還在查');
  waiting.shift()!();
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4899);
  h.trade(4920, '09:02:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['old@4950']);
  h.trade(4890, '09:03:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['old@4950', 'low@4890']);
  // 另一條（過當日高）去查快照：同一檔別條（every 每天重新啟用的破當日低）不跟著改
  assert.ok((await h.command(create('daily', 'day.low', 0, { daily: true }))).ok);
  waiting.shift()!();
  await h.alerts.idle();
  const before = h.alerts.list().find((a) => a.id === 'daily')?.level;
  market.state.low = 4800; // 快照看得到更低（還沒判斷到）
  assert.ok((await h.command(create('high', 'day.high', 0))).ok);
  waiting.shift()!();
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'daily')?.level, before);
});

test('破當日低：查詢途中真的破了又彈回：查回來的最低就是那一筆，用那一筆觸發；查不到時也照那一筆判斷', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const waiting: ((ok: boolean) => void)[] = [];
  const backfill = (ids: string[]) => new Promise<{ fresh: Map<string, number>; answered: Set<string> } | undefined>((resolve) => {
    waiting.push((ok) => resolve(ok ? { fresh: new Map(ids.map((id) => [id, at('09:03:00')])), answered: new Set(ids) } : undefined));
  });
  const h = await open(dir, { market, backfill });
  h.trade(5000, '09:00:00');
  assert.ok((await h.command(create('a', 'day.low', 0))).ok);
  h.trade(4950, '09:01:00'); // 查詢途中破了
  h.trade(5010, '09:01:10'); // 又彈回
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fired(h), []);
  waiting.shift()!(true);
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@4950']);
  // 查不到（失敗、預算不夠）：查詢途中那一筆越過價位照樣觸發
  assert.ok((await h.command(create('b', 'day.high', 0))).ok);
  assert.equal(h.alerts.list().find((a) => a.id === 'b')?.level, 5011);
  h.trade(5020, '09:02:00');
  h.trade(5000, '09:02:10');
  waiting.shift()!(false);
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@4950', 'b@5020']);
});

test('破當日低：同一條查詢途中停用又重新啟用：先回來的那一次不放開，等後來那一次', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const waiting: ((ok: boolean) => void)[] = [];
  const backfill = (ids: string[]) => new Promise<{ fresh: Map<string, number>; answered: Set<string> } | undefined>((resolve) => {
    waiting.push((ok) => resolve(ok ? { fresh: new Map(ids.map((id) => [id, at('09:03:00')])), answered: new Set(ids) } : undefined));
  });
  const h = await open(dir, { market, backfill });
  h.trade(5000, '09:00:00');
  assert.ok((await h.command(create('a', 'day.low', 0))).ok);
  assert.ok((await h.command({ op: 'update', alertId: 'a', revision: 0, enabled: false })).ok);
  assert.ok((await h.command({ op: 'update', alertId: 'a', revision: 1, enabled: true })).ok);
  assert.equal(waiting.length, 2);
  waiting.shift()!(false); // 第一次查詢回來（查不到）
  await new Promise((r) => setTimeout(r, 20)); // 不用 idle()：它會等第二次查詢
  h.trade(4990, '09:01:00'); // 第二次還沒回來：不判斷、只記著
  h.trade(5000, '09:01:10');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fired(h), []);
  waiting.shift()!(true);
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@4990']);
});

test('破當日低：還在等第一筆時查快照失敗，用手上的快照（查詢期間的成交）定價位，下一筆照常判斷', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const waiting: (() => void)[] = [];
  const backfill = () => new Promise<undefined>((resolve) => { waiting.push(() => resolve(undefined)); });
  const h = await open(dir, { market, backfill });
  const low = await h.command(create('low', 'day.low', 0));
  assert.ok(low.ok && low.alert?.level === undefined, JSON.stringify(low));
  h.trade(5000, '09:00:00'); // 查詢期間的第一筆
  waiting.shift()!();
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4999);
  h.trade(4950, '09:00:30');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4950']);
});

test('破當日低：設定時手上的快照還沒有今天的成交（還沒刷新），查快照有成交就馬上定價位', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const backfill = async (ids: string[]) => {
    Object.assign(market.state, { last: 5010, high: 5030, low: 5000 });
    return { fresh: new Map(ids.map((id) => [id, at('09:01:00')])), answered: new Set(ids) };
  };
  const h = await open(dir, { market, backfill });
  h.clock.now = at('09:01:00');
  const low = await h.command(create('low', 'day.low', 0));
  assert.ok(low.ok && low.alert?.level === undefined && low.notes.includes('waitingOpen'), JSON.stringify(low));
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4999);
  h.trade(4990, '09:01:30'); // 真的破了 50.00
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4990']);
});

test('破當日低（等第一筆）：看到的第一筆不是今天第一筆（斷線、睡著跨過開盤）時查一次快照對價位', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const backfill = async (ids: string[]) => {
    market.state.low = 4900;
    return { fresh: new Map(ids.map((id) => [id, at('09:10:00')])), answered: new Set(ids) };
  };
  const h = await open(dir, { market, backfill });
  assert.ok((await h.command(create('low', 'day.low', 0, { daily: true }))).ok);
  h.trade(4950, '09:10:00', { cumVolume: 5000 });
  await h.alerts.idle();
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4899);
  h.trade(4920, '09:10:05');
  await h.alerts.idle();
  assert.deepEqual(fired(h), []);
});

test('破當日低：開盤時成交沒照順序到，比定價位那一筆還早的晚到成交不觸發', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.ok((await h.command(create('low', 'day.low', 0, { daily: true }))).ok);
  h.trade(5000, '09:00:05'); // 先到：定出最低 50.00
  assert.equal(h.alerts.list().find((a) => a.id === 'low')?.level, 4999);
  h.trade(4990, '09:00:01'); // 晚到、時間比較早：算在定價位之前
  await h.alerts.idle();
  assert.deepEqual(fired(h), []);
  h.trade(4985, '09:00:10');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['low@4985']);
});

test('過當日高：只有快照（不是即時）時，快照有今天的成交就定價位；之後快照的最高更高就觸發', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  market.state.mode = 'snapshot';
  const h = await open(dir, { market });
  assert.ok((await h.command(create('high', 'day.high', 0))).ok);
  Object.assign(market.state, { last: 5000, high: 5020, low: 4990 });
  h.clock.now = at('09:05:00');
  h.alerts.onSnapshots();
  assert.equal(h.alerts.list().find((a) => a.id === 'high')?.level, 5021);
  Object.assign(market.state, { last: 5010, high: 5050 });
  h.clock.now = at('09:06:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.deepEqual([...new Set(h.events.filter((e) => e.kind === 'trigger').map((e) => e.alertId))], ['high']);
});

test('B1-4-2 ① 盤中設定、當下已經成立：先問；設了要離開再回來才觸發', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  h.trade(5200, '09:10:00');
  const first = await h.command(create('a', 'price.gte', 5100));
  assert.deepEqual(first, { ok: false, code: 'alreadyMet', price: 5200 });
  assert.equal(h.alerts.list().length, 0);
  const second = await h.command(create('a', 'price.gte', 5100, { ifMet: true }));
  assert.ok(second.ok && second.alert?.side === 'met');
  h.trade(5150, '09:11:00');
  h.trade(5100, '09:12:00');
  assert.deepEqual(fired(h), []);
  h.trade(5050, '09:13:00');
  h.trade(5100, '09:14:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5100']);
  // 一次性：觸發後停用。
  const after = h.alerts.list().find((a) => a.id === 'a')!;
  assert.equal(after.enabled, false);
  assert.equal(after.lastTriggeredDay, DAY1);
  h.trade(5000, '09:15:00');
  h.trade(5200, '09:16:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5100']);
});

test('B1-4-2 ② 開盤前設定（參考價在線下），開盤第一筆跳空到線上：觸發', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  assert.equal(h.alerts.list()[0]!.side, 'pending');
  h.trade(5300, '09:00:05');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5300']);
});

test('B1-4-2 「不知道」的第一筆只定邊；同一條一天只觸發一次（每天重新啟用的）', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  market.state.ref = undefined; // 新上市：沒有參考價也還沒成交
  const h = await open(dir, { market });
  const r = await h.command(create('a', 'price.gte', 5100, { daily: true }));
  assert.ok(r.ok && r.alert?.side === 'unknown' && r.notes.includes('unknownSide'));
  h.trade(5200, '09:00:05');
  assert.equal(h.alerts.list()[0]!.side, 'met');
  h.trade(5000, '09:01:00');
  h.trade(5150, '09:02:00');
  h.trade(5000, '09:03:00');
  h.trade(5150, '09:04:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5150']);
  assert.equal(h.alerts.list()[0]!.enabled, true);
});

test('B1-4-2 ③ 伺服器重開後邊照存起來的：重開前已經在線上的不會再響', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const clock = { now: at('08:30:00') };
  const h = await open(dir, { market, clock });
  h.trade(5200, '09:10:00');
  assert.ok((await h.command(create('a', 'price.gte', 5100, { daily: true, ifMet: true }))).ok);
  h.trade(5050, '09:11:00');
  h.trade(5150, '09:12:00'); // 觸發，之後在線上
  await h.alerts.idle();
  await h.storage.close();

  const h2 = await open(dir, { market, clock });
  assert.equal(h2.alerts.list()[0]!.side, 'met');
  h2.trade(5200, '09:20:00');
  h2.trade(5050, '09:21:00');
  h2.trade(5150, '09:22:00'); // 今天已經觸發過：一天一次
  await h2.alerts.idle();
  assert.deepEqual(fired(h2), []);
  // 隔天參考價 51.50 已經在線上：要先離開再回來才響（④）。
  market.newDay(DAY2, 5150);
  h2.alerts.onDay(DAY2);
  assert.equal(h2.alerts.list()[0]!.side, 'met');
  h2.trade(5200, '09:00:05');
  assert.deepEqual(fired(h2), []);
  h2.trade(5050, '09:05:00');
  h2.trade(5100, '09:06:00');
  await h2.alerts.idle();
  assert.deepEqual(fired(h2), ['a@5100']);
});

test('B1-4-2 ④ 每天重新啟用：前一天收盤在線上，隔天換日照參考價定邊，先離開再回來才響', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('a', 'price.gte', 5100, { daily: true }))).ok);
  h.trade(5150, '09:00:05');
  h.trade(5200, '13:29:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5150']);
  market.newDay(DAY2, 5200);
  h.alerts.onDay(DAY2);
  const armed = h.alerts.list()[0]!;
  assert.equal(armed.side, 'met');
  assert.equal(armed.levelDay, DAY2);
  h.trade(5300, '09:00:05');
  h.trade(5000, '09:10:00');
  h.trade(5100, '09:20:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5150', 'a@5100']);
});

test('漲跌幅的提醒每天照新的參考價換算、照當時的價格重新定邊（一次性的也一樣）', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('c', 'change.gte', 500))).ok);
  assert.equal(h.alerts.list()[0]!.level, 5250);
  market.newDay(DAY2, 6000);
  h.alerts.onDay(DAY2);
  const next = h.alerts.list()[0]!;
  assert.equal(next.level, 6300);
  assert.equal(next.levelDay, DAY2);
  assert.equal(next.side, 'pending');
  h.trade(6300, '09:00:05');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['c@6300']);
});

test('B1-4-3 儲存：同一個 op_id 只做一次；舊的 revision 被擋；重開、刪掉 market.sqlite 之後設定、邊與紀錄都在', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const clock = { now: at('08:30:00') };
  const h = await open(dir, { market, clock });
  const once = await h.command(create('a', 'price.gte', 5100), 'same-op');
  const twice = await h.command(create('a', 'price.gte', 5100), 'same-op');
  assert.deepEqual(twice, once);
  assert.equal(h.changes.length, 1);
  assert.equal(h.alerts.list().length, 1);
  const stale = await h.command({ op: 'update', alertId: 'a', revision: 7, value: 5200 });
  assert.deepEqual(stale, { ok: false, code: 'staleRevision' });
  const updated = await h.command({ op: 'update', alertId: 'a', revision: 0, value: 5200 });
  assert.ok(updated.ok && updated.alert?.revision === 1 && updated.alert.value === 5200);
  assert.ok((await h.command(create('b', 'price.lte', 4900, { daily: true }))).ok);
  assert.ok((await h.command(create('gone', 'price.lte', 4000))).ok);
  assert.ok((await h.command({ op: 'delete', alertId: 'gone', revision: 0 })).ok);
  assert.deepEqual(await h.command({ op: 'delete', alertId: 'gone', revision: 0 }), { ok: false, code: 'unknownAlert' });
  h.trade(4950, '09:00:05');
  h.trade(4900, '09:01:00'); // b 觸發
  h.trade(4950, '09:02:00');
  await h.alerts.idle();
  const before = { alerts: h.alerts.list(), events: await h.alerts.events() };
  assert.equal(before.events.length, 1);
  assert.equal(before.events[0]!.push, 'sent');
  await h.storage.close();

  // 刪掉 market.sqlite（D-005：提醒放在 userdata.sqlite）。
  rmSync(join(dir, 'market.sqlite'), { force: true });
  for (const suffix of ['-wal', '-shm']) rmSync(join(dir, `market.sqlite${suffix}`), { force: true });
  const h2 = await open(dir, { market, clock });
  assert.deepEqual(h2.alerts.list(), before.alerts);
  assert.deepEqual(await h2.alerts.events(), before.events);
  // b 的邊（重開前最後是 49.50，在線上方：還沒到）也照存起來的。
  assert.equal(h2.alerts.list().find((a) => a.id === 'b')?.side, 'pending');
});

test('B1-4-3 第 2 版的 userdata.sqlite 升到第 3 版：升級前留下備份，自選股與裝置都沒變；比程式新就拒絕啟動', async (t) => {
  const dir = tempDir(t);
  const path = join(dir, 'userdata.sqlite');
  const now = () => 1_796_100_000_000_000;
  const v2 = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 2) });
  v2.db.exec("INSERT INTO watchlist_group (id, name, position, revision, updated_at) VALUES ('g1', '電子股', 0, 3, 0)");
  v2.db.exec("INSERT INTO watchlist_item (group_id, instrument, position) VALUES ('g1', 'TWSE:00009', 0)");
  v2.db.prepare('INSERT INTO device (id, label, key_hash, created_at) VALUES (?, ?, ?, ?)').run('d1', 'iOS Safari', createHash('sha256').update('d1').digest(), 5);
  const rows = (db: DatabaseSync) => ({
    groups: db.prepare('SELECT * FROM watchlist_group ORDER BY id').all(),
    items: db.prepare('SELECT * FROM watchlist_item ORDER BY group_id, position').all(),
    devices: db.prepare('SELECT * FROM device ORDER BY id').all(),
  });
  const before = rows(v2.db);
  v2.db.close();

  // 只升到第 3 版（之後的版本加的欄位不在這個測試的範圍：第 5 版在 watchlist.test.ts）
  const opened = await openUserdata(path, { now, migrations: MIGRATIONS.slice(0, 3) });
  closeBeforeRemoving(dir, async () => opened.db.close());
  assert.ok(USERDATA_FORMAT >= 3);
  assert.equal(opened.upgradedFrom, 2);
  assert.ok(opened.backupPath && existsSync(opened.backupPath));
  assert.deepEqual(rows(opened.db), before);
  assert.deepEqual(opened.db.prepare('SELECT * FROM alert').all(), []);
  // 備份是第 2 版、沒有提醒的表。
  const backup = new DatabaseSync(opened.backupPath, { readOnly: true });
  assert.equal((backup.prepare("SELECT value FROM meta WHERE key = 'format'").get() as { value: string }).value, '2');
  assert.equal(backup.prepare("SELECT name FROM sqlite_master WHERE name = 'alert'").get(), undefined);
  backup.close();
  opened.db.exec(`UPDATE meta SET value = '${USERDATA_FORMAT + 1}' WHERE key = 'format'`);
  opened.db.close();
  await assert.rejects(openUserdata(path, { now }), FormatTooNewError);
});

test('B1-4-3 上限：每份伺服器 200 條；價位不合法的拒絕', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.deepEqual(await h.command(create('bad', 'price.gte', 0)), { ok: false, code: 'badValue' });
  assert.deepEqual(await h.command(create('bad2', 'change.gte', 9901)), { ok: false, code: 'badValue' });
  assert.deepEqual(await h.command(create('bad3', 'price.gte', 51.5)), { ok: false, code: 'badValue' });
  assert.deepEqual(await h.command({ op: 'create', alertId: 'x', instrument: 'TWSE:00008', condition: 'price.gte', value: 100, daily: false }), { ok: false, code: 'badInstrument' });
  assert.deepEqual(await h.command({ op: 'create', alertId: 'x', instrument: ID, condition: 'price.near', value: 100, daily: false } as never), { ok: false, code: 'badCommand' });
  for (let i = 0; i < 200; i++) assert.ok((await h.command(create(`a${i}`, 'price.gte', 6000 + i * 10))).ok);
  assert.deepEqual(await h.command(create('over', 'price.gte', 7000)), { ok: false, code: 'tooManyAlerts' });
});

test('B1-4-4 寫好觸發紀錄、送出推播之前強制結束：重開後 5 分鐘內的補送一次（同一個 tag）；一次性的不會又觸發', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const clock = { now: at('08:30:00') };
  // 推播送不出去（停在送出之前），之後強制結束儲存。
  let stuck: AlertPayload | undefined;
  const h = await open(dir, { market, clock, notifier: (payload) => { stuck = payload; return new Promise(() => undefined); } });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  h.trade(5150, '09:00:05');
  await within((async () => { while (!stuck) await new Promise((r) => setTimeout(r, 5)); })(), '等觸發寫好、開始送');
  await h.storage.kill();

  clock.now += 2 * 60 * 1_000_000;
  const h2 = await open(dir, { market, clock });
  await h2.alerts.idle();
  assert.equal(h2.sent.length, 1);
  assert.equal(h2.sent[0]!.tag, stuck!.tag);
  assert.equal(h2.sent[0]!.body, stuck!.body);
  const events = await h2.alerts.events();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.push, 'sent');
  assert.equal(h2.alerts.list()[0]!.enabled, false);
  h2.trade(5000, '09:05:00');
  h2.trade(5200, '09:06:00');
  await h2.alerts.idle();
  assert.equal((await h2.alerts.events()).length, 1);
  assert.equal(h2.sent.length, 1);
});

test('B1-4-4 超過 5 分鐘才重開：不補送，紀錄改成「沒送到」', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const clock = { now: at('08:30:00') };
  let started = false;
  const h = await open(dir, { market, clock, notifier: () => { started = true; return new Promise(() => undefined); } });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  h.trade(5150, '09:00:05');
  await within((async () => { while (!started) await new Promise((r) => setTimeout(r, 5)); })(), '等觸發寫好、開始送');
  await h.storage.kill();
  clock.now += 6 * 60 * 1_000_000;
  const h2 = await open(dir, { market, clock });
  await h2.alerts.idle();
  assert.equal(h2.sent.length, 0);
  assert.equal((await h2.alerts.events())[0]!.push, 'failed');
});

test('啟動時送推播的那一邊還沒接上就觸發的：接上時送一次，不和重開前的待送重複', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir, { start: false });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  h.trade(5150, '09:00:05');
  await h.alerts.idle();
  await h.alerts.start(async (payload) => { h.sent.push(payload); return OK; });
  await h.alerts.idle();
  assert.equal(h.sent.length, 1);
  assert.equal((await h.alerts.events())[0]!.push, 'sent');
});

test('B1-4-9 log 裡沒有提醒的價位與觸發的價格', async (t) => {
  const dir = tempDir(t);
  const lines: string[] = [];
  const log = createLogger({ dir: join(dir, 'logs'), now: () => at('09:00:00'), echo: (line) => lines.push(line) });
  t.after(() => log.close());
  const h = await open(dir, { log });
  // 價格都編成不會出現在其他欄位的數字：73.45、71.35、75.95。
  h.market.state.ref = 7345;
  assert.ok((await h.command(create('a', 'price.gte', 7595))).ok);
  assert.ok((await h.command(create('b', 'price.lte', 7135))).ok);
  assert.deepEqual(await h.command(create('c', 'price.lte', 7400)), { ok: false, code: 'alreadyMet', price: 7345 });
  assert.ok((await h.command(create('d', 'change.gte', 250))).ok); // 75.30
  assert.ok((await h.command({ op: 'update', alertId: 'a', revision: 0, value: 7595, daily: true })).ok);
  assert.ok((await h.command({ op: 'delete', alertId: 'd', revision: 0 })).ok);
  assert.deepEqual(await h.command({ op: 'update', alertId: 'b', revision: 9, value: 7135 }), { ok: false, code: 'staleRevision' });
  h.trade(7600, '09:00:05');
  h.trade(7100, '09:01:00');
  await h.alerts.idle();
  assert.equal(fired(h).length, 2);
  assert.ok(lines.some((line) => line.includes('alert.triggered')));
  for (const line of lines) {
    const { t: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
    const text = JSON.stringify(rest);
    for (const price of ['7595', '75.95', '7135', '71.35', '7600', '76.00', '7100', '71.00', '7345', '73.45', '7400', '74.00', '7530', '75.30']) {
      assert.ok(!text.includes(price), `log 裡有價格 ${price}：${text}`);
    }
  }
});

test('換日後第一筆看那一檔全部：昨天最後一筆在線上、今天參考價在線下，開盤跳空到線上的照樣觸發', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('a', 'price.gte', 5100, { daily: true }))).ok);
  h.trade(5150, '09:00:05');
  h.trade(5200, '13:29:00'); // 昨天最後一筆 52.00
  market.newDay(DAY2, 5000); // 今天參考價 50.00（例如除息）
  h.alerts.onDay(DAY2);
  assert.equal(h.alerts.list()[0]!.side, 'pending');
  h.trade(5250, '09:00:05'); // 52.00 → 52.50 之間沒有 51.00，只看兩筆之間的話會漏
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5150', 'a@5250']);
});

test('盤後定價不判斷；比上一筆舊的成交只看會不會觸發；漲跌幅的價位還是前一天的（換日到一半）不判斷', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  assert.ok((await h.command(create('c', 'change.lte', 500))).ok); // 47.50
  assert.ok((await h.command(create('d', 'price.lte', 4900, { daily: true, ifMet: false }))).ok);
  h.trade(5000, '13:20:00');
  h.trade(5200, '14:00:00', { session: 'fixed' });
  await h.alerts.idle();
  assert.deepEqual(fired(h), []);
  // 晚到的舊成交：唯一碰到 51.00 的那一筆，照樣觸發；新的那一筆（50.00）之後，d 的邊不被舊的價格改掉。
  h.trade(5200, '13:10:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5200']);
  assert.equal(h.alerts.list().find((x) => x.id === 'd')!.side, 'pending');
  h.trade(4900, '13:25:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5200', 'd@4900']);
  // 換到下一個交易日、還沒叫 onDay（核心還在載入今天的參考價）：昨天的 47.50 不能用。
  market.newDay(DAY2, 4000);
  h.trade(4700, '09:00:05');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5200', 'd@4900']);
  h.alerts.onDay(DAY2); // 今天的跌 5% 是 38.00
  h.trade(3800, '09:01:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5200', 'd@4900', 'c@3800']);
});

test('補查的基準（4c 用）：邊變成「還沒到」時記下交易日與當天已知的高低，換日時換成新的交易日、沒有高低', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('a', 'price.gte', 5100, { daily: true }))).ok);
  let stored = (await h.storage.loadAlerts())[0]!;
  assert.deepEqual([stored.baseDay, stored.baseHigh, stored.baseLow], [DAY1, undefined, undefined]);
  h.trade(4900, '09:00:05');
  h.trade(5150, '09:01:00'); // 觸發
  h.trade(5050, '09:02:00'); // 離開：基準是今天、高 51.50、低 49.00
  await h.alerts.idle();
  stored = (await h.storage.loadAlerts())[0]!;
  assert.deepEqual([stored.side, stored.baseDay, stored.baseHigh, stored.baseLow], ['pending', DAY1, 5150, 4900]);
  market.newDay(DAY2, 5050);
  h.alerts.onDay(DAY2);
  await h.alerts.idle();
  stored = (await h.storage.loadAlerts())[0]!;
  assert.deepEqual([stored.side, stored.baseDay, stored.baseHigh, stored.baseLow, stored.levelDay], ['pending', DAY2, undefined, undefined, DAY2]);
});

test('紀錄抄下使用者設的值：提醒刪掉之後補送，漲跌幅照樣寫得出條件', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const clock = { now: at('08:30:00') };
  let stuck = false;
  const h = await open(dir, { market, clock, notifier: () => { stuck = true; return new Promise(() => undefined); } });
  assert.ok((await h.command(create('c', 'change.gte', 500, { daily: true }))).ok); // 52.50
  h.trade(5250, '09:00:05');
  await within((async () => { while (!stuck) await new Promise((r) => setTimeout(r, 5)); })(), '等觸發寫好、開始送');
  const revision = h.alerts.list()[0]!.revision;
  assert.ok((await h.command({ op: 'delete', alertId: 'c', revision })).ok);
  await h.storage.kill();
  clock.now += 60 * 1_000_000;
  const h2 = await open(dir, { market, clock });
  await h2.alerts.idle();
  assert.equal(h2.sent.length, 1);
  assert.match(h2.sent[0]!.body, /^漲幅到 \+5%（52\.50），成交 52\.50/);
  assert.equal((await h2.alerts.events())[0]!.value, 500);
});

test('觸發紀錄寫不進去：再試；還是不行照樣送推播（不漏掉提醒）', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  const original = h.storage.recordAlertEvent;
  let calls = 0;
  h.storage.recordAlertEvent = () => { calls++; return Promise.reject(new Error('磁碟滿了')); };
  t.after(() => { h.storage.recordAlertEvent = original; });
  h.trade(5150, '09:00:05');
  await h.alerts.idle();
  assert.equal(calls, 3);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.tag, `alert:a:${DAY1}`);
});

test('同一個 op_id 先用在自選股的指令，再用在提醒：各算各的', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  // 自選股的指令（群組不存在，被拒絕也會記下 op_id）。
  await h.storage.applyWatchlist({ opId: 'shared-op', deviceId: 'dev1', command: { op: 'add', groupId: 'nope', instrument: ID } }, h.clock.now);
  const result = await h.command(create('a', 'price.gte', 5100), 'shared-op');
  assert.ok(result.ok, JSON.stringify(result));
});

test('核心接線：成交進來就判斷、推出紀錄；換日時漲跌幅照新的參考價換算', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: simAt('08:30:00') });
  const id = 'SIM:A001';
  const info = h.core.instrument(id)!;
  const reference = h.core.snapshots.get(id)!.referencePrice;
  const level = addTicks(tickRule(info.tickRule), reference, 3);
  const events: AlertEvent[] = [];
  h.core.alerts.onEvent((e) => events.push(e));
  const apply = (opId: string, command: AlertCommand) => h.core.alerts.apply({ opId, deviceId: 'dev1', command });
  const r = await apply('o1', { op: 'create', alertId: 'a', instrument: id, condition: 'price.gte', value: level, daily: false });
  assert.ok(r.ok && r.alert?.side === 'pending', JSON.stringify(r));
  assert.ok((await apply('o2', { op: 'create', alertId: 'c', instrument: id, condition: 'change.gte', value: 900, daily: true })).ok);
  await h.advance(simAt('09:00:10'), 10_000_000);
  h.inject({ type: 'trade', v: 0, source: 'sim', ts: simAt('09:00:10'), instrument: id, price: level, size: 1000, side: 'buy' });
  await h.core.alerts.idle();
  assert.deepEqual(events.filter((e) => e.kind === 'trigger').map((e) => [e.alertId, e.price]), [['a', level]]);
  const next = addDays(SIM_DAY, 1);
  await h.advance(simAt('08:01:00', next), 60_000_000);
  assert.ok(await h.waitFor(() => h.core.alerts.list().find((a) => a.id === 'c')?.levelDay === next), '換日之後漲跌幅照新的參考價換算');
  const c = h.core.alerts.list().find((a) => a.id === 'c')!;
  const nextReference = h.core.snapshots.get(id)!.referencePrice;
  assert.equal(c.level, changeLevel(tickRule(info.tickRule), nextReference, 900, true));
});

test('成交時間比收到的時間晚太多（來源的時鐘錯了）：不讓之後的成交都被當成舊的', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  const ts = at('12:00:00');
  h.alerts.onTrade({ type: 'trade', v: 0, source: 'test', ts, recvTs: at('09:00:00'), instrument: ID, price: 5000, size: 1, side: 'unknown' });
  h.trade(5000, '09:00:30');
  h.trade(5100, '09:01:00');
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['a@5100']);
});

test('邊變了推給裝置；換日時一條算錯不擋其他條', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const h = await open(dir, { market });
  assert.ok((await h.command(create('a', 'price.gte', 5100, { daily: true }))).ok);
  h.trade(5150, '09:00:05');
  h.trade(5050, '09:01:00');
  await h.alerts.idle();
  const last = h.changes.at(-1)!;
  assert.deepEqual(last.alerts.map((x) => [x.id, x.side]), [['a', 'pending']]);
  // 漲跌幅的那一條換算時丟錯（不認得的升降單位規則）：價格的那一條照樣換日。
  market.state.ref = undefined;
  assert.ok((await h.command(create('x', 'change.gte', 300))).ok);
  market.newDay(DAY2, 5000);
  const original = market.market.instrument;
  market.market.instrument = (id: string) => (id === ID ? { ...INSTRUMENT, tickRule: 'no-such-rule' } : undefined);
  t.after(() => { market.market.instrument = original; });
  h.alerts.onDay(DAY2);
  assert.equal(h.alerts.list().find((x) => x.id === 'a')!.levelDay, DAY2);
});

test('啟動時讀待送失敗：照樣接上推播、送排著的，之後的觸發也照送', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir, { start: false });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  assert.ok((await h.command(create('b', 'price.gte', 5300))).ok);
  h.trade(5150, '09:00:05');
  await h.alerts.idle();
  h.storage.pendingAlertEvents = () => Promise.reject(new Error('讀不到'));
  await assert.rejects(h.alerts.start(async (payload) => { h.sent.push(payload); return OK; }));
  h.trade(5300, '09:01:00');
  await h.alerts.idle();
  assert.deepEqual(h.sent.map((p) => p.tag), [`alert:a:${DAY1}`, `alert:b:${DAY1}`]);
});

test('讀待送的途中觸發的（已經接上推播）：直接送，不因為也在待送清單裡再送一次', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir, { start: false });
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  const original = h.storage.pendingAlertEvents;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  h.storage.pendingAlertEvents = async () => { await gate; return original(); };
  const starting = h.alerts.start(async (payload) => { h.sent.push(payload); return OK; });
  h.trade(5150, '09:00:05');
  await within((async () => { while (!h.sent.length) await new Promise((r) => setTimeout(r, 5)); })(), '觸發的直接送');
  release();
  await starting;
  await h.alerts.idle();
  assert.equal(h.sent.length, 1);
});

test('觸發紀錄第一次寫不進去、第二次寫進去：紀錄一筆、推播送一次、結果記成已送', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  assert.ok((await h.command(create('a', 'price.gte', 5100))).ok);
  const original = h.storage.recordAlertEvent.bind(h.storage);
  let calls = 0;
  h.storage.recordAlertEvent = (event, alert) => (++calls === 1 ? Promise.reject(new Error('檔被鎖住')) : original(event, alert));
  h.trade(5150, '09:00:05');
  await h.alerts.idle();
  assert.equal(calls, 2);
  assert.equal(h.sent.length, 1);
  const events = await h.alerts.events();
  assert.deepEqual(events.map((e) => [e.alertId, e.push]), [['a', 'sent']]);
  assert.equal((await h.storage.loadAlerts())[0]!.enabled, false);
});

// ---- 4b 盯盤與推播 ----

test('B1-4-5 不同商品的提醒到額度的五成：新的商品被拒絕、寫出原因；同一檔再設一條照樣可以', async (t) => {
  const dir = tempDir(t);
  const reported: string[][] = [];
  const h = await open(dir, { quota: 3, onInstruments: (list) => reported.push(list) }); // 3 的五成 = 1 檔
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  const other = await h.command({ ...create('b', 'price.gte', 5200), instrument: ID2 } as AlertCommand);
  assert.deepEqual(other, { ok: false, code: 'tooManyInstruments' });
  assert.ok((await h.command(create('c', 'price.lte', 4800))).ok, '同一檔不算新的商品');
  await h.alerts.idle();
  assert.deepEqual(reported, [[ID]], '有提醒的那幾檔交給核心去訂');
  // 一次性的兩條都觸發、停用之後：沒有提醒的商品了，新的商品可以設；核心收到空的清單。
  h.trade(5200, '09:01:00');
  h.trade(4800, '09:02:00');
  await h.alerts.idle();
  assert.deepEqual(reported.at(-1), []);
  assert.ok((await h.command({ ...create('b2', 'price.gte', 5200), instrument: ID2 } as AlertCommand)).ok);
  await h.alerts.idle();
  assert.deepEqual(reported.at(-1), [ID2]);
  // 重新啟用原本那一檔的：又超過了。
  const a = h.alerts.list().find((x) => x.id === 'a')!;
  assert.deepEqual(await h.command({ op: 'update', alertId: 'a', revision: a.revision, enabled: true, ifMet: true }), { ok: false, code: 'tooManyInstruments' });
  await h.storage.close();
});

test('4b 第 5 點：設提醒時一台訂了推播的裝置都沒有，回一個警告', async (t) => {
  const none = await open(tempDir(t), { pushDevices: 0 });
  const r = await none.command(create('a', 'price.gte', 5200));
  assert.ok(r.ok && r.notes.includes('noPushDevice'));
  await none.storage.close();
  const one = await open(tempDir(t), { pushDevices: 1 });
  const r2 = await one.command(create('a', 'price.gte', 5200));
  assert.ok(r2.ok && !r2.notes.includes('noPushDevice'));
  await one.storage.close();
});

test('B1-4-5 設定之後拿不到即時訂閱：盤中、來源連著的時候 60 秒後推一則「改用快照」、標出來；接回即時再推一則；一天最多 2 次', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  const modes: string[][] = [];
  h.alerts.onMode((list) => modes.push(list));
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  const step = async (seconds: number) => { h.clock.now += seconds * 1_000_000; h.alerts.tick(); await h.alerts.idle(); };
  h.clock.now = at('09:10:00');
  h.market.state.mode = 'snapshot';
  await step(0);
  await step(59);
  assert.equal(h.sent.length, 0, '還不到 60 秒');
  await step(2);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.kind, 'notice');
  assert.match(h.sent[0]!.body, /00009.*改用快照/);
  assert.equal(h.sent[0]!.tag, `alert-mode:${DAY1}`);
  assert.deepEqual(h.alerts.snapshotMode(), [ID]);
  assert.deepEqual(modes, [[ID]]);
  // 接回即時：拿掉標記、再推一則。
  h.market.state.mode = 'realtime';
  await step(1);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1]!.body, /00009.*恢復即時/);
  assert.deepEqual(h.alerts.snapshotMode(), []);
  // 第二次：照樣推；第三次只標出來、不推（恢復也不推）。
  for (const round of [2, 3]) {
    h.market.state.mode = 'snapshot';
    await step(1);
    await step(61);
    assert.deepEqual(h.alerts.snapshotMode(), [ID], `第 ${round} 次標出來`);
    h.market.state.mode = 'realtime';
    await step(1);
  }
  assert.equal(h.sent.length, 4, '第三次沒推');
  // 換日之後次數重算。
  h.market.newDay(DAY2, 5000);
  h.alerts.onDay(DAY2);
  h.market.state.mode = 'snapshot';
  h.clock.now = at('09:10:00', DAY2);
  await step(0);
  await step(61);
  assert.equal(h.sent.length, 5);
  assert.equal(h.sent[4]!.tag, `alert-mode:${DAY2}`);
  await h.storage.close();
});

test('B1-4-5 來源整個斷線（不是盤中、來源連著）：不計時、不推「改用快照」（斷線歸 4c）', async (t) => {
  const h = await open(tempDir(t));
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  h.market.state.mode = 'snapshot';
  h.market.state.watching = false;
  for (let i = 0; i < 10; i++) { h.clock.now += 10_000_000; h.alerts.tick(); }
  await h.alerts.idle();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.alerts.snapshotMode(), []);
  // 接回來（還是快照）：從這時開始算 60 秒。
  h.market.state.watching = true;
  h.alerts.tick();
  h.clock.now += 30_000_000;
  h.alerts.tick();
  await h.alerts.idle();
  assert.equal(h.sent.length, 0, '接回來才 30 秒');
  await h.storage.close();
});

test('4b 第 2 點：用快照的那幾檔每次快照照當天最高價判斷，碰到又回去的也觸發、標「快照」；設定前就碰過、沒有更高的標「判斷不了」一天一次', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir);
  h.market.state.mode = 'snapshot';
  // 碰到又回去：快照的最高 52.10、最新 51.00。
  assert.ok((await h.command(create('touch', 'price.gte', 5200))).ok);
  h.alerts.onLiveMode(ID, 'snapshot'); // 08:30 起就不是即時
  Object.assign(h.market.state, { last: 5100, high: 5210, low: 5000 });
  h.clock.now = at('09:30:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  const touch = h.events.find((e) => e.alertId === 'touch')!;
  assert.equal(touch.kind, 'trigger');
  assert.equal(touch.via, 'snapshot');
  assert.equal(touch.late, 'late');
  assert.equal(touch.tradeTs, undefined, '看不出幾點碰到，不編時間');
  assert.match(h.sent.find((p) => p.tag.startsWith('alert:touch'))!.body, /快照判斷，最多晚 30 分鐘/);
  // 設定的時候當天最高已經過價位（52.10 ≥ 52.00 的另一條），之後的快照沒有更高：判斷不了，一天只標一次、不觸發。
  assert.ok((await h.command(create('before', 'price.gte', 5200))).ok);
  h.clock.now = at('10:00:00');
  h.alerts.onSnapshots();
  Object.assign(h.market.state, { last: 5150 });
  h.clock.now = at('10:30:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  const before = h.events.filter((e) => e.alertId === 'before');
  assert.deepEqual([...new Set(before.map((e) => `${e.kind}/${e.late}`))], ['unsure/unknown']);
  assert.equal(new Set(before.map((e) => e.id)).size, 1, '一天一次');
  assert.equal(h.alerts.list().find((a) => a.id === 'before')!.enabled, true, '沒有觸發');
  // 之後更高、碰到價位：觸發。
  Object.assign(h.market.state, { last: 5150, high: 5220 });
  h.clock.now = at('11:00:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.ok(h.events.some((e) => e.alertId === 'before' && e.kind === 'trigger' && e.via === 'snapshot'));
  // 接回即時（接回之後的那一份快照補比過斷掉的那段）之後設的：即時的不看快照。
  h.market.state.mode = 'realtime';
  h.alerts.onLiveMode(ID, 'realtime');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.ok((await h.command(create('rt', 'price.gte', 5300))).ok);
  Object.assign(h.market.state, { high: 5310 });
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.ok(!h.events.some((e) => e.alertId === 'rt'));
  await h.storage.close();
});

test('4b 第 2 點：即時訂閱斷了一段又接回，那段碰到又回去的，接回之後才查的快照照樣觸發；比過一次就不再看；不到 1 秒的、接回之後才設的不補比', async (t) => {
  const h = await open(tempDir(t));
  assert.ok((await h.command(create('gap', 'price.gte', 5200))).ok);
  assert.ok((await h.command(create('gap2', 'price.gte', 5300))).ok);
  h.trade(5100, '09:01:00');
  // 09:10:00～09:10:20 斷了 20 秒（還不到推「改用快照」的 60 秒），那段碰到 52.10 又回 51.00；接回之後的即時成交都在線下。
  h.clock.now = at('09:10:00');
  h.alerts.onLiveMode(ID, 'snapshot');
  h.clock.now = at('09:10:20');
  h.alerts.onLiveMode(ID, 'realtime');
  h.trade(5100, '09:10:21');
  Object.assign(h.market.state, { high: 5210 });
  // 接回之前就送出去查的那一批、沒有這一檔的那一份：都不算，記號留著。
  h.clock.now = at('09:30:00');
  h.alerts.onSnapshots(new Map([[ID, at('09:10:10')]]));
  h.alerts.onSnapshots(new Map([['SIM:OTHER', at('09:30:00')]]));
  await h.alerts.idle();
  assert.ok(!h.events.some((e) => e.alertId === 'gap'));
  // 接回之後才查的這一份帶回那段的最高：觸發、標「快照」「晚到」。
  h.clock.now = at('10:00:00');
  h.alerts.onSnapshots(new Map([[ID, at('09:59:00')]]));
  await h.alerts.idle();
  const gap = h.events.filter((e) => e.alertId === 'gap' && e.kind === 'trigger');
  assert.equal(gap.length > 0, true, '接回之後的快照補比到');
  assert.equal(gap[0]!.via, 'snapshot');
  assert.equal(gap[0]!.late, 'late');
  // 比過一次：之後即時的高點（即時的成交已經逐筆看過）再高也不用快照比。
  Object.assign(h.market.state, { high: 5310 });
  h.clock.now = at('10:30:00');
  h.alerts.onSnapshots(new Map([[ID, at('10:29:00')]]));
  await h.alerts.idle();
  assert.ok(!h.events.some((e) => e.alertId === 'gap2'), '補比只做一次');

  // 不到 1 秒（剛設好、訂閱還在等回應）：不補比。
  assert.ok((await h.command(create('short', 'price.gte', 5400))).ok);
  h.clock.now = at('10:40:00');
  h.alerts.onLiveMode(ID, 'snapshot');
  h.clock.now = at('10:40:00.500');
  h.alerts.onLiveMode(ID, 'realtime');
  Object.assign(h.market.state, { high: 5410 });
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.ok(!h.events.some((e) => e.alertId === 'short'));

  // 斷了 5 秒、接回之後才設的提醒：基準是接回之後記的，不拿斷掉那段的高點補比（那是設定之前碰的）。
  h.clock.now = at('11:00:00');
  h.alerts.onLiveMode(ID, 'snapshot');
  h.clock.now = at('11:00:05');
  h.alerts.onLiveMode(ID, 'realtime');
  assert.ok((await h.command(create('later', 'price.gte', 5500))).ok);
  Object.assign(h.market.state, { high: 5510 });
  h.clock.now = at('11:30:00');
  h.alerts.onSnapshots(new Map([[ID, at('11:29:00')]]));
  await h.alerts.idle();
  assert.ok(!h.events.some((e) => e.alertId === 'later'));
  await h.storage.close();
});

test('4b 第 2 點：快照判斷往下的條件、最新價已經在線的另一邊、已經到的要先離開、每天重新啟用的一天一次', async (t) => {
  const h = await open(tempDir(t));
  h.trade(4750, '09:01:00');
  h.trade(4650, '09:02:00');
  h.trade(4750, '09:03:00'); // 當天最低 46.50、現在 47.50
  // 跌到 47.00：設定前就碰過（基準的最低 46.50），之後最新價 46.90 在線下 → 照穿越觸發。
  assert.ok((await h.command(create('down', 'price.lte', 4700))).ok);
  // 跌到 46.00：之後的最低 45.90 比基準低 → 觸發。
  assert.ok((await h.command(create('low', 'price.lte', 4600, { daily: true }))).ok);
  // 跌到 48.00：設定時已經到了（47.50 ≤ 48.00）→ 要先離開再回來。
  assert.ok((await h.command(create('met', 'price.lte', 4800, { ifMet: true }))).ok);
  h.market.state.mode = 'snapshot';
  h.alerts.onLiveMode(ID, 'snapshot');
  h.clock.now = at('09:30:00');
  Object.assign(h.market.state, { last: 4690, low: 4650 });
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['down@4690'], '最新價在線的另一邊');
  Object.assign(h.market.state, { last: 4700, low: 4590 });
  h.clock.now = at('10:00:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.deepEqual(fired(h), ['down@4690', 'low@4700'], '最低比基準低而且碰到價位');
  // 每天重新啟用的今天響過了：之後再低也不再響。
  Object.assign(h.market.state, { last: 4700, low: 4500 });
  h.clock.now = at('10:30:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.equal(fired(h).filter((f) => f.startsWith('low')).length, 1);
  // 已經到的那一條：最新價一直在線下，不響；離開（49.00）之後才開始看，再碰到才響。
  assert.ok(!fired(h).some((f) => f.startsWith('met')));
  Object.assign(h.market.state, { last: 4900, high: 4900 });
  h.clock.now = at('11:00:00');
  h.alerts.onSnapshots();
  Object.assign(h.market.state, { last: 4850, low: 4450 });
  h.clock.now = at('11:30:00');
  h.alerts.onSnapshots();
  await h.alerts.idle();
  assert.ok(fired(h).includes('met@4850'));
  await h.storage.close();
});

test('B1-4-6 觸發的推播帶紀錄的編號，送不出去時重送到觸發後 5 分鐘；送不出去記成沒送到；關機時放棄的留在待送', async (t) => {
  const dir = tempDir(t);
  const calls: { payload: AlertPayload; retryUntil: number }[] = [];
  let answer: { sent: boolean; aborted?: boolean; devices: [] } = { sent: false, devices: [] };
  const h = await open(dir, { notifier: async (payload, retryUntil) => { calls.push({ payload, retryUntil }); return answer; } });
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  assert.ok((await h.command(create('b', 'price.lte', 4800))).ok);
  h.trade(5200, '09:01:00');
  await h.alerts.idle();
  const event = h.events.find((e) => e.alertId === 'a')!;
  assert.equal(calls[0]!.payload.eventId, event.id);
  assert.equal(calls[0]!.retryUntil, event.createdAt + 5 * 60 * 1_000_000);
  assert.equal((await h.alerts.events()).find((e) => e.alertId === 'a')!.push, 'failed');
  answer = { sent: false, aborted: true, devices: [] };
  h.trade(4800, '09:02:00');
  await h.alerts.idle();
  assert.equal((await h.alerts.events()).find((e) => e.alertId === 'b')!.push, 'pending', '重開時補送');
  await h.storage.close();
});

test('B1-4-10 各段的時間都有值、照順序遞增：成交、伺服器收到、判斷完、交給推播服務、推播服務回應、手機收到', async (t) => {
  const dir = tempDir(t);
  const h = await open(dir, {
    notifier: async () => ({ sent: true, devices: [{ deviceId: 'phone', sent: true, handedAt: h.clock.now + 1_000, respondedAt: h.clock.now + 2_000 }] }),
  });
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  h.trade(5200, '09:01:00');
  await h.alerts.idle();
  const event = h.events.find((e) => e.alertId === 'a')!;
  h.alerts.received('phone', event.id, h.clock.now + 3_000);
  h.alerts.received('phone', event.id, h.clock.now + 9_000); // 重複交回的不蓋掉第一次
  h.alerts.received('phone', 999_999, h.clock.now); // 不認得的紀錄不管
  const [timing] = h.alerts.timings();
  const device = timing!.devices[0]!;
  const order = [timing!.tradeTs!, timing!.recvTs, timing!.judgedAt, device.handedAt!, device.respondedAt!, device.receivedAt!];
  assert.ok(order.every((v) => typeof v === 'number'), JSON.stringify(timing));
  assert.deepEqual([...order].sort((a, b) => a - b), order, JSON.stringify(order));
  assert.ok(new Set(order).size === order.length, '每一段都遞增');
  await h.storage.close();
});

test('B1-4-5 接上核心：只設了提醒、不在自選股、沒人看的那一檔由伺服器自己訂成交，5 分鐘、30 分鐘後都還訂著；刪掉之後才放掉', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: simAt('09:00:00') });
  const id = 'SIM:A002';
  const reference = h.core.snapshots.get(id)!.referencePrice;
  const level = addTicks(tickRule(h.core.instrument(id)!.tickRule), reference, 50);
  const r = await h.core.alerts.apply({ opId: 'o1', deviceId: 'dev1', command: { op: 'create', alertId: 'a', instrument: id, condition: 'price.gte', value: level, daily: false } });
  assert.ok(r.ok);
  const units = () => h.core.subscriptions.units().filter((u) => u.instrument === id).map((u) => `${u.kind}:${u.state}:${u.retained}`);
  assert.ok(await h.waitFor(() => units().join() === 'trade:active:false'), units().join());
  await h.advance(simAt('09:05:30'), 30_000_000);
  assert.deepEqual(units(), ['trade:active:false'], '5 分鐘後');
  await h.advance(simAt('09:35:30'), 60_000_000);
  assert.deepEqual(units(), ['trade:active:false'], '30 分鐘後');
  assert.equal(h.core.mode(id), 'realtime');
  assert.deepEqual(h.core.alerts.snapshotMode(), []);
  const alert = h.core.alerts.list()[0]!;
  assert.ok((await h.core.alerts.apply({ opId: 'o2', deviceId: 'dev1', command: { op: 'delete', alertId: 'a', revision: alert.revision } })).ok);
  assert.ok(await h.waitFor(() => units().join() === 'trade:active:true'), '沒人要了：進保留期');
});

test('4b 第 1 點：狀態通知一天共用一個 tag，內文寫現況（目前用快照的全部列出來）；盤後才接回的只拿掉標記、不推', async (t) => {
  const h = await open(tempDir(t));
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  assert.ok((await h.command({ ...create('b', 'price.gte', 5200), instrument: ID2 } as AlertCommand)).ok);
  const step = async (seconds: number) => { h.clock.now += seconds * 1_000_000; h.alerts.tick(); await h.alerts.idle(); };
  h.clock.now = at('09:10:00');
  Object.assign(h.market.state, { mode: 'snapshot', mode2: 'snapshot' });
  await step(0);
  await step(61);
  assert.equal(h.sent.length, 1, '同一刻的合成一則');
  assert.match(h.sent[0]!.body, /^00007、00009 /);
  h.market.state.mode2 = 'realtime';
  await step(1);
  assert.equal(h.sent[1]!.body, '00007 的提醒恢復即時判斷；00009 仍用快照判斷');
  // 收盤後才接回：拿掉標記、不推「恢復即時」。
  h.market.state.watching = false;
  h.market.state.mode = 'realtime';
  await step(1);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.alerts.snapshotMode(), []);
  await h.storage.close();
});

test('B1-4-6 任何一台送到就記成已送、推給裝置，不等其他台重送完', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = await open(tempDir(t), {
    notifier: async (_payload, _until, onDevice) => {
      onDevice?.({ deviceId: 'phone', sent: true, handedAt: 1, respondedAt: 2 });
      await gate; // 另一台還在重送
      onDevice?.({ deviceId: 'slow', sent: false });
      return { sent: true, devices: [{ deviceId: 'phone', sent: true, handedAt: 1, respondedAt: 2 }, { deviceId: 'slow', sent: false }] };
    },
  });
  assert.ok((await h.command(create('a', 'price.gte', 5200))).ok);
  h.trade(5200, '09:01:00');
  // 寫進資料庫之後才推給裝置：等推的那一則（背景執行緒忙的時候會久一點）。
  const end = Date.now() + 5_000;
  while (!h.events.some((e) => e.push === 'sent') && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await h.alerts.events())[0]!.push, 'sent', '另一台還沒結束就是已送');
  assert.ok(h.events.some((e) => e.alertId === 'a' && e.push === 'sent'));
  release();
  await h.alerts.idle();
  assert.equal((await h.alerts.events())[0]!.push, 'sent');
  assert.equal(h.events.filter((e) => e.push === 'sent').length, 1, '只推一次已送');
  await h.storage.close();
});

test('B1-4-5 接上核心：額度被調低、拿不到即時訂閱，盤中 60 秒後標成「改用快照」；接回即時拿掉；收盤後不計時', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: simAt('09:00:00') });
  const id = 'SIM:A003';
  const reference = h.core.snapshots.get(id)!.referencePrice;
  const level = addTicks(tickRule(h.core.instrument(id)!.tickRule), reference, 50);
  const modes: string[][] = [];
  h.core.alerts.onMode((list) => modes.push(list));
  assert.ok((await h.core.alerts.apply({ opId: 'o1', deviceId: 'dev1', command: { op: 'create', alertId: 'a', instrument: id, condition: 'price.gte', value: level, daily: false } })).ok);
  assert.ok(await h.waitFor(() => h.core.mode(id) === 'realtime'));
  h.core.subscriptions.setLimit(0);
  await h.advance(simAt('09:00:30'), 1_000_000);
  assert.deepEqual(h.core.alerts.snapshotMode(), [], '還不到 60 秒');
  await h.advance(simAt('09:01:30'), 1_000_000);
  assert.deepEqual(h.core.alerts.snapshotMode(), [id]);
  assert.deepEqual(modes.at(-1), [id]);
  h.core.subscriptions.setLimit(200);
  assert.ok(await h.waitFor(() => h.core.alerts.snapshotMode().length === 0), '接回即時拿掉標記');
  // 收盤後（13:30 以後）：拿不到即時也不計時。
  await h.advance(simAt('13:31:00'), 60_000_000);
  h.core.subscriptions.setLimit(0);
  await h.advance(simAt('13:35:00'), 1_000_000);
  assert.deepEqual(h.core.alerts.snapshotMode(), []);
});
