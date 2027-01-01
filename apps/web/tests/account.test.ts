// 帳務的入口（src/data/account.ts；docs/tasks/accounting.md 第 3 段 AC-3-1、3-5）：部位是虛構的。
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { AnalysisState, ConnectionState, DeviceMessage, HoldingQuote, HoldingsState, InstrumentId, Position } from '@istock/sdk';
import { accountReaders, createAccountHub } from '../src/data/account.ts';
import type { AnalysisMessage } from '../src/data/analysis.ts';

const position = (over: Partial<Position> = {}): Position => ({
  accountRef: 'acct-1', instrument: 'SIM:9101', symbol: '9101', name: '虛構一', kind: 'cash', side: 'long', currency: 'TWD', multiplier: 1, priceDecimals: 6, quantity: 1000,
  avgPrice: 50_000_000, lastPrice: 51_000_000, unrealizedPnl: 900, day: '2026-03-05', prevQuantity: 1000, dayBlocked: false, blocked: null, ...over,
});
const state = (positions: Position[]): HoldingsState => ({ accounts: [{ accountRef: 'acct-1', at: 1, emptyAt: null, unreadableAt: null }], positions, notCovered: [], collecting: true, refresh: { state: 'idle', last: null, blocked: null } });

function kit() {
  let receive: (s: HoldingsState | null) => void = () => {};
  let hear: (m: AnalysisMessage) => void = () => {};
  let connection: (s: ConnectionState) => void = () => {};
  const online = { on: true };
  const watchers = new Set<{ ids: readonly InstrumentId[]; fn: () => void }>();
  const quotes = new Map<string, HoldingQuote>([['SIM:9101', { tradingDay: '2026-03-05', priceDecimals: 2, last: 5200, referencePrice: 5100 }]]);
  const sent: DeviceMessage[] = [];
  const masked = { on: true, listeners: new Set<() => void>() };
  const hub = createAccountHub({
    takeHoldings: (fn) => { receive = fn; return (m) => { sent.push(m); return true; }; },
    takeAnalysis: (fn) => { hear = fn; return (m) => { if (online.on) sent.push(m); return online.on; }; },
    onConnection: (fn) => { connection = fn; return () => {}; },
    tradedQuote: (id) => quotes.get(id),
    watch: (ids, fn) => { const w = { ids, fn }; watchers.add(w); return () => { watchers.delete(w); }; },
  }, (module) => module === 'istock.holdings', { masked: () => masked.on, onChange: (fn) => { masked.listeners.add(fn); return () => { masked.listeners.delete(fn); }; } });
  return { hub, masked, quotes, sent, watchers, online, hear: (m: AnalysisMessage) => hear(m), connect: (device: ConnectionState['device']) => connection({ device, source: null, market: null }), receive: (s: HoldingsState | null) => receive(s), tick: () => { for (const w of [...watchers]) w.fn(); } };
}

test('AC-3-1 說明書沒寫 account.read 的模組拿不到入口', () => {
  const s = kit();
  assert.equal(s.hub.accountFor('istock.watchlist'), undefined);
  assert.ok(s.hub.accountFor('istock.holdings'));
});

test('AC-3-1 拿不拿得到照說明書：寫了 account.read 的才有，真的說明書一份一份對', () => {
  const allowed = accountReaders([{ id: 'a', permissions: ['account.read'] }, { id: 'b', permissions: ['quote.read'] }, { id: 'c' }]);
  assert.deepEqual(['a', 'b', 'c', 'd'].map(allowed), [true, false, false, false]);
  const dir = new URL('../../../modules/', import.meta.url);
  const manifests = readdirSync(dir).filter((d) => existsSync(new URL(`${d}/manifest.json`, dir))).map((d) => JSON.parse(readFileSync(new URL(`${d}/manifest.json`, dir), 'utf8')) as { id: string; permissions?: string[] });
  assert.ok(manifests.length > 5);
  // 多一個拿得到帳務的模組，要在這裡加上，也要加進 AC-3-3 的掃描（e2e/holdings.e2e.ts；整頁的在 e2e/trade-analysis.e2e.ts）。
  assert.deepEqual(manifests.filter((m) => accountReaders(manifests)(m.id)).map((m) => m.id), ['istock.holdings', 'istock.trade-analysis']);
});

