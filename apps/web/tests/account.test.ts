// 帳務的入口（src/data/account.ts；docs/tasks/accounting.md 第 3 段 AC-3-1、3-5）：部位是虛構的。
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DeviceMessage, HoldingQuote, HoldingsState, InstrumentId, Position } from '@istock/sdk';
import { accountReaders, createAccountHub } from '../src/data/account.ts';

const position = (over: Partial<Position> = {}): Position => ({
  accountRef: 'acct-1', instrument: 'SIM:9101', symbol: '9101', name: '虛構一', kind: 'cash', side: 'long', currency: 'TWD', multiplier: 1, priceDecimals: 6, quantity: 1000,
  avgPrice: 50_000_000, lastPrice: 51_000_000, unrealizedPnl: 900, day: '2026-03-05', prevQuantity: 1000, dayBlocked: false, blocked: null, ...over,
});
const state = (positions: Position[]): HoldingsState => ({ accounts: [{ accountRef: 'acct-1', at: 1, emptyAt: null, unreadableAt: null }], positions, notCovered: [], collecting: true, refresh: { state: 'idle', last: null, blocked: null } });

function kit() {
  let receive: (s: HoldingsState | null) => void = () => {};
  const watchers = new Set<{ ids: readonly InstrumentId[]; fn: () => void }>();
  const quotes = new Map<string, HoldingQuote>([['SIM:9101', { tradingDay: '2026-03-05', priceDecimals: 2, last: 5200, referencePrice: 5100 }]]);
  const sent: DeviceMessage[] = [];
  const masked = { on: true, listeners: new Set<() => void>() };
  const hub = createAccountHub({
    takeHoldings: (fn) => { receive = fn; return (m) => { sent.push(m); return true; }; },
    tradedQuote: (id) => quotes.get(id),
    watch: (ids, fn) => { const w = { ids, fn }; watchers.add(w); return () => { watchers.delete(w); }; },
  }, (module) => module === 'istock.holdings', { masked: () => masked.on, onChange: (fn) => { masked.listeners.add(fn); return () => { masked.listeners.delete(fn); }; } });
  return { hub, masked, quotes, sent, watchers, receive: (s: HoldingsState | null) => receive(s), tick: () => { for (const w of [...watchers]) w.fn(); } };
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
  // 多一個拿得到帳務的模組，要在這裡加上，也要加進 AC-3-3 的掃描（e2e/holdings.e2e.ts）。
  assert.deepEqual(manifests.filter((m) => accountReaders(manifests)(m.id)).map((m) => m.id), ['istock.holdings']);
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
