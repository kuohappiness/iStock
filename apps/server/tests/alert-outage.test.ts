// 到價提醒 4c（docs/tasks/first-release-batch1.md 第 4 段）：行情中斷的通知與接回後的補查（B1-4-8）。
// 用真的儲存、假的行情（今天的交易日、盤的階段、來源連著沒有、快照由測試直接設）、假的推播（照裝置記下收到什麼）與手動的計時器。
// 接上核心與伺服器的在檔尾（模擬行情的斷線）。代號與價格都是編的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { localTextToMicros } from '@istock/model';
import type { AlertCommand, AlertEvent, Instrument, Micros, Trade } from '@istock/model';
import { createAlertService, OUTAGE_NOTICES_PER_DAY, SLEEP_GAP_MICROS } from '../src/core/alerts.ts';
import type { AlertNotifier, AlertPayload, AlertService } from '../src/core/alerts.ts';
import { createLogger } from '../src/core/log.ts';
import type { Logger } from '../src/core/log.ts';
import type { Storage } from '../src/storage/storage.ts';
import { at as simAt, manualTimers, openTestStorage, startHarness, tempDir } from './harness.ts';
import { request, startServer, waitUntil } from './server-harness.ts';

const ID = 'TWSE:00009';
const DAY1 = '2026-12-01';
const DAY2 = '2026-12-02';
const at = (hms: string, day = DAY1) => localTextToMicros(`${day}T${hms}`, 'TWSE');

const INSTRUMENT: Instrument = {
  type: 'instrument', v: 0, source: 'test', ts: 0, instrument: ID, symbol: '00009', venue: 'TWSE', name: '模擬甲', kind: 'stock',
  currency: 'TWD', priceDecimals: 2, lotSize: 1000, tickRule: 'tw-stock',
};

type Phase = 'pre' | 'open' | 'post' | undefined;

/** 假的行情：今天的價格（成交時跟著更新高低）、盤的階段、來源連著沒有。 */
function fakeMarket() {
  const state: { day: string; ref: number; last?: number; high?: number; low?: number; phase: Phase; connected: boolean } = { day: DAY1, ref: 5000, phase: 'open', connected: true };
  return {
    state,
    newDay(day: string, ref: number) { state.day = day; state.ref = ref; delete state.last; delete state.high; delete state.low; },
    market: {
      tradingDay: () => state.day,
      instrument: (id: string) => (id === ID ? INSTRUMENT : undefined),
      instrumentDay: (id: string) => (id === ID
        ? { type: 'instrumentDay' as const, v: 0 as const, source: 'test', ts: 0, instrument: ID, tradingDay: state.day, referencePrice: state.ref, limitUp: Math.round(state.ref * 1.1), limitDown: Math.round(state.ref * 0.9) }
        : undefined),
      snapshot: (id: string) => (id === ID
        ? {
          type: 'snapshot' as const, v: 0 as const, source: 'test', ts: 0, instrument: ID, tradingDay: state.day, referencePrice: state.ref, volume: state.last === undefined ? 0 : 1,
          ...(state.last === undefined ? {} : { last: state.last, high: state.high!, low: state.low! }),
        }
        : undefined),
      mode: () => 'realtime' as const,
      watching: () => state.connected && state.phase === 'open',
      phase: () => state.phase,
      connected: () => state.connected,
    },
  };
}

interface Push { device: string; payload: AlertPayload }

interface Setup {
  storage: Storage;
  alerts: AlertService;
  market: ReturnType<typeof fakeMarket>;
  clock: { now: number };
  timers: ReturnType<typeof manualTimers>;
  /** 每台收到的（照順序）；titles 只看狀態通知。 */
  pushes: Push[];
  /** 推播服務連不上的裝置（送不到）。 */
  down: Set<string>;
  cancels: string[];
  events: AlertEvent[];
  backfills: string[][];
  trade(price: number, hms: string): void;
  /** 時鐘走到那一刻、跑一次 tick、等背景做完。 */
  tickAt(hms: string, day?: string): Promise<void>;
  command(command: AlertCommand): Promise<void>;
  titles(device: string): string[];
}

