// 送給裝置的庫存（src/accounting/holdings.ts；docs/tasks/accounting.md 第 3 段 AC-3-5、3-7）：部位是虛構的，行情那邊用假的。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TW_TICKS } from '@istock/accounting';
import type { AccountHoldings } from '@istock/accounting';
import { localToMicros, marketDays, tickRule } from '@istock/model';
import type { Bar, CorporateAction, HoldingsState, InstrumentId, Snapshot } from '@istock/model';
import '../src/markets.ts';
import type { HoldingsView } from '../src/accounting/collector.ts';
import { createHoldingsService } from '../src/accounting/holdings.ts';
import type { HoldingsService } from '../src/accounting/holdings.ts';
import { currentPlatform } from '../src/platform/index.ts';
import { createSinopacServer } from '../src/sources/sinopac.ts';
import { collectKit } from './support/collect-kit.ts';

const days = marketDays('TWSE');
/** 2026-12-14（一）～12-18（五）都開盤。 */
const at = (day: string, h: number, m = 0) => localToMicros('TWSE', day, h, m);
const item = { symbol: '00001', kind: 'cash', direction: 'long', venue: 'TWSE' } as const;
const holding = { ...item, quantity: 1000, name: '虛構一', currency: 'TWD', multiplier: 1, avgPrice: 50_000_000, lastPrice: 51_000_000, unrealized: 900 };
const account = (over: Partial<AccountHoldings> = {}): AccountHoldings => ({ account: 'sinopac-S1', at: at('2026-12-15', 20), holdings: [holding], emptyAt: undefined, unreadableAt: undefined, days: [{ day: '2026-12-15', items: [{ ...item, quantity: 1000 }] }], ...over });