test('AC-3-5 價格一跳，那一列與合計一起變；沒變時給同一份', () => {
  const s = kit();
  const account = s.hub.accountFor('istock.holdings')!;
  assert.equal(account.view(), null);
  let changes = 0;
  const off = account.onChange(() => { changes++; });
  s.receive(state([position(), position({ instrument: null, symbol: 'X', blocked: 'venue' })]));
  assert.deepEqual([...s.watchers].map((w) => w.ids), [['SIM:9101']]);
  const first = account.view()!;
  assert.deepEqual([first.rows[0]!.value.unrealized, first.rows[0]!.value.today, first.rows[1]!.value.blocked, first.total!.unrealized, first.total!.excluded], [1900, 1000, 'venue', 1900, 1]);
  assert.equal(account.view(), first);
  s.quotes.set('SIM:9101', { tradingDay: '2026-03-05', priceDecimals: 2, last: 5300, referencePrice: 5100 });
  s.tick();
  assert.deepEqual([account.view()!.rows[0]!.value.unrealized, account.view()!.total!.unrealized, changes], [2900, 2900, 2]);
  off();
  s.tick();
  assert.equal(changes, 2);
});

test('AC-3-7 伺服器說沒有了：清掉、不再看那幾檔；按「更新」與取消送給伺服器；一個模組丟錯不影響別的', () => {
  const s = kit();
  const account = s.hub.accountFor('istock.holdings')!;
  s.receive(state([position()]));
  let told = 0;
  const { error } = console;
  console.error = () => {};
  try {
    account.onChange(() => { throw new Error('壞掉的模組'); });
    account.onChange(() => { told++; });
    s.receive(null);
  } finally { console.error = error; }
  assert.deepEqual([account.view(), told, s.watchers.size], [null, 1, 0]);
  account.refresh();
  account.cancelRefresh();
  assert.deepEqual(s.sent, [{ type: 'holdings.refresh' }, { type: 'holdings.cancel' }]);
});

test('AC-3-10 模組看得到現在遮不遮、變了會通知，但打不開', () => {
  const s = kit();
  const { privacy } = s.hub.accountFor('istock.holdings')!;
  let told = 0;
  const off = privacy.onChange(() => { told++; });
  assert.equal(privacy.masked(), true);
  s.masked.on = false;
  for (const fn of s.masked.listeners) fn();
  assert.deepEqual([privacy.masked(), told, Object.keys(privacy).sort()], [false, 1, ['masked', 'onChange']]);
  off();
  assert.equal(s.masked.listeners.size, 0);
});

test('眼睛圖示照這台伺服器有沒有帳務出現：只在有變沒有、沒有變有時通知', () => {
  const s = kit();
  const seen: boolean[] = [];
  s.hub.onAvailable(() => { seen.push(s.hub.available()); });
  assert.equal(s.hub.available(), false);
  s.receive(state([]));
  s.receive(state([position()]));
  s.receive(null);
  assert.deepEqual(seen, [true, false]);
});

const analysis = (revision: string | null, over: Partial<AnalysisState> = {}): AnalysisState => ({ revision, computing: false, through: '2026-03-05', since: '2026-01-02', dividendsThrough: '2026-03-04', accounts: [{ accountRef: 'acct-1', broker: '虛構證券', at: 1 }], feePlans: [], ...over });
/** 現在有沒有結果：還在等的回 'waiting'，測試不會卡住。 */
const now = <T,>(p: Promise<T>): Promise<T | 'waiting'> => Promise.race([p, new Promise<'waiting'>((r) => { setImmediate(() => r('waiting')); })]);
const no = (code: string) => ({ ok: false, code });
/** 連上了、伺服器送過 analysis。 */
function linked(revision: string | null = 'r1') {
  const s = kit();
  s.connect('open');
  s.hear({ type: 'analysis', state: analysis(revision) });
  return { ...s, a: s.hub.accountFor('istock.holdings')!.analysis };
}

test('交易分析：只有寫了 account.read 的模組拿得到，也只拿得到四個方法', () => {
  const s = kit();
  assert.equal(s.hub.accountFor('istock.watchlist'), undefined);
  assert.deepEqual(Object.keys(s.hub.accountFor('istock.holdings')!.analysis).sort(), ['command', 'onChange', 'query', 'state']);
});