let opCounter = 0;

interface SetupOptions {
  dir: string;
  start: Micros;
  market?: ReturnType<typeof fakeMarket>;
  devices?: string[];
  /** 補查：沒給就用假行情現在的高低、回傳那一檔。 */
  backfill?: (ids: string[]) => Promise<ReadonlyMap<string, Micros> | undefined>;
  /** 兩次 tick 隔多久當成睡著（預設不看：測試常常一步跳到下一個時間）。 */
  sleepGapMicros?: number;
  log?: Logger;
}

async function setup(options: SetupOptions): Promise<Setup> {
  const market = options.market ?? fakeMarket();
  const clock = { now: options.start };
  const timers = manualTimers(() => clock.now);
  const storage = await openTestStorage({ dir: options.dir, systemNow: () => clock.now });
  const devices = options.devices ?? ['d1', 'd2'];
  const pushes: Push[] = [];
  const down = new Set<string>();
  const cancels: string[] = [];
  const events: AlertEvent[] = [];
  const backfills: string[][] = [];
  const alerts = createAlertService({
    storage, market: market.market, systemNow: () => clock.now, timers, sleepGapMicros: options.sleepGapMicros ?? 24 * 3600_000_000, log: options.log,
    backfill: options.backfill ?? (async (ids) => { backfills.push(ids); return new Map(ids.map((id) => [id, clock.now])); }),
  });
  const notifier: AlertNotifier = async (payload, _until, onDevice, target) => {
    let ids = devices;
    if (target?.only) ids = ids.filter((id) => target.only!.includes(id));
    if (target?.except) ids = ids.filter((id) => !target.except!.includes(id));
    const results = ids.map((deviceId) => ({ deviceId, sent: !down.has(deviceId) }));
    for (const r of results) {
      if (r.sent) pushes.push({ device: r.deviceId, payload });
      onDevice?.(r);
    }
    return { sent: results.some((r) => r.sent), devices: results };
  };
  alerts.onEvent((e) => events.push(e));
  await alerts.load();
  alerts.onDay(market.state.day);
  await alerts.start(notifier, (key) => cancels.push(key));
  const s: Setup = {
    storage, alerts, market, clock, timers, pushes, down, cancels, events, backfills,
    trade(price, hms) {
      const ts = at(hms, market.state.day);
      clock.now = ts + 1_000;
      market.state.last = price;
      market.state.high = Math.max(market.state.high ?? price, price);
      market.state.low = Math.min(market.state.low ?? price, price);
      alerts.onTrade({ type: 'trade', v: 0, source: 'test', ts, recvTs: ts + 500, instrument: ID, price, size: 1, side: 'unknown' } satisfies Trade);
    },
    async tickAt(hms, day = market.state.day) {
      clock.now = at(hms, day);
      timers.fire();
      alerts.tick();
      await alerts.idle();
    },
    async command(command) {
      const result = await alerts.apply({ opId: `op${++opCounter}`, deviceId: 'd1', command });
      assert.ok(result.ok, JSON.stringify(result));
    },
    titles: (device) => pushes.filter((p) => p.device === device && p.payload.kind === 'notice').map((p) => p.payload.title),
  };
  return s;
}

const create = (alertId: string, value: number, extra: { condition?: 'price.gte' | 'price.lte'; daily?: boolean } = {}): AlertCommand =>
  ({ op: 'create', alertId, instrument: ID, condition: extra.condition ?? 'price.gte', value, daily: extra.daily ?? false });

/** 每秒 tick 一次，從 from 走到 to（含）。 */
async function walk(s: Setup, from: string, to: string) {
  for (let t = at(from, s.market.state.day); t <= at(to, s.market.state.day); t += 1_000_000) {
    s.clock.now = t;
    s.timers.fire();
    s.alerts.tick();
  }
  await s.alerts.idle();
}