interface World { accounts: AccountHoldings[]; view: boolean; day: string | undefined; checks: Record<string, 'compared' | 'unsure'>; actions: string[]; through: string | undefined; missed: string[]; reference: number; lastClose: number; broken: boolean; problem?: boolean; now: number; snapshotDay: string | undefined; wait: Promise<void> | undefined }
function kit(t: { after(fn: () => void): void }, over: Partial<World> = {}) {
  const w: World = { accounts: [account()], view: true, day: '2026-12-16', checks: { '2026-12-16': 'compared' }, actions: [], through: undefined, missed: [], reference: 5100, lastClose: 5100, broken: false, now: 0, snapshotDay: undefined, wait: undefined, ...over };
  let change = () => {};
  const logs: string[] = [];
  const log = { info() {}, warn: (event: string, fields?: unknown) => { logs.push(JSON.stringify([event, fields])); }, error() {} } as never;
  const refresh: HoldingsView['refresh'] = { state: 'idle', last: null, blocked: null };
  const sent: (HoldingsState | null)[] = [];
  let revision = 0;
  const service = createHoldingsService({
    source: { view: () => (w.view ? { accounts: w.accounts, notCovered: ['futures'], collecting: true, ...(w.problem ? { problem: 'database' as const } : {}), refresh } : undefined), onChange: (fn) => { change = fn; }, refresh() {}, cancel() {} },
    core: {
      get tradingDay() { return w.day; }, get actionChecksRevision() { return revision; }, actionCheck: (_id: InstrumentId, day: string) => w.checks[day], instrument: () => undefined,
      snapshots: { get: () => ({ tradingDay: w.snapshotDay ?? w.day, referencePrice: w.reference }) as Snapshot },
    },
    storage: {
      loadCorporateActions: async () => { if (w.broken) throw new Error('00001 讀不到'); return w.actions.map((tradingDay) => ({ tradingDay }) as CorporateAction); },
      readBars: async () => ({ bars: [{ volume: 5, close: w.lastClose }, { volume: 0, close: 1 }] as Bar[], truncated: false, cancelled: false }),
    },
    events: async () => { const { through, missed } = w; await w.wait; return { through, missed: (_id, day) => missed.includes(day) }; }, days, log, pollMs: 3_600_000, nowMs: () => w.now,
  });
  t.after(() => service.close());
  service.onChange((s) => { sent.push(s); });
  /** 只說有變，行情那邊的公司行動沒有新的比過。 */
  const poke = async () => { change(); for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const settle = async () => { revision++; await poke(); };
  /** 改一下世界，看第一列。 */
  const row = async (more: Partial<World> = {}) => { Object.assign(w, more); await settle(); const p = service.state()!.positions[0]!; return [p.blocked, p.dayBlocked, p.prevQuantity]; };
  return { w, service, sent, settle, poke, change: () => change(), row, logs };
}

test('平常的白天：事件表還沒抓今天的，核心換日比過就算看過；送出去的是一列一列的基準', async (t) => {
  const s = kit(t);
  await s.settle();
  assert.deepEqual(s.service.state(), {
    accounts: [{ accountRef: 'sinopac-S1', at: at('2026-12-15', 20), emptyAt: null, unreadableAt: null }],
    positions: [{ accountRef: 'sinopac-S1', instrument: 'TWSE:00001', symbol: '00001', name: '虛構一', kind: 'cash', side: 'long', currency: 'TWD', multiplier: 1, priceDecimals: 6, quantity: 1000, avgPrice: 50_000_000, lastPrice: 51_000_000, unrealizedPnl: 900, day: '2026-12-16', prevQuantity: 1000, prevDay: '2026-12-15', dayBlocked: false, blocked: null }],
    notCovered: ['futures'], collecting: true, refresh: { state: 'idle', last: null, blocked: null },
  });
  assert.equal(s.sent.length, 1);
  await s.settle();
  assert.equal(s.sent.length, 1, '一樣的不重送');
});

test('查詢之後有公司行動的不顯示損益：今天的、昨天的（伺服器停了幾天）都是；那天開盤以後重查過才顯示，但那一天的「今天」還是算不出來', async (t) => {
  const s = kit(t, { actions: ['2026-12-16'] });
  assert.deepEqual(await s.row(), ['corporateAction', true, 1000]);
  assert.deepEqual(await s.row({ day: '2026-12-17', checks: { '2026-12-17': 'compared' }, through: '2026-12-16' }), ['corporateAction', false, null], '除息日是昨天');
  // 當天開盤以前查的：券商給的現價可能還是前一天的，不算重查過
  assert.deepEqual(await s.row({ day: '2026-12-16', accounts: [account({ at: at('2026-12-16', 8, 59) })] }), ['corporateAction', true, 1000]);
  assert.deepEqual(await s.row({ accounts: [account({ at: at('2026-12-16', 9, 1) })] }), [null, true, 1000]);
  assert.deepEqual(await s.row({ actions: ['2026-12-15'] }), [null, false, 1000], '查詢以前的不管');
});

test('查詢之後有一天沒看過公司行動的，寫還沒確認，不顯示損益；事件表補到了才顯示', async (t) => {
  const s = kit(t, { checks: {} });
  assert.deepEqual(await s.row(), ['actionsUnknown', true, 1000]);
  assert.deepEqual(await s.row({ through: '2026-12-15' }), ['actionsUnknown', true, 1000], '事件表只到昨天');
  assert.deepEqual(await s.row({ through: '2026-12-16' }), [null, false, 1000]);
  assert.deepEqual(await s.row({ through: '2026-12-15', day: '2026-12-18', checks: { '2026-12-18': 'compared' } }), ['actionsUnknown', false, null], '中間兩天沒開');
  assert.deepEqual(await s.row({ day: undefined }), ['actionsUnknown', true, null], '還沒換日過');
});

test('前一天沒成交、核心沒比的：參考價和最後一次成交的收盤一樣就算看過，不一樣的等事件表', async (t) => {
  const s = kit(t, { checks: { '2026-12-16': 'unsure' } });
  assert.deepEqual(await s.row(), [null, false, 1000]);
  assert.deepEqual(await s.row({ reference: 5090 }), ['actionsUnknown', true, 1000]);
  assert.deepEqual(await s.row({ through: '2026-12-16' }), [null, false, 1000]);
  assert.deepEqual(await s.row({ through: '2026-12-15', snapshotDay: '2026-12-15', reference: 5100 }), ['actionsUnknown', true, 1000], '手上的參考價是前一天的');
  // 今天的看過了，中間有一天沒看過：不能一起算
  assert.deepEqual(await s.row({ through: '2026-12-14', snapshotDay: undefined, accounts: [account({ at: at('2026-12-14', 20) })] }), ['actionsUnknown', false, 1000]);
});

test('「今天」的前一天股數：從行情的交易日往前推，晚上收集完、週末、隔天開盤前都對；那天沒存到是沒有，存到了但沒有這一檔是 0', async (t) => {
  const both = [{ day: '2026-12-16', items: [{ ...item, quantity: 700 }] }, { day: '2026-12-15', items: [{ ...item, quantity: 1000 }] }];
  const s = kit(t, { accounts: [account({ at: at('2026-12-16', 20), days: both })] });
  assert.equal((await s.row())[2], 1000, '晚上收集完，行情還是今天');
  assert.equal((await s.row({ day: '2026-12-17', checks: { '2026-12-17': 'compared' } }))[2], 700, '隔天開盤前');
  assert.equal((await s.row({ day: '2026-12-18' }))[2], null, '前一天沒存到，不拿更早的');
  assert.equal((await s.row({ day: '2026-12-21', accounts: [account({ at: at('2026-12-18', 20), days: [{ day: '2026-12-18', items: [{ ...item, kind: 'margin', quantity: 5 }] }] })] }))[2], 0, '星期一前一天是星期五；融資的不是同一種');
});

test('AC-3-12 今天賣光的另外送（closed），不進庫存那幾列；今天開盤以前查的、還沒確認是空的、找不到市場的、更早一天的都不算；換日就沒有了', async (t) => {
  const other = { ...item, symbol: '00002' };
  const days = [
    { day: '2026-12-15', items: [{ ...item, quantity: 1000 }, { ...other, quantity: 3000 }, { ...item, kind: 'sbl_short' as const, direction: 'short' as const, quantity: 500 }, { ...item, symbol: '00009', venue: undefined, quantity: 7 }] },
    { day: '2026-12-14', items: [{ ...item, symbol: '00003', quantity: 9 }] },
  ];
  const s = kit(t, { accounts: [account({ days })] });
  const closed = async (more: Partial<World> = {}) => { Object.assign(s.w, more); await s.settle(); return s.service.state()!.closed; };
  assert.equal(await closed(), undefined, '昨晚查的，還沒有今天的交易');
  assert.equal('closed' in s.service.state()!, false, '沒有就不送這一欄');
  assert.equal(await closed({ accounts: [account({ days, at: at('2026-12-16', 8, 59) })] }), undefined);
  const before = s.service.state()!.positions;
  const base = { accountRef: 'sinopac-S1', day: '2026-12-16', prevDay: '2026-12-15' };
  const gone = [{ ...base, instrument: 'TWSE:00002', kind: 'cash', side: 'long', prevQuantity: 3000 }, { ...base, instrument: 'TWSE:00001', kind: 'sblShort', side: 'short', prevQuantity: 500 }];
  assert.deepEqual(await closed({ accounts: [account({ days, at: at('2026-12-16', 9) })] }), gone);
  assert.deepEqual(s.service.state()!.positions, before, '庫存那幾列一列都不變');
  // 現股賣掉、換成融資：現股那一列算賣光
  const swapped = await closed({ accounts: [account({ days: [{ day: '2026-12-15', items: [{ ...item, quantity: 1000 }] }], holdings: [{ ...holding, kind: 'margin' }], at: at('2026-12-16', 9) })] });
  assert.deepEqual(swapped, [{ ...base, instrument: 'TWSE:00001', kind: 'cash', side: 'long', prevQuantity: 1000 }]);
  // 帳務刪掉了：和庫存一起清掉，不等重算
  s.w.accounts = [];
  s.change();
  assert.equal('closed' in s.service.state()!, false);
  // 全部賣光、確認過了：庫存是空的，今天賣光的照送
  assert.deepEqual((await closed({ checks: { '2026-12-16': 'compared' }, accounts: [account({ days, holdings: [], at: at('2026-12-16', 20) })] }))!.length, 3);
  assert.deepEqual(s.service.state()!.positions, []);
  // 換日：前一天是 12-16，那天收盤已經沒有了
  assert.equal(await closed({ day: '2026-12-17', checks: { '2026-12-17': 'compared' }, accounts: [account({ days: [{ day: '2026-12-16', items: [{ ...item, quantity: 1000 }] }, ...days], at: at('2026-12-17', 10) })] }), undefined);
  assert.equal(await closed({ day: undefined }), undefined);
});

test('找不到市場的、券商沒給現價的照列，寫原因', async (t) => {
  const s = kit(t, { accounts: [account({ holdings: [{ ...holding, venue: undefined, name: undefined }, { ...holding, lastPrice: undefined }, { ...holding, unrealized: undefined, kind: 'sbl_short', direction: 'short' }] })] });
  await s.settle();
  assert.deepEqual(s.service.state()!.positions.map((p) => [p.instrument, p.name, p.kind, p.side, p.blocked]), [[null, '00001', 'cash', 'long', 'venue'], ['TWSE:00001', '虛構一', 'cash', 'long', 'price'], ['TWSE:00001', '虛構一', 'sblShort', 'short', 'price']]);
});

test('AC-3-7 資料刪掉、匯入、代稱還沒確認：馬上送一份空的；沒有帳務了送 null', async (t) => {
  const s = kit(t);
  await s.settle();
  s.w.accounts = [];
  s.change();
  assert.equal(s.sent.length, 2, '馬上送，不等重算');
  await s.settle();
  assert.deepEqual([s.sent.length, s.sent[1]!.accounts, s.sent[1]!.positions], [2, [], []]);
  s.w.view = false;
  await s.settle();
  assert.deepEqual([s.sent.length, s.sent[2], s.service.state()], [3, null, null]);
});

test('AC-3-4 算不出來時不送一半的（看起來會像沒有庫存），log 只有種類，沒有代號', async (t) => {
  const s = kit(t);
  await s.settle();
  s.w.broken = true;
  await s.settle();
  assert.deepEqual([s.service.state()!.accounts, s.service.state()!.positions], [[], []]);
  assert.deepEqual(s.logs, ['["accounting.holdings-failed",{"name":"Error"}]']);
  s.w.broken = false;
  await s.settle();
  assert.equal(s.service.state()!.positions.length, 1);
});

test('換日、事件表抓到了就重算；沒看到變也每分鐘重算一次；算到一半又變的，算完再算一次', async (t) => {
  const s = kit(t, { checks: { '2026-12-17': 'compared' } });
  const blocked = () => s.service.state()!.positions[0]?.blocked;
  await s.poke();
  assert.equal(blocked(), 'actionsUnknown');
  s.w.through = '2026-12-16';
  await s.poke();
  assert.equal(blocked(), null, '事件表抓到了');
  s.w.day = '2026-12-17';
  await s.poke();
  assert.equal(s.service.state()!.positions[0]!.day, '2026-12-17', '換日');
  s.w.actions = ['2026-12-17'];
  s.w.now += 59_000;
  await s.poke();
  assert.equal(blocked(), null, '沒有變就不一直查資料庫');
  s.w.now += 1_000;
  await s.poke();
  assert.equal(blocked(), 'corporateAction', '事件從別的來源補進來');
  let go = () => {};
  s.w.wait = new Promise((r) => { go = r; });
  s.w.now += 60_000;
  await s.poke();
  s.w.accounts = [account({ holdings: [{ ...holding, quantity: 7 }] })];
  await s.poke();
  s.w.wait = undefined;
  go();
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(s.service.state()!.positions[0]?.quantity, 7);
});

test('太久以前查的（往前看 400 個交易日都還沒到）：當成不知道有沒有公司行動', async (t) => {
  const s = kit(t, { through: '2026-12-16', accounts: [account({ at: at('2024-12-16', 20) })] });
  assert.equal((await s.row())[0], 'actionsUnknown');
});

test('事件表上有、但沒存成事件的那一天（價格看不懂）：不當成沒有公司行動', async (t) => {
  const { row } = kit(t, { checks: {}, through: '2026-12-16' });
  assert.deepEqual(await row(), [null, false, 1000]);
  assert.deepEqual(await row({ missed: ['2026-12-16'] }), ['actionsUnknown', true, 1000]);
  assert.deepEqual(await row({ checks: { '2026-12-16': 'compared' } }), ['actionsUnknown', true, 1000], '核心比過也一樣');
});

test('剛查到新的時，前一輪正好在看有沒有變：接著算新的，不先送空的', async (t) => {
  const { w, sent, poke, settle, change } = kit(t);
  await settle();
  let open = () => {};
  w.wait = new Promise((r) => { open = r; });
  change();
  w.accounts = [account({ holdings: [{ ...holding, quantity: 2000 }] })];
  change();
  w.wait = undefined;
  open();
  await poke();
  assert.deepEqual(sent.map((s) => s!.positions.map((p) => p.quantity)), [[1000], [2000]]);
});

test('接上永豐的來源：有沒有公司行動真的看交易所的事件表看到哪一天', async (t) => {
  const s = await collectKit(t);
  s.clock.now = Date.parse('2026-12-28T10:00:00+08:00');
  s.holdings().refresh();
  await s.idle();
  const settings: Record<string, string> = {};
  let service: HoldingsService | undefined;
  const server = createSinopacServer({ dataDir: s.dataDir, platform: currentPlatform(), production: true, accounting: { session: s.options.session!, nowMs: () => s.clock.now, supported: true } });
  const stops: (() => Promise<void> | void)[] = [];
  const commands = server.commands({
    core: { tradingDay: '2026-12-30', actionChecksRevision: 0, actionCheck: () => undefined, instrument: () => undefined, instrumentList: () => [], snapshots: { get: () => undefined }, status: () => ({}) } as never,
    storage: { getSetting: async (key: string) => settings[key], loadCorporateActions: async () => [], readBars: async () => ({ bars: [] }) } as never,
    vault: () => s.vault, log: s.options.log, connections: () => 0, dataDir: s.dataDir, dailyHistory() {}, holdings: (got) => { service = got; }, analysis() {}, onStop: (fn) => { stops.push(fn); }, onStopped() {},
  });
  t.after(async () => { for (const stop of stops) await stop(); await server.source?.close(); });
  const blocked = async (through: string, hour: number) => {
    settings['exchange.status'] = JSON.stringify({ eventsThrough: through, eventsAt: at(through, hour) });
    let got: unknown;
    for (let i = 0; i < 100; i++) {
      await commands['accounting-status']!({});
      await new Promise((r) => setTimeout(r, 50));
      const now = service!.state()?.positions.filter((p) => p.instrument !== null).map((p) => p.blocked);
      if (now?.length && JSON.stringify(now) === JSON.stringify(got)) { if (i > 50) break; } else got = now;
    }
    return new Set(got as string[]);
  };
  assert.deepEqual(await blocked('2026-12-29', 19), new Set(['actionsUnknown']));
  assert.deepEqual(await blocked('2026-12-30', 17), new Set(['actionsUnknown']), '當天 18:00 以前抓的');
  assert.deepEqual(await blocked('2026-12-30', 19), new Set([null]));
});

test('帳務資料庫打不開：一起送給裝置', async (t) => {
  const { sent, poke } = kit(t, { accounts: [], problem: true });
  await poke();
  assert.equal(sent.at(-1)!.problem, 'database');
});

test('帳務套件自己帶的升降單位，和台股模組的一樣：交易所改了要兩邊一起改', () => {
  for (const [name, key] of [['tw-stock', 'symbol_stock'], ['tw-etf', 'symbol_etf']] as const) {
    assert.deepEqual(TW_TICKS[key]!.map(([from, tick]) => ({ from: Number(from) * 100, tick })), tickRule(name).bands.map(({ from, tick }) => ({ from, tick })), name);
  }
});