test('交易分析：這次連線沒收到過 analysis 就不送（舊的伺服器不認得、不會回答），查詢與存檔馬上說', async () => {
  const s = kit();
  const { analysis: a } = s.hub.accountFor('istock.holdings')!;
  const ask = async () => [await now(a.query('report', { selection: 'all' })), await now(a.command({ op: 'mark', instrument: 'SIM:9101', mark: 'long' }))];
  assert.deepEqual(await ask(), [no('disconnected'), no('disconnected')], '還沒連上');
  s.connect('open');
  assert.deepEqual(await ask(), [no('notReady'), no('notReady')], '沒有這個功能的伺服器');
  s.hear({ type: 'analysis', state: null });
  assert.deepEqual(await ask(), [no('notReady'), no('notReady')], '沒有帳務');
  s.hear({ type: 'analysis', state: analysis(null) });
  assert.deepEqual(await now(a.query('report', { selection: 'all' })), no('notReady'), '還沒算好第一份');
  assert.deepEqual(s.sent, []);
  // 伺服器有新的、沒有人問就不算：還沒有第一份也送得出去，叫它算
  s.hear({ type: 'analysis', state: analysis(null, { outdated: true }) });
  const wake = a.query('report', { selection: 'all' });
  assert.deepEqual(s.sent.splice(0), [{ type: 'analysis.query', id: 1, revision: null, query: { kind: 'report', selection: 'all' } }]);
  s.hear({ type: 'analysis', state: analysis(null, { computing: true }) });
  s.hear({ type: 'analysis', state: analysis('r1') });
  assert.deepEqual(await now(wake), no('stale'), '算好了：馬上結束，照新的重問');
  void a.query('report', { selection: 'all' });
  assert.equal(s.sent.length, 1);
  // 伺服器退回舊版：重連之後沒有 analysis，手上的 state 還在
  s.connect('closed');
  s.connect('open');
  assert.equal(a.state()?.revision, 'r1');
  assert.deepEqual(await ask(), [no('notReady'), no('notReady')]);
  assert.equal(s.sent.length, 1);
});

test('交易分析：回答照 id 對回去，先問的後到也不會弄混；多帶的欄位蓋不掉 kind', async () => {
  const { a, ...s } = linked();
  const first = a.query('episode', { id: 7 });
  const second = a.query('priceChart', { instrument: 'SIM:9101', kind: 'report' } as { instrument: string });
  assert.deepEqual(s.sent, [
    { type: 'analysis.query', id: 1, revision: 'r1', query: { kind: 'episode', id: 7 } },
    { type: 'analysis.query', id: 2, revision: 'r1', query: { kind: 'priceChart', instrument: 'SIM:9101' } },
  ]);
  s.hear({ type: 'analysis.reply', id: 2, reply: { ok: true, value: null } });
  s.hear({ type: 'analysis.reply', id: 99, reply: { ok: true, value: null } });
  s.hear({ type: 'analysis.reply', id: 1, reply: { ok: false, code: 'busy' } });
  assert.deepEqual([await now(first), await now(second)], [no('busy'), { ok: true, value: null }]);
});

test('交易分析：換了新的一份，等著的查詢馬上結束、存檔照等；通知裡重查帶新的 revision，晚到的舊回答不會當成新的', async () => {
  const { a, ...s } = linked();
  const same = a.query('paths', { ids: [3] });
  s.connect('open');
  s.hear({ type: 'analysis', state: analysis('r1', { computing: true }) });
  assert.equal(a.state()!.computing, true);
  s.hear({ type: 'analysis.reply', id: 1, reply: { ok: true, value: { 3: [0.01] } } });
  assert.deepEqual(await now(same), { ok: true, value: { 3: [0.01] } }, '同一份、連線的狀態再來一次都不打斷');
  const old = a.query('paths', { ids: [3] });
  const saving = a.command({ op: 'mark', instrument: 'SIM:9101', mark: 'long' });
  let again: ReturnType<typeof a.query<'paths'>> | undefined;
  a.onChange(() => { again ??= a.query('paths', { ids: [4] }); });
  s.hear({ type: 'analysis', state: analysis('r2') });
  assert.deepEqual([await now(old), await now(again!), await now(saving)], [no('stale'), 'waiting', 'waiting']);
  assert.deepEqual(s.sent.at(-1), { type: 'analysis.query', id: 3, revision: 'r2', query: { kind: 'paths', ids: [4] } });
  s.hear({ type: 'analysis.reply', id: 2, reply: { ok: true, value: { 3: [9] } } });
  assert.equal(await now(again!), 'waiting');
  s.hear({ type: 'analysis.reply', id: 3, reply: { ok: true, value: { 4: [0.02] } } });
  assert.deepEqual(await now(again!), { ok: true, value: { 4: [0.02] } });
});