const triggers = (s: Setup) => [...new Map(s.events.filter((e) => e.kind === 'trigger').map((e) => [e.id, e])).values()];

test('B1-4-8 斷線 30 秒以上推「中斷」、接回推「恢復」（同一個 tag）；中斷期間碰到又回去的，接回後補查觸發、標晚到與中斷的時段', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00') });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await walk(s, '09:00:01', '09:09:59');
  s.market.state.connected = false;
  await walk(s, '09:10:00', '09:10:29');
  assert.equal(s.pushes.length, 0, '還不到 30 秒');
  await s.tickAt('09:10:30');
  assert.deepEqual(s.titles('d1'), ['行情中斷，到價提醒暫停']);
  assert.deepEqual(s.titles('d2'), ['行情中斷，到價提醒暫停']);
  const tag = s.pushes[0]!.payload.tag;
  assert.equal(tag, `alert-outage:${DAY1}:1`);
  assert.match(s.pushes[0]!.payload.body, /09:10 起/);
  await walk(s, '09:10:31', '09:11:59');
  assert.equal(s.pushes.length, 2, '同一段只推一次');
  // 中斷期間碰到 51.50 又回到 50.50（接回之後的即時成交看不到）。
  s.market.state.high = 5150;
  s.market.state.last = 5050;
  s.market.state.connected = true;
  await s.tickAt('09:12:00');
  assert.deepEqual(s.titles('d1'), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.deepEqual(s.titles('d2'), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.ok(s.pushes.filter((p) => p.payload.kind === 'notice').every((p) => p.payload.tag === tag), '中斷與恢復共用一個 tag');
  assert.match(s.pushes[2]!.payload.body, /中斷 2 分鐘（09:10～09:12）/);
  assert.deepEqual(s.backfills, [[ID]], '只查有還沒到的提醒的那幾檔');
  const [hit] = triggers(s);
  assert.ok(hit, '中斷期間碰到的觸發了');
  assert.equal(hit.via, 'backfill');
  assert.equal(hit.late, 'late');
  assert.equal(hit.gapFrom, at('09:10:00'));
  assert.equal(hit.gapTo, at('09:12:00'));
  assert.equal(hit.tradeTs, undefined, '看不出幾點碰到的不編時間');
  const alertPush = s.pushes.find((p) => p.payload.kind === 'alert')!;
  assert.match(alertPush.payload.body, /行情中斷（09:10～09:12）時碰到，晚到/);
  assert.deepEqual(s.alerts.outages().map((o) => [o.index, o.pushed, o.backfill, o.from, o.to]), [[1, 'notice', 'done', at('09:10:00'), at('09:12:00')]]);
  await s.storage.close();
});

test('B1-4-8 斷線 20 秒就接回：不推，照樣補查；補查回來之前的第一筆成交越過價位的觸發標晚到，之後的不標；補查查到之後的第一筆不標', async (t) => {
  let answer: (() => void) | undefined;
  const queried: string[][] = [];
  const s = await setup({
    dir: tempDir(t), start: at('09:00:00'),
    // 補查等測試放行才回來（第一筆成交比它早到）。
    backfill: (ids) => { queried.push(ids); return new Promise((resolve) => { answer = () => resolve(new Map(ids.map((id) => [id, s.clock.now]))); }); },
  });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await s.command(create('b', 5200));
  await s.command(create('c', 5300));
  await s.tickAt('09:09:59');
  s.market.state.connected = false;
  await walk(s, '09:10:00', '09:10:19');
  s.market.state.connected = true;
  s.clock.now = at('09:10:20');
  s.alerts.tick();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.pushes.length, 0);
  assert.equal(queried.length, 1, '短的中斷也補查');
  s.trade(5150, '09:10:21');
  s.trade(5200, '09:10:22');
  answer!();
  await s.alerts.idle();
  const [a, b] = triggers(s);
  assert.equal(a!.alertId, 'a');
  assert.equal(a!.late, 'late');
  assert.equal(a!.via, 'trade');
  assert.equal(a!.gapFrom, at('09:10:00'));
  assert.match(s.pushes.find((p) => p.payload.tag.startsWith('alert:a:'))!.payload.body, /行情中斷（09:10～09:10）之後的第一筆，晚到/);
  assert.equal(b!.alertId, 'b');
  assert.equal(b!.late, 'no', '第二筆照常');
  assert.equal(s.alerts.outages()[0]!.pushed, 'none');
  // 再斷一次，補查查到了（中斷期間沒碰到）：之後的第一筆照常。
  s.market.state.connected = false;
  await walk(s, '09:20:00', '09:20:10');
  s.market.state.connected = true;
  s.clock.now = at('09:20:11');
  s.alerts.tick();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  answer!();
  await s.alerts.idle();
  s.trade(5300, '09:20:12');
  await s.alerts.idle();
  const c = triggers(s).find((e) => e.alertId === 'c')!;
  assert.equal(c.late, 'no');
  await s.storage.close();
});

test('B1-4-8 設定之前就碰過價位、中斷期間沒有更高的：不觸發、標「判斷不了」（一天一次）；接回時最新價在線上的照樣觸發', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00') });
  s.trade(5000, '09:00:00');
  s.trade(5200, '09:01:00');
  s.trade(5000, '09:02:00');
  await s.command(create('a', 5100)); // 設定時最高已經 52.00
  const outage = async (from: string, to: string) => {
    await s.tickAt(from);
    s.market.state.connected = false;
    await walk(s, from, to);
    s.market.state.connected = true;
    await walk(s, to, to);
  };
  await outage('09:10:00', '09:11:00');
  const unsure = s.events.filter((e) => e.kind === 'unsure');
  assert.equal(unsure.length > 0, true);
  assert.equal(unsure[0]!.late, 'unknown');
  assert.equal(unsure[0]!.via, 'backfill');
  assert.match(s.pushes.find((p) => p.payload.kind === 'alert')!.payload.body, /判斷不了行情中斷（09:10～09:11）時有沒有碰到/);
  assert.deepEqual(triggers(s), []);
  await outage('09:20:00', '09:21:00');
  assert.equal(new Set(s.events.filter((e) => e.kind === 'unsure').map((e) => e.id)).size, 1, '一天只標一次');
  // 接回時最新價在線上：照樣觸發、標晚到。
  await s.tickAt('09:30:00');
  s.market.state.connected = false;
  await walk(s, '09:30:00', '09:31:00');
  s.market.state.last = 5100;
  s.market.state.connected = true;
  await s.tickAt('09:31:01');
  const [hit] = triggers(s);
  assert.ok(hit);
  assert.equal(hit.late, 'late');
  assert.equal(hit.gapFrom, at('09:30:00'));
  await s.storage.close();
});

test('B1-4-8 推播服務在中斷期間也連不上：接回後那台只收到一則「行情曾中斷」（取消「中斷」的重送），另一台照常收到「恢復」', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00') });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await s.tickAt('09:09:59');
  s.market.state.connected = false;
  s.down.add('d2');
  await walk(s, '09:10:00', '09:11:00');
  s.down.delete('d2');
  s.market.state.connected = true;
  await s.tickAt('09:12:00');
  assert.deepEqual(s.titles('d1'), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.deepEqual(s.titles('d2'), ['行情曾中斷 2 分鐘']);
  assert.deepEqual(s.cancels, [`alert-outage:${DAY1}:1`], '那台「中斷」的重送取消');
  assert.equal(s.pushes.find((p) => p.device === 'd2')!.payload.tag, `alert-outage:${DAY1}:1`, '同一段共用 tag');
  await s.storage.close();
});