test('交易分析：斷線、清掉時等著的馬上有結果；斷線後看得到上次的；取消登記後不再通知，一個模組丟錯不影響別的', async (t) => {
  const { a, ...s } = linked();
  const errors = t.mock.method(console, 'error', () => {});
  let told = 0;
  a.onChange(() => { throw new Error('壞掉的模組 SIM:9101'); });
  const off = a.onChange(() => { told++; });
  const lost = a.query('paths', { ids: [] });
  const saving = a.command({ op: 'mark', instrument: 'SIM:9101', mark: 'long' });
  s.connect('closed');
  assert.deepEqual([await now(lost), await now(saving), a.state()?.revision], [no('disconnected'), no('disconnected'), 'r1']);
  s.hear({ type: 'analysis', state: analysis('r1') });
  s.online.on = false;
  assert.deepEqual([await now(a.query('paths', { ids: [] })), await now(a.command({ op: 'mark', instrument: 'SIM:9101', mark: null }))], [no('disconnected'), no('disconnected')], '送不出去');
  s.online.on = true;
  const cleared = a.query('paths', { ids: [] });
  s.hear({ type: 'analysis', state: null });
  assert.deepEqual([await now(cleared), a.state(), told], [no('notReady'), null, 2]);
  off();
  s.hear({ type: 'analysis', state: analysis('r3') });
  assert.equal(told, 2);
  assert.ok(errors.mock.callCount() > 0);
  for (const call of errors.mock.calls) assert.ok(!call.arguments.join(' ').includes('9101'), '主控台不寫哪一檔');
});

test('交易分析：查詢最多等 1 分鐘，之後才到的回答丟掉；存檔照等', async (t) => {
  const { a, ...s } = linked();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = a.query('paths', { ids: [] });
  const saving = a.command({ op: 'feePlans', account: 'acct-1', plans: [] });
  t.mock.timers.tick(59_999);
  assert.equal(await now(slow), 'waiting');
  t.mock.timers.tick(1);
  assert.deepEqual([await now(slow), await now(saving)], [no('timeout'), 'waiting']);
  s.hear({ type: 'analysis.reply', id: 1, reply: { ok: true, value: {} } });
});

test('交易分析：存檔的結果照 opId 對回去；不是數字的在裝置就擋下（JSON 會變成 null）', async () => {
  const { a, ...s } = linked();
  const one = a.command({ op: 'feePlans', account: 'acct-1', plans: [] });
  const two = a.command({ op: 'mark', instrument: 'SIM:9101', mark: 'long' });
  const ids = s.sent.map((m) => (m.type === 'analysis.command' ? m.opId : ''));
  assert.equal(new Set(ids).size, 2);
  s.hear({ type: 'analysis.result', opId: null, result: { ok: false, code: 'badOpId' } });
  s.hear({ type: 'analysis.result', opId: ids[1]!, result: { ok: true } });
  s.hear({ type: 'analysis.result', opId: ids[0]!, result: { ok: false, code: 'unknownAccount' } });
  assert.deepEqual([await now(one), await now(two)], [no('unknownAccount'), { ok: true }]);
  const received = { account: 'acct-1', instrument: 'SIM:9101', day: '2026-02-02', amount: Number('1,200') };
  const plan = { from: '2026-01-01', discount: Infinity, minFee: 1, basis: 'auto' as const };
  assert.deepEqual([await now(a.command({ op: 'received', received })), await now(a.command({ op: 'feePlans', account: 'acct-1', plans: [plan] }))], [no('badCommand'), no('badCommand')]);
  assert.equal(s.sent.length, 2);
});