test('B1-4-8 伺服器盤中強制結束再開：停著那段碰到價位的觸發、標晚到（用存起來的基準）；來源還沒連上就先等', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  const first = await setup({ dir, start: at('09:00:00'), market });
  first.trade(5000, '09:00:00');
  await first.command(create('a', 5100));
  await first.alerts.idle();
  await first.storage.close();
  // 停著的時候碰到 51.50、又回到 50.50；重開時來源還在登入。
  market.state.high = 5150;
  market.state.last = 5050;
  market.state.connected = false;
  const s = await setup({ dir, start: at('10:00:00'), market });
  await walk(s, '10:00:00', '10:00:20');
  assert.deepEqual(s.backfills, [], '來源還沒連上不查');
  market.state.connected = true;
  await s.tickAt('10:00:21');
  const [hit] = triggers(s);
  assert.ok(hit, '停著那段碰到的觸發了');
  assert.equal(hit.late, 'late');
  assert.equal(hit.via, 'backfill');
  assert.equal(hit.gapFrom, undefined, '停著的那段看不出從什麼時候開始');
  assert.equal(hit.gapTo, at('10:00:21'));
  assert.match(s.pushes.find((p) => p.payload.kind === 'alert')!.payload.body, /伺服器重開，到 10:00/);
  assert.deepEqual(s.pushes.filter((p) => p.payload.kind === 'notice'), [], '不到 30 秒，不推中斷');
  assert.equal(s.alerts.outages()[0]!.restart, true);
  await s.storage.close();
});

test('B1-4-8 每天重新啟用、參考價已經過線的提醒：價格先離開、伺服器再強制結束重開，開盤前段的高點不算中斷期間碰到', async (t) => {
  const dir = tempDir(t);
  const market = fakeMarket();
  market.state.phase = 'pre';
  const first = await setup({ dir, start: at('08:30:00'), market });
  await first.command(create('d', 5100, { daily: true }));
  // 隔天參考價 51.50 已經在線上：要先離開再回來才響。
  market.newDay(DAY2, 5150);
  first.alerts.onDay(DAY2);
  market.state.phase = 'open';
  first.trade(5200, '09:00:00');
  first.trade(5050, '09:01:00'); // 離開：基準記下當天的高點 52.00
  await first.alerts.idle();
  await first.storage.close();
  const s = await setup({ dir, start: at('10:00:00', DAY2), market });
  await s.tickAt('10:00:00', DAY2);
  assert.deepEqual(triggers(s), [], '開盤前段的高點不算');
  assert.equal(s.alerts.list()[0]!.side, 'pending');
  // 之後真的再碰到：照常觸發。
  s.trade(5100, '10:01:00');
  await s.alerts.idle();
  assert.equal(triggers(s).length, 1);
  await s.storage.close();
});

test('B1-4-8 補查的快照 10 秒沒回：紀錄是「沒補查到」並推一則；之後才回來的不再補查', async (t) => {
  let answer!: (value: ReadonlyMap<string, Micros> | undefined) => void;
  let clockRef: { now: number } | undefined;
  const s = await setup({
    dir: tempDir(t), start: at('09:00:00'),
    backfill: () => new Promise((resolve) => { answer = resolve; }),
  });
  clockRef = s.clock;
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await s.tickAt('09:09:59');
  s.market.state.connected = false;
  await walk(s, '09:10:00', '09:10:05');
  s.market.state.high = 5150;
  s.market.state.connected = true;
  s.clock.now = at('09:10:06');
  s.alerts.tick();
  // 補查在背景開始（計時器從這一刻算）。
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  for (let i = 1; i <= 9; i++) { s.clock.now = at('09:10:06') + i * 1_000_000; s.timers.fire(); }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.events.filter((e) => e.kind === 'noBackfill').length, 0, '還不到 10 秒');
  s.clock.now = at('09:10:16');
  s.timers.fire();
  await s.alerts.idle();
  const missed = s.events.filter((e) => e.kind === 'noBackfill');
  assert.equal(missed.length > 0, true);
  assert.equal(missed[0]!.gapFrom, at('09:10:00'));
  assert.equal(missed[0]!.gapTo, at('09:10:06'));
  const pushed = s.pushes.find((p) => p.payload.title === '中斷期間的提醒沒辦法補查');
  assert.ok(pushed, '推一則');
  assert.match(pushed.payload.body, /09:10～09:10/);
  assert.equal((await s.alerts.events()).find((e) => e.kind === 'noBackfill')!.push, 'sent');
  assert.equal(s.alerts.outages()[0]!.backfill, 'missed');
  // 晚到的那一份：不再補查。
  answer(new Map([[ID, clockRef.now]]));
  await s.alerts.idle();
  assert.deepEqual(triggers(s), []);
  await s.storage.close();
});

test('B1-4-8 查詢停掉了（補查查不到）：馬上記「沒補查到」', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00'), backfill: async () => undefined });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await s.tickAt('09:09:59');
  s.market.state.connected = false;
  await walk(s, '09:10:00', '09:10:05');
  s.market.state.connected = true;
  await s.tickAt('09:10:06');
  assert.equal(new Set(s.events.filter((e) => e.kind === 'noBackfill').map((e) => e.id)).size, 1);
  await s.storage.close();
});

test('B1-4-8 一天第 7 段中斷只記不推，前 6 段的「恢復」都有送；換日重算', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00'), devices: ['d1'] });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  for (let i = 0; i < OUTAGE_NOTICES_PER_DAY + 1; i++) {
    const base = 10 + i;
    await s.tickAt(`${base}:00:00`);
    s.market.state.connected = false;
    await walk(s, `${base}:00:01`, `${base}:00:45`);
    s.market.state.connected = true;
    await s.tickAt(`${base}:00:46`);
  }
  const titles = s.titles('d1');
  assert.equal(titles.filter((x) => x === '行情中斷，到價提醒暫停').length, 6);
  assert.equal(titles.filter((x) => x === '行情恢復，到價提醒繼續').length, 6);
  assert.deepEqual(s.alerts.outages().map((o) => o.pushed), ['notice', 'notice', 'notice', 'notice', 'notice', 'notice', 'none']);
  assert.equal(s.backfills.length, 7, '第 7 段照樣補查');
  await s.storage.close();
});

test('B1-4-8 電腦睡著又醒來：斷的時候推不出去，接回時推合成的一則「行情曾中斷」；醒來 10 秒內不算接回', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00'), sleepGapMicros: SLEEP_GAP_MICROS });
  s.trade(5000, '09:00:00');
  await s.command(create('a', 5100));
  await s.tickAt('09:10:00');
  // 睡了 30 分鐘：來源還寫著連著。
  await s.tickAt('09:40:00');
  await s.tickAt('09:40:05');
  assert.equal(s.pushes.length, 0);
  assert.equal(s.backfills.length, 0, '還在等來源回報');
  await s.tickAt('09:40:10');
  assert.deepEqual(s.titles('d1'), ['行情曾中斷 30 分鐘']);
  assert.deepEqual(s.titles('d2'), ['行情曾中斷 30 分鐘']);
  assert.match(s.pushes[0]!.payload.body, /09:10～09:40/);
  assert.equal(s.backfills.length, 1);
  const [o] = s.alerts.outages();
  assert.equal(o!.slept, true);
  assert.equal(o!.pushed, 'merged');
  // 又睡了 20 分鐘，醒來 3 秒後來源才發現斷了：醒來 10 秒後推「中斷」（從睡著那一刻算），接回才結束。
  await s.tickAt('10:00:00');
  await walk(s, '10:00:01', '10:00:03');
  s.market.state.connected = false;
  await walk(s, '10:00:04', '10:00:09');
  assert.deepEqual(s.titles('d1').slice(1), [], '醒來 10 秒內不推');
  await walk(s, '10:00:10', '10:00:40');
  assert.deepEqual(s.titles('d1').slice(1), ['行情中斷，到價提醒暫停']);
  assert.match(s.pushes.at(-1)!.payload.body, /09:40 起/);
  s.market.state.connected = true;
  await s.tickAt('10:00:41');
  assert.deepEqual(s.titles('d1').slice(1), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  await s.storage.close();
});

test('4c：沒有在盯的提醒不看中斷；盤前、盤後的斷線不推；盤中斷掉、過了收盤才接回的照樣推「恢復」', async (t) => {
  const s = await setup({ dir: tempDir(t), start: at('09:00:00') });
  s.market.state.connected = false;
  await walk(s, '09:00:00', '09:01:00');
  assert.equal(s.alerts.outages().length, 0, '沒有提醒');
  s.market.state.connected = true;
  s.trade(5000, '09:02:00');
  await s.command(create('a', 5100));
  await s.tickAt('13:29:00');
  s.market.state.connected = false;
  await walk(s, '13:29:01', '13:29:40');
  assert.deepEqual(s.titles('d1'), ['行情中斷，到價提醒暫停']);
  s.market.state.phase = 'post';
  await walk(s, '13:30:00', '13:30:10');
  s.market.state.connected = true;
  await s.tickAt('13:31:00');
  assert.deepEqual(s.titles('d1'), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  // 盤後斷線：不算一段。
  s.market.state.connected = false;
  await walk(s, '13:40:00', '13:42:00');
  s.market.state.connected = true;
  await s.tickAt('13:42:01');
  assert.equal(s.alerts.outages().length, 1);
  await s.storage.close();
});

test('B1-4-9 中斷、補查、判斷不了、沒補查到的 log 裡沒有價格', async (t) => {
  const dir = tempDir(t);
  const lines: string[] = [];
  const log = createLogger({ dir: join(dir, 'logs'), now: () => at('09:00:00'), echo: (line) => lines.push(line) });
  t.after(() => log.close());
  let fail = false;
  const market = fakeMarket();
  market.state.ref = 7345;
  const s = await setup({ dir, start: at('09:00:00'), market, log, backfill: async (ids) => (fail ? undefined : new Map(ids.map((id) => [id, at('09:00:00')]))) });
  s.trade(7345, '09:00:00');
  s.trade(7685, '09:00:30');
  s.trade(7345, '09:01:00');
  await s.command(create('a', 7595)); // 設定前碰過：判斷不了
  await s.command(create('b', 7135, { condition: 'price.lte' }));
  await s.tickAt('09:09:59');
  s.market.state.connected = false;
  await walk(s, '09:10:00', '09:10:40');
  s.market.state.low = 7105;
  s.market.state.connected = true;
  await s.tickAt('09:10:41');
  fail = true;
  s.market.state.connected = false;
  await walk(s, '09:20:00', '09:20:10');
  s.market.state.connected = true;
  await s.tickAt('09:20:11');
  assert.ok(s.events.some((e) => e.kind === 'trigger') && s.events.some((e) => e.kind === 'unsure') && s.events.some((e) => e.kind === 'noBackfill'));
  assert.ok(lines.some((line) => line.includes('alert.outage-end')) && lines.some((line) => line.includes('alert.backfill')));
  for (const line of lines) {
    const { t: _time, ...rest } = JSON.parse(line) as Record<string, unknown>;
    const text = JSON.stringify(rest);
    for (const price of ['7595', '75.95', '7135', '71.35', '7685', '76.85', '7105', '71.05', '7345', '73.45']) {
      assert.ok(!text.includes(price), `log 裡有價格 ${price}：${text}`);
    }
  }
  await s.storage.close();
});

// ---- 接上核心與伺服器（模擬行情在 09:10:00 斷線 90 秒） ----

test('B1-4-5、B1-4-8 接上核心：來源整個斷線 90 秒，只推 4c 的「中斷」與「恢復」，沒有「改用快照」；接回時只查那幾檔的快照', async (t) => {
  const h = await startHarness({ dir: tempDir(t), start: simAt('09:00:00'), sim: { disconnect: { at: '09:10:00', seconds: 90 } } });
  const id = 'SIM:A003';
  const reference = h.core.snapshots.get(id)!.referencePrice;
  const payloads: AlertPayload[] = [];
  await h.core.alerts.start(async (payload, _until, onDevice, target) => {
    if (target?.except?.includes('d1')) return { sent: false, devices: [] };
    payloads.push(payload);
    onDevice?.({ deviceId: 'd1', sent: true });
    return { sent: true, devices: [{ deviceId: 'd1', sent: true }] };
  });
  const r = await h.core.alerts.apply({ opId: 'o1', deviceId: 'dev1', command: { op: 'create', alertId: 'a', instrument: id, condition: 'price.gte', value: reference * 2, daily: false } });
  assert.ok(r.ok, JSON.stringify(r));
  await h.advance(simAt('09:09:00'));
  await h.settle();
  const before = h.adapterCalls.filter((c) => c.kind === 'snapshots').length;
  await h.advance(simAt('09:12:00'));
  await h.settle();
  await h.core.alerts.idle();
  assert.deepEqual(payloads.map((p) => p.title), ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.ok(payloads.every((p) => !p.body.includes('快照判斷')));
  assert.deepEqual(h.core.alerts.snapshotMode(), []);
  assert.equal(h.adapterCalls.filter((c) => c.kind === 'snapshots').length - before, 1, '補查查了一次');
  const [o] = h.core.alerts.outages();
  assert.equal(o!.backfill, 'done');
  assert.ok(o!.to! - o!.from >= 89_000_000 && o!.to! - o!.from <= 92_000_000, JSON.stringify(o));
});

test('B1-4-8 接上伺服器：推播服務在中斷期間也連不上，接回後那台只收到「行情曾中斷」（重送取消），另一台收到「中斷」與「恢復」', async (t) => {
  const received: Record<string, string[]> = {};
  let blocked = '';
  const s = await startServer(t, {
    start: simAt('09:05:00'),
    sim: { disconnect: { at: '09:10:00', seconds: 120 } },
    server: {
      pushTransport: async (sub, payload) => {
        if (sub.deviceId === blocked) return 'failed';
        const p = JSON.parse(Buffer.from(payload).toString('utf8')) as { title: string; kind: string };
        if (p.kind === 'notice') (received[sub.deviceId] ??= []).push(p.title);
        return 'sent';
      },
    },
  });
  const keys = { p256dh: 'B'.repeat(87), auth: 'C'.repeat(22) };
  const one = await s.pair();
  const two = await s.pair();
  for (const d of [one, two]) {
    const res = await request(s.port, { method: 'POST', path: '/api/push/subscribe', headers: { Cookie: d.cookie }, body: JSON.stringify({ endpoint: `https://web.push.apple.com/${d.deviceId}`, keys }) });
    assert.equal(res.status, 200);
  }
  const id = s.sim.market.instruments[3]!.id;
  const value = s.core.snapshots.get(id)!.referencePrice * 2;
  assert.ok((await s.core.alerts.apply({ opId: 'o1', deviceId: one.deviceId, command: { op: 'create', alertId: 'a', instrument: id, condition: 'price.gte', value, daily: false } })).ok);
  blocked = two.deviceId;
  // 09:10:00 斷線、09:10:30 推「中斷」（那台一直重送）、09:12:00 接回。接回之後那台的推播服務才好。
  await s.advance(5 * 60_000 + 90_000, 1000);
  assert.deepEqual(received[one.deviceId], ['行情中斷，到價提醒暫停']);
  await s.advance(40_000, 1000);
  blocked = '';
  await s.advance(70_000, 1000);
  await waitUntil(() => (received[two.deviceId]?.length ?? 0) > 0 && (received[one.deviceId]?.length ?? 0) > 1, '接回之後的通知');
  await s.advance(120_000, 1000);
  assert.deepEqual(received[one.deviceId], ['行情中斷，到價提醒暫停', '行情恢復，到價提醒繼續']);
  assert.deepEqual(received[two.deviceId], ['行情曾中斷 2 分鐘'], '不會先後收到「中斷」與「恢復」');
});
